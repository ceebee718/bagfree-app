// Starts a paid BagFree membership (monthly Stripe subscription) from the app.
// POST { tier: 'member' | 'emerald' | 'gold' }   Header: Bearer <app sign-in token>
// -> { url }  Stripe's hosted payment page. The tier is granted by app-stripe-webhook
//    once Stripe confirms payment, never by the app.
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const { url, stripe: key } = env();
  if (!key || !dbConfigured()) return reply(500, { error: 'Membership sign-up is not configured yet.' });

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }
  const tierId = String(body.tier || '');

  try {
    const [tr, pr] = await Promise.all([
      fetch(`${url}/rest/v1/membership_tiers?id=eq.${encodeURIComponent(tierId)}&select=id,name,price_cents,discount_pct&limit=1`, { headers: serviceHeaders() }),
      fetch(`${url}/rest/v1/profiles?id=eq.${user.id}&select=membership_sub_id&limit=1`, { headers: serviceHeaders() }),
    ]);
    const tier = tr.ok ? (await tr.json())[0] : null;
    if (!tier || !(tier.price_cents > 0)) return reply(400, { error: 'Unknown plan.' });
    const prof = pr.ok ? (await pr.json())[0] : null;
    if (prof && prof.membership_sub_id) {
      return reply(409, { error: 'You already have a subscription. Use Manage subscription to change or cancel it.' });
    }

    const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
    const customer = await customerFor(stripe, user);
    const md = { type: 'membership', user_id: user.id, tier: tier.id };
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: tier.price_cents,
          recurring: { interval: 'month' },
          product_data: {
            name: `BagFree ${tier.name}`,
            description: `Free delivery on every order, priority handling, ${tier.discount_pct}% off, plus boosted BagFree Points.`,
          },
        },
      }],
      metadata: md,
      subscription_data: { metadata: md },
      success_url: `${process.env.APP_SITE_URL || 'https://bagfree.app'}/dashboard.html?membership=success`,
      cancel_url: `${process.env.APP_SITE_URL || 'https://bagfree.app'}/membership.html?canceled=true`,
    });
    return reply(200, { url: session.url });
  } catch (e) {
    console.error('create-membership-subscribe failed', e);
    // A short, non-sensitive reason (Stripe's error code/type) makes setup problems diagnosable.
    const why = String((e && (e.code || e.type || e.name)) || '').replace(/[^A-Za-z0-9_ .-]/g, '').slice(0, 60);
    return reply(502, { error: 'Could not start sign-up right now.' + (why ? ` (${why})` : '') });
  }
};
