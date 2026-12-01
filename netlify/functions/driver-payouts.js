// A driver's payouts and earnings (Stripe Connect Express).
// POST { action: 'status' }     -> { has_account, payouts_enabled, details_submitted, commission_pct }
// POST { action: 'setup' }      -> { url }  Stripe's onboarding page (bank + identity); opens again to finish
// POST { action: 'dashboard' }  -> { url }  Stripe Express dashboard (balance, bank, tax forms)
// POST { action: 'earnings' }   -> { pending_cents, paid_cents, items: [...] }  (also pays anything waiting)
// Header: Authorization: Bearer <app sign-in token>. Only approved drivers.
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const payouts = require('./lib/payouts');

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

  const dr = await fetch(`${url}/rest/v1/drivers?user_id=eq.${user.id}&select=name&limit=1`, { headers: serviceHeaders() });
  if (!(dr.ok && (await dr.json()).length)) return reply(403, { error: 'Only approved drivers can use payouts.' });

  const site = process.env.APP_SITE_URL || 'https://bagfree.app';
  try {
    let acct = await payouts.accountRow(user.id);
    if (acct && body.action !== 'earnings') acct = await payouts.refreshAccount(stripe, acct);

    if (body.action === 'status') {
      return reply(200, { has_account: !!acct, payouts_enabled: !!(acct && acct.payouts_enabled), details_submitted: !!(acct && acct.details_submitted), commission_pct: payouts.commissionPct() });
    }

    if (body.action === 'setup') {
      if (!acct) {
        const created = await stripe.accounts.create({
          type: 'express', country: 'US', ...(user.email ? { email: user.email } : {}),
          business_type: 'individual',
          capabilities: { transfers: { requested: true } },
          business_profile: { product_description: 'Rideshare driver for BagFree' },
          metadata: { user_id: user.id },
        });
        await fetch(`${url}/rest/v1/driver_payout_accounts?on_conflict=user_id`, {
          method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'resolution=ignore-duplicates,return=minimal' }),
          body: JSON.stringify({ user_id: user.id, stripe_account_id: created.id }),
        });
        acct = await payouts.accountRow(user.id);
        if (acct && acct.stripe_account_id !== created.id) { try { await stripe.accounts.del(created.id); } catch {} }
      }
      const link = await stripe.accountLinks.create({
        account: acct.stripe_account_id, type: 'account_onboarding',
        refresh_url: `${site}/dashboard.html?payouts=refresh`, return_url: `${site}/dashboard.html?payouts=return`,
      });
      return reply(200, { url: link.url });
    }

    if (body.action === 'dashboard') {
      if (!acct || !acct.details_submitted) return reply(409, { error: 'Finish payout setup first.' });
      const link = await stripe.accounts.createLoginLink(acct.stripe_account_id);
      return reply(200, { url: link.url });
    }

    if (body.action === 'earnings') {
      await payouts.settle(user.id);
      const er = await fetch(`${url}/rest/v1/driver_earnings?driver_user_id=eq.${user.id}&select=ride_id,gross_cents,commission_cents,net_cents,status,created_at&order=created_at.desc&limit=100`, { headers: serviceHeaders() });
      const rows = er.ok ? await er.json() : [];
      let ridesById = {};
      const ids = rows.slice(0, 30).map((x) => x.ride_id);
      if (ids.length) {
        const rr = await fetch(`${url}/rest/v1/rides?id=in.(${ids.join(',')})&select=id,ride_number,pickup,dropoff`, { headers: serviceHeaders() });
        for (const r of (rr.ok ? await rr.json() : [])) ridesById[r.id] = r;
      }
      const sum = (f) => rows.filter(f).reduce((a, x) => a + x.net_cents, 0);
      const acctNow = await payouts.accountRow(user.id);
      return reply(200, {
        has_account: !!acctNow, payouts_enabled: !!(acctNow && acctNow.payouts_enabled), commission_pct: payouts.commissionPct(),
        pending_cents: sum((x) => x.status !== 'paid'), paid_cents: sum((x) => x.status === 'paid'),
        items: rows.slice(0, 30).map((x) => ({
          ride_number: (ridesById[x.ride_id] || {}).ride_number || '', pickup: (ridesById[x.ride_id] || {}).pickup || '', dropoff: (ridesById[x.ride_id] || {}).dropoff || '',
          net_cents: x.net_cents, gross_cents: x.gross_cents, status: x.status, at: x.created_at,
        })),
      });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('driver-payouts failed', e.message);
    return reply(502, { error: /signed up for Connect|connect/i.test(e.message) ? 'Stripe Connect is not turned on for this account yet.' : 'Could not reach payments right now. Try again shortly.' });
  }
};
