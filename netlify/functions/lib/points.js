// BagFree Points: earn on completed rides (rider + driver). Never throws; idempotent per ride.
const { env, serviceHeaders, memberPerks } = require('./ride-common');

async function rules() {
  const { url } = env();
  const d = { rider_points_per_dollar: 2, driver_points_per_ride: 25, driver_points_per_dollar: 1, order_points_per_dollar: 2,
    credit_back_bps_base: 100, credit_back_bps_silver: 200, credit_back_bps_gold: 300, credit_tier_silver_cents: 50000, credit_tier_gold_cents: 150000 };
  try {
    const r = await fetch(`${url}/rest/v1/points_rules?select=key,value`, { headers: serviceHeaders() });
    if (r.ok) for (const x of await r.json()) if (x.key in d && Number.isFinite(Number(x.value))) d[x.key] = Number(x.value);
  } catch { /* defaults */ }
  return d;
}

async function award(userId, amount, reason, ref, key, meta) {
  if (!userId || !(amount > 0)) return;
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/award_points`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ p_user_id: userId, p_amount: amount, p_reason: reason, p_source_ref: ref, p_idempotency_key: key, p_metadata: meta || {} }),
  });
  if (!r.ok) console.error('award_points failed', r.status, await r.text());
}

// ride = completed rides row (id, ride_number, user_id, fare_cents, driver_name)
async function awardRidePoints(ride) {
  try {
    const { url } = env();
    const dollars = Math.max(0, Number(ride.fare_cents) || 0) / 100;
    const k = await rules();
    const perks = await memberPerks(ride.user_id);
    await award(ride.user_id, Math.floor(dollars * k.rider_points_per_dollar * perks.points_mult), 'ride', `ride:${ride.ride_number}`, `ride:${ride.id}:rider`, { fare_cents: ride.fare_cents });
    await awardUsageCredits(ride.user_id, ride.fare_cents, `ride:${ride.ride_number}`, `ride:${ride.id}:credit`, k);
    if (ride.driver_name) {
      const d = await fetch(`${url}/rest/v1/drivers?name=eq.${encodeURIComponent(ride.driver_name)}&user_id=not.is.null&select=user_id&limit=1`, { headers: serviceHeaders() });
      const uid = d.ok ? ((await d.json())[0] || {}).user_id : null;
      await award(uid, Math.floor(k.driver_points_per_ride + dollars * k.driver_points_per_dollar), 'drive', `ride:${ride.ride_number}`, `ride:${ride.id}:driver`, { fare_cents: ride.fare_cents });
    }
  } catch (e) { console.error('awardRidePoints failed', e); }
}

// Points on money actually spent on an order (Valet, Shop, Second Journey, partner food).
// cents = what the customer paid; ref/key make it safe to call twice. Never throws.
async function awardSpendPoints(userId, cents, ref, key) {
  try {
    const dollars = Math.max(0, Number(cents) || 0) / 100;
    if (!userId || !(dollars > 0)) return;
    const k = await rules();
    const perks = await memberPerks(userId);
    await award(userId, Math.floor(dollars * k.order_points_per_dollar * perks.points_mult), 'purchase', ref, key, { paid_cents: cents });
    await awardUsageCredits(userId, cents, ref, key.replace(/:earn$/, '') + ':credit', k);
  } catch (e) { console.error('awardSpendPoints failed', e); }
}

// Rewards credits earned from usage: a percent of the money actually paid, and the
// percent rises with what the customer spent on orders in the last 12 months
// (tiers and rates live in points_rules). Never throws; idempotent by key.
async function awardUsageCredits(userId, cents, ref, key, k) {
  try {
    const paid = Math.max(0, Math.floor(Number(cents) || 0));
    if (!userId || paid <= 0) return;
    const { url } = env();
    const since = new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString();
    const r = await fetch(`${url}/rest/v1/orders?user_id=eq.${userId}&payment_status=eq.paid&placed_at=gte.${since}&select=total_cents&limit=2000`, { headers: serviceHeaders() });
    const year = r.ok ? (await r.json()).reduce((a, o) => a + (o.total_cents || 0), 0) : 0;
    const bps = year >= k.credit_tier_gold_cents ? k.credit_back_bps_gold : year >= k.credit_tier_silver_cents ? k.credit_back_bps_silver : k.credit_back_bps_base;
    const credit = Math.floor((paid * bps) / 10000);
    if (credit <= 0) return;
    const g = await fetch(`${url}/rest/v1/rpc/grant_credits`, {
      method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_user: userId, p_cents: credit, p_reason: 'usage_reward', p_note: `${(bps / 100).toFixed(0)}% back on your order`, p_ref: ref, p_key: key }),
    });
    if (!g.ok) console.error('usage credit failed', g.status, await g.text());
  } catch (e) { console.error('awardUsageCredits failed', e); }
}

// A payment was refunded or disputed: take back the points it earned. ratio = share refunded (1 = all).
// Finds the awards through whatever record holds the payment (app order, food order, ride, checkout session).
// Rider/customer points only; driver pay for a completed trip is not reversed. Never throws; repeating is harmless.
async function reversePointsForPayment(paymentIntent, ratio, why) {
  try {
    if (!paymentIntent || !(ratio > 0)) return 0;
    const { url } = env();
    const pi = encodeURIComponent(paymentIntent);
    const q = async (path) => { const r = await fetch(`${url}/rest/v1/${path}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
    const refs = [];
    for (const o of await q(`orders?stripe_payment_intent=eq.${pi}&select=order_number`)) refs.push(`order:${o.order_number}`);
    for (const o of await q(`food_orders?stripe_payment_intent=eq.${pi}&select=order_number`)) refs.push(`food:${o.order_number}`);
    for (const o of await q(`rides?stripe_session_id=eq.${pi}&select=ride_number`)) refs.push(`ride:${o.ride_number}`);
    // Hosted checkout purchases are recorded against the session id.
    const key = process.env.APP_STRIPE_SECRET_KEY;
    if (key) {
      try {
        const Stripe = require('stripe');
        const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
        const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 5 });
        for (const s of sessions.data) refs.push(`stripe_session:${s.id}`);
        for (const s of sessions.data) for (const o of await q(`rides?stripe_session_id=eq.${encodeURIComponent(s.id)}&select=ride_number`)) refs.push(`ride:${o.ride_number}`);
      } catch (e) { console.error('session lookup failed', e.message); }
    }
    if (!refs.length) return 0;
    const r = await fetch(`${url}/rest/v1/rpc/reverse_points`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ p_refs: [...new Set(refs)], p_ratio: Math.min(1, ratio), p_reasons: ['ride', 'purchase'], p_why: why || 'refund' }) });
    if (!r.ok) { console.error('reverse_points failed', r.status, await r.text()); return 0; }
    return Number(await r.json()) || 0;
  } catch (e) { console.error('reversePointsForPayment failed', e); return 0; }
}

module.exports = { awardRidePoints, awardSpendPoints, reversePointsForPayment };
