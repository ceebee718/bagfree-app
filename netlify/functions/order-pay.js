// Customer: pay for an order already placed through place_order (Shop, Valet, Second Journey, non-partner food).
// Header: Authorization: Bearer <app sign-in token>
// POST { action: 'pay', order_number }     -> { client_secret, publishable_key, customer_id?, ephemeral_key? }  (open Stripe's payment sheet)
// POST { action: 'confirm', order_number } -> { paid }   (call after the sheet succeeds; checks with Stripe so the order is paid right away)
// The amount is always the order's own total_cents from the database, never a number sent by the app.
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');
const { markPaid } = require('./lib/app-orders');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in to pay.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const action = body.action === 'confirm' ? 'confirm' : 'pay';
  const num = String(body.order_number || '').slice(0, 20);
  if (!/^BF-\d+$/.test(num)) return reply(400, { error: 'Unknown order.' });

  const { url, stripe: stripeKey } = env();
  const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
  if (!stripeKey || !publishable) return reply(500, { error: 'In-app payments are not configured on the server' });

  try {
    const r = await fetch(`${url}/rest/v1/orders?order_number=eq.${encodeURIComponent(num)}&user_id=eq.${user.id}` +
      `&select=id,order_number,total_cents,currency,payment_status,service_label,stripe_payment_intent,placed_at,unreturned_fee_cents`, { headers: serviceHeaders() });
    const o = r.ok ? (await r.json())[0] : null;
    if (!o) return reply(404, { error: 'Order not found.' });
    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });

    if (action === 'confirm') {
      if (o.payment_status === 'paid') return reply(200, { paid: true });
      if (!o.stripe_payment_intent) return reply(200, { paid: false });
      const pi = await stripe.paymentIntents.retrieve(o.stripe_payment_intent);
      if (pi.status !== 'succeeded' || !pi.metadata || pi.metadata.order_id !== o.id) return reply(200, { paid: false });
      const out = await markPaid(stripe, pi);
      return reply(200, { paid: out === 'paid' || out === 'already' });
    }

    if (o.payment_status === 'paid') return reply(200, { already_paid: true });
    if (o.payment_status !== 'unpaid') return reply(409, { error: 'This order was cancelled because it was not paid in time. Please place it again.' });
    if (!(o.total_cents > 0)) return reply(409, { error: 'Nothing to pay on this order.' });

    let customer = null, ephemeral = null;
    try {
      customer = await customerFor(stripe, user);
      ephemeral = (await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' })).secret;
    } catch (e) { customer = null; ephemeral = null; }

    // Reuse the same intent on a retry (card declined, sheet closed) so the order is never charged twice.
    let pi = null;
    if (o.stripe_payment_intent) {
      try {
        const old = await stripe.paymentIntents.retrieve(o.stripe_payment_intent);
        if (old.amount === o.total_cents && ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(old.status)) pi = old;
        if (old.status === 'succeeded') { await markPaid(stripe, old); return reply(200, { already_paid: true }); }
      } catch (e) { pi = null; }
    }
    if (!pi) {
      pi = await stripe.paymentIntents.create({
        amount: o.total_cents, currency: o.currency || 'usd', ...(customer ? { customer } : {}), automatic_payment_methods: { enabled: true },
        // Rentals: keep the card on file so unreturned items can be charged later (the customer is told at checkout).
        ...(customer && o.service_label === 'Second Journey' && o.unreturned_fee_cents > 0 ? { setup_future_usage: 'off_session' } : {}),
        ...(user.email ? { receipt_email: user.email } : {}),
        description: `BagFree ${o.service_label || 'order'} ${o.order_number}`.slice(0, 300), statement_descriptor_suffix: 'BAGFREE',
        metadata: { type: 'app_order', order_id: o.id, order_number: o.order_number, user_id: user.id },
      }, { idempotencyKey: `apporder:${o.id}:${o.total_cents}:${o.stripe_payment_intent || 'first'}` });
      await fetch(`${url}/rest/v1/orders?id=eq.${o.id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
        body: JSON.stringify({ stripe_payment_intent: pi.id }) });
    }
    return reply(200, { client_secret: pi.client_secret, publishable_key: publishable,
      ...(customer && ephemeral ? { customer_id: customer, ephemeral_key: ephemeral } : {}) });
  } catch (e) {
    console.error('order-pay failed', e.message);
    return reply(502, { error: 'Could not start the payment. Please try again.' });
  }
};
