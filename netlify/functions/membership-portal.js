// Opens Stripe's customer portal so a member can change card, see invoices or cancel.
// POST {}  Header: Bearer <app sign-in token>  -> { url }
// (Turn the portal on once in Stripe: Settings -> Billing -> Customer portal.)
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const { url, stripe: key } = env();
  if (!key || !dbConfigured()) return reply(500, { error: 'Not configured.' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  try {
    const r = await fetch(`${url}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=customer_id&limit=1`, { headers: serviceHeaders() });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return reply(404, { error: 'No subscription found.' });
    const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
    const s = await stripe.billingPortal.sessions.create({
      customer: row.customer_id,
      return_url: `${process.env.APP_SITE_URL || 'https://bagfree.app'}/dashboard.html`,
    });
    return reply(200, { url: s.url });
  } catch (e) {
    console.error('membership-portal failed', e);
    return reply(502, { error: 'Could not open subscription settings. Try again shortly.' });
  }
};
