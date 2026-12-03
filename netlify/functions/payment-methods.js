// Customer: manage saved cards.
// Header: Authorization: Bearer <app sign-in token>
// POST { action: 'list' }                 -> { cards: [{ id, brand, last4, exp_month, exp_year, is_default }] }
// POST { action: 'setup' }                -> { client_secret, publishable_key, customer_id, ephemeral_key }  (open Stripe's sheet to add a card, no charge)
// POST { action: 'remove', id }           -> { ok }
// POST { action: 'default', id }          -> { ok }
// Cards are always read from the signed-in person's own Stripe customer; an id that isn't theirs is refused.
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const action = String(body.action || 'list');

  const { stripe: stripeKey } = env();
  const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
  if (!stripeKey || !publishable) return reply(500, { error: 'In-app payments are not configured on the server' });

  try {
    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    const customer = await customerFor(stripe, user);

    const list = async () => {
      const [pms, cust] = await Promise.all([
        stripe.paymentMethods.list({ customer, type: 'card', limit: 20 }),
        stripe.customers.retrieve(customer),
      ]);
      const def = cust && !cust.deleted && cust.invoice_settings ? cust.invoice_settings.default_payment_method : null;
      return pms.data.map((p) => ({
        id: p.id, brand: p.card.brand, last4: p.card.last4,
        exp_month: p.card.exp_month, exp_year: p.card.exp_year, is_default: p.id === def,
      }));
    };
    const mine = async (id) => {
      if (!/^pm_[A-Za-z0-9]+$/.test(String(id || ''))) return false;
      const pm = await stripe.paymentMethods.retrieve(id);
      return pm && pm.customer === customer;
    };

    if (action === 'list') return reply(200, { cards: await list() });

    if (action === 'setup') {
      const si = await stripe.setupIntents.create({
        customer, usage: 'off_session', automatic_payment_methods: { enabled: true },
        metadata: { type: 'app_card_setup', user_id: user.id },
      });
      const eph = await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' });
      return reply(200, { client_secret: si.client_secret, publishable_key: publishable, customer_id: customer, ephemeral_key: eph.secret });
    }

    if (action === 'remove') {
      if (!(await mine(body.id))) return reply(404, { error: 'Card not found.' });
      await stripe.paymentMethods.detach(body.id);
      return reply(200, { ok: true });
    }

    if (action === 'default') {
      if (!(await mine(body.id))) return reply(404, { error: 'Card not found.' });
      await stripe.customers.update(customer, { invoice_settings: { default_payment_method: body.id } });
      return reply(200, { ok: true });
    }

    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('payment-methods failed', e.message);
    return reply(502, { error: 'Could not reach the payment service. Please try again.' });
  }
};
