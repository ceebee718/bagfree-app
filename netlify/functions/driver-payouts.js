// A driver's payouts and earnings (Stripe Connect Express).
// POST { action: 'status' }     -> { has_account, payouts_enabled, details_submitted, commission_pct }
// POST { action: 'setup' }      -> { url }  Stripe's onboarding page (bank + identity); opens again to finish
// POST { action: 'dashboard' }  -> { url }  Stripe Express dashboard (balance, bank, tax forms)
// POST { action: 'earnings' }   -> { pending_cents, paid_cents, items: [...] }  (also pays anything waiting)
// POST { action: 'standing' }  -> { rating, rated, month: {...}, tier, next, tips_cents, bonus_cents, ... }  (this month's progress to the bonus)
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
    if (acct && !['earnings', 'standing'].includes(body.action)) acct = await payouts.refreshAccount(stripe, acct);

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

    if (body.action === 'standing') {
      const bonus = require('./lib/driver-bonus');
      const m = bonus.monthRange(0);
      const st = await bonus.monthStats(user.id, m.start, m.end);
      const ev = bonus.evaluate(st);
      const allR = await fetch(`${url}/rest/v1/ride_ratings?driver_user_id=eq.${user.id}&select=stars&order=created_at.desc&limit=200`, { headers: serviceHeaders() });
      const stars = allR.ok ? (await allR.json()).map((x) => x.stars) : [];
      const rating = stars.length ? Math.round((stars.reduce((a, b) => a + b, 0) / stars.length) * 100) / 100 : null;
      const xr = await fetch(`${url}/rest/v1/driver_extra_payouts?driver_user_id=eq.${user.id}&select=kind,amount_cents`, { headers: serviceHeaders() });
      const extras = xr.ok ? await xr.json() : [];
      const tot = (k) => extras.filter((x) => x.kind === k).reduce((a, x) => a + x.amount_cents, 0);
      // The next tier to chase (the best one not yet reached) and what is still missing.
      const target = ev.tier === 'gold' ? null : (bonus.TIERS.find((t) => t.id !== ev.tier && (ev.tier === null || t.id === 'gold')) || null);
      const goal = ev.tier === null ? bonus.TIERS[bonus.TIERS.length - 1] : target;
      const need = goal ? {
        tier: goal.id, label: goal.label, pct: goal.pct,
        rating: goal.min_rating, rides: goal.min_rides, rated: goal.min_rated, accept_pct: goal.min_accept_pct, max_releases: goal.max_releases,
      } : null;
      return reply(200, {
        rating, rated: stars.length, period: m.label,
        month: { ...st, accept_pct: bonus.acceptPct(st) },
        tier: ev.tier, projected_bonus_cents: ev.bonus_cents, next: need,
        tips_cents: tot('tip'), bonus_cents: tot('bonus'),
      });
    }

    if (body.action === 'earnings') {
      await payouts.settle(user.id);
      const er = await fetch(`${url}/rest/v1/driver_earnings?driver_user_id=eq.${user.id}&select=ride_id,gross_cents,commission_cents,net_cents,status,created_at&order=created_at.desc&limit=500`, { headers: serviceHeaders() });
      const rows = er.ok ? await er.json() : [];
      let ridesById = {};
      const ids = rows.slice(0, 30).map((x) => x.ride_id);
      if (ids.length) {
        const rr = await fetch(`${url}/rest/v1/rides?id=in.(${ids.join(',')})&select=id,ride_number,pickup,dropoff`, { headers: serviceHeaders() });
        for (const r of (rr.ok ? await rr.json() : [])) ridesById[r.id] = r;
      }
      const fe = await fetch(`${url}/rest/v1/driver_food_earnings?driver_user_id=eq.${user.id}&select=order_id,amount_cents,status,created_at&order=created_at.desc&limit=500`, { headers: serviceHeaders() });
      const foodRows = fe.ok ? await fe.json() : [];
      let foodById = {}, restNames = {};
      if (foodRows.length) {
        const fo = await fetch(`${url}/rest/v1/food_orders?id=in.(${foodRows.slice(0, 30).map((x) => x.order_id).join(',')})&select=id,order_number,delivery_label,restaurant_id`, { headers: serviceHeaders() });
        for (const o of (fo.ok ? await fo.json() : [])) foodById[o.id] = o;
        const rids = [...new Set(Object.values(foodById).map((o) => o.restaurant_id))];
        if (rids.length) {
          const rn = await fetch(`${url}/rest/v1/restaurants?id=in.(${rids.join(',')})&select=id,name`, { headers: serviceHeaders() });
          for (const r of (rn.ok ? await rn.json() : [])) restNames[r.id] = r.name;
        }
      }
      const foodItems = foodRows.slice(0, 30).map((x) => { const o = foodById[x.order_id] || {};
        return { ride_number: o.order_number || '', pickup: restNames[o.restaurant_id] || 'Food delivery', dropoff: o.delivery_label || '', net_cents: x.amount_cents, gross_cents: x.amount_cents, status: x.status, at: x.created_at }; });
      const sum = (f) => rows.filter(f).reduce((a, x) => a + x.net_cents, 0) + foodRows.filter(f).reduce((a, x) => a + (x.amount_cents || 0), 0);
      const acctNow = await payouts.accountRow(user.id);
      // Totals for today / this week (Mon-Sun) / this month, on New York's calendar (where BagFree operates).
      const xr2 = await fetch(`${url}/rest/v1/driver_extra_payouts?driver_user_id=eq.${user.id}&kind=eq.tip&select=amount_cents,created_at&order=created_at.desc&limit=500`, { headers: serviceHeaders() });
      const tipRows = xr2.ok ? await xr2.json() : [];
      const etDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const today = etDay(Date.now());
      const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
      const monday = new Date(new Date(`${today}T12:00:00Z`).getTime() - dow * 86400000).toISOString().slice(0, 10);
      const inP = {
        today: (k) => k === today,
        week: (k) => k >= monday && k <= today,
        month: (k) => k.slice(0, 7) === today.slice(0, 7),
      };
      const periods = {};
      for (const [name, test] of Object.entries(inP)) {
        const r = rows.filter((x) => test(etDay(x.created_at))), f = foodRows.filter((x) => test(etDay(x.created_at))), t = tipRows.filter((x) => test(etDay(x.created_at)));
        periods[name] = {
          rides: r.length, deliveries: f.length,
          fares_cents: r.reduce((a, x) => a + x.net_cents, 0) + f.reduce((a, x) => a + (x.amount_cents || 0), 0),
          tips_cents: t.reduce((a, x) => a + x.amount_cents, 0),
        };
      }
      return reply(200, {
        periods,
        has_account: !!acctNow, payouts_enabled: !!(acctNow && acctNow.payouts_enabled), commission_pct: payouts.commissionPct(),
        pending_cents: sum((x) => x.status !== 'paid'), paid_cents: sum((x) => x.status === 'paid'),
        items: [...foodItems, ...rows.slice(0, 30).map((x) => ({
          ride_number: (ridesById[x.ride_id] || {}).ride_number || '', pickup: (ridesById[x.ride_id] || {}).pickup || '', dropoff: (ridesById[x.ride_id] || {}).dropoff || '',
          net_cents: x.net_cents, gross_cents: x.gross_cents, status: x.status, at: x.created_at,
        }))].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40),
      });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('driver-payouts failed', e.message);
    return reply(502, { error: /signed up for Connect|connect/i.test(e.message) ? 'Stripe Connect is not turned on for this account yet.' : 'Could not reach payments right now. Try again shortly.' });
  }
};
