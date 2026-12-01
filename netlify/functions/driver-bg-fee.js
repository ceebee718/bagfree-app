// An applicant the admin has approved for the background check pays the fee here.
// POST {}   Header: Bearer <app sign-in token>   -> { url }  (Stripe's payment page)
// app-stripe-webhook marks the fee paid and starts the Checkr check when Stripe confirms.
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const { url, stripe: key } = env();
  if (!key || !dbConfigured()) return reply(500, { error: 'Payments are not configured yet.' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  try {
    const r = await fetch(`${url}/rest/v1/driver_applications?user_id=eq.${user.id}&select=id,status,bg_status,bg_fee_cents&limit=1`, { headers: serviceHeaders() });
    const app = r.ok ? (await r.json())[0] : null;
    if (!app || app.status !== 'pending' || app.bg_status !== 'fee_due' || !(app.bg_fee_cents > 0)) {
      return reply(409, { error: 'There is no background check fee to pay right now.' });
    }
    const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
    const customer = await customerFor(stripe, user);
    const site = process.env.APP_SITE_URL || 'https://bagfree.app';
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: app.bg_fee_cents, product_data: { name: 'BagFree driver background check', description: 'Covers the cost of your Checkr screening.' } } }],
      metadata: { type: 'driver_bg_fee', application_id: app.id, user_id: user.id },
      payment_intent_data: { metadata: { type: 'driver_bg_fee', application_id: app.id } },
      success_url: `${site}/dashboard.html?driver_fee=success`,
      cancel_url: `${site}/dashboard.html?driver_fee=canceled`,
    });
    return reply(200, { url: session.url });
  } catch (e) {
    console.error('driver-bg-fee failed', e);
    return reply(502, { error: 'Could not start the payment right now.' });
  }
};
