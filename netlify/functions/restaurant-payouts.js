// A restaurant's payouts (Stripe Connect Express). Header: Authorization: Bearer <app sign-in token>
// POST { action: 'status' }    -> { has_account, payouts_enabled, details_submitted, commission_pct, pending_cents, paid_cents }  (also pays anything waiting)
// POST { action: 'setup' }     -> { url }  Stripe's onboarding page (bank + business details)
// POST { action: 'dashboard' } -> { url }  Stripe Express dashboard
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const payouts = require('./lib/payouts');
const fp = require('./lib/food-payouts');
const food = require('./lib/food');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const stripe = payouts.stripeClient();
  if (!stripe || !dbConfigured()) return reply(500, { error: 'Payouts are not configured yet.' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const rr = await fetch(`${url}/rest/v1/restaurants?owner_user_id=eq.${user.id}&select=id,name,status&limit=1`, { headers: serviceHeaders() });
  const rest = rr.ok ? (await rr.json())[0] : null;
  if (!rest) return reply(403, { error: 'You do not have a restaurant on BagFree.' });
  const site = process.env.APP_SITE_URL || 'https://bagfree.app';
  try {
    let acct = await fp.restaurantAccount(rest.id);
    if (body.action === 'status' || !body.action) {
      await fp.settleRestaurant(rest.id);
      acct = await fp.restaurantAccount(rest.id);
      const pr = await fetch(`${url}/rest/v1/food_payouts?restaurant_id=eq.${rest.id}&select=amount_cents,status`, { headers: serviceHeaders() });
      const rows = pr.ok ? await pr.json() : [];
      const sum = (f) => rows.filter(f).reduce((a, x) => a + x.amount_cents, 0);
      const st = await food.settings();
      return reply(200, { has_account: !!acct, payouts_enabled: !!(acct && acct.payouts_enabled), details_submitted: !!(acct && acct.details_submitted),
        commission_pct: st.restaurant_commission_pct, pending_cents: sum((x) => x.status !== 'paid'), paid_cents: sum((x) => x.status === 'paid') });
    }
    if (body.action === 'setup') {
      if (!acct) {
        const created = await stripe.accounts.create({ type: 'express', country: 'US', ...(user.email ? { email: user.email } : {}),
          capabilities: { transfers: { requested: true } }, business_profile: { name: rest.name, product_description: 'Restaurant selling food through BagFree' },
          metadata: { user_id: user.id, restaurant_id: rest.id } });
        await fetch(`${url}/rest/v1/restaurant_payout_accounts?on_conflict=restaurant_id`, { method: 'POST',
          headers: serviceHeaders({ ...json, Prefer: 'resolution=ignore-duplicates,return=minimal' }),
          body: JSON.stringify({ restaurant_id: rest.id, user_id: user.id, stripe_account_id: created.id }) });
        acct = await fp.restaurantAccount(rest.id);
        if (acct && acct.stripe_account_id !== created.id) { try { await stripe.accounts.del(created.id); } catch {} }
      }
      const link = await stripe.accountLinks.create({ account: acct.stripe_account_id, type: 'account_onboarding',
        refresh_url: `${site}/dashboard.html?payouts=refresh`, return_url: `${site}/dashboard.html?payouts=return` });
      return reply(200, { url: link.url });
    }
    if (body.action === 'dashboard') {
      if (!acct || !acct.details_submitted) return reply(409, { error: 'Finish payout setup first.' });
      const link = await stripe.accounts.createLoginLink(acct.stripe_account_id);
      return reply(200, { url: link.url });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('restaurant-payouts failed', e.message);
    return reply(502, { error: 'Could not reach payments right now. Try again shortly.' });
  }
};
