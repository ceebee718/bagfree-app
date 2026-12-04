// One-time credit bonus when a referred friend's first qualifying ride clears the hold period:
// both the referrer and the friend get credits. Rides only count after referral_recompute has
// confirmed them (not refunded/disputed, held a few days, not flagged for fraud).
const { env, serviceHeaders } = require('./ride-common');
const { sendPush } = require('./push');
const JSON_H = { 'Content-Type': 'application/json' };

async function setting(key, dflt) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/referral_settings?key=eq.${key}&select=value&limit=1`, { headers: serviceHeaders() });
  const row = r.ok ? (await r.json())[0] : null;
  return row ? Number(row.value) : dflt;
}

async function grant(user, cents, note, key) {
  const { url } = env();
  const g = await fetch(`${url}/rest/v1/rpc/grant_credits`, { method: 'POST', headers: serviceHeaders(JSON_H),
    body: JSON.stringify({ p_user: user, p_cents: cents, p_reason: 'referral_bonus', p_note: note, p_ref: 'referral', p_key: key }) });
  return g.ok;
}

// BAG Rewards points (1 point = 1 cent). Idempotent by key, so a retry never pays twice.
async function grantPoints(user, points, note, key) {
  if (!(points > 0)) return true;
  const { url } = env();
  const g = await fetch(`${url}/rest/v1/rpc/award_points`, { method: 'POST', headers: serviceHeaders(JSON_H),
    body: JSON.stringify({ p_user_id: user, p_amount: points, p_reason: 'promotion', p_source_ref: 'referral', p_idempotency_key: key, p_metadata: { note } }) });
  return g.ok;
}

async function count(path) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${path}`, { headers: serviceHeaders({ Prefer: 'count=exact', Range: '0-0' }) });
  const m = (r.headers.get('content-range') || '').match(/\/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

// Why a bonus is held back (it is retried on later runs), or null when it can be paid.
//  - the friend's first ride must be at least credit_min_fare_cents (so a bonus is never bigger than a real sale)
//  - the referrer must have taken a real paid ride themselves (blocks empty farm accounts)
//  - per-referrer limits: credit_max_per_30d and credit_max_per_referrer
async function holdReason(x, lim) {
  const { url } = env();
  const act = await fetch(`${url}/rest/v1/referral_activity?referral_id=eq.${x.id}&voided=eq.false&amount_cents=gte.${lim.minFare}&select=id&limit=1`, { headers: serviceHeaders() });
  if (!(act.ok && (await act.json()).length)) return 'friend ride below minimum';
  if (!x.bonus_referrer_at) {
    if (lim.needRide) {
      const own = await count(`rides?user_id=eq.${x.referrer_id}&status=eq.completed&fare_cents=gte.${lim.minFare}&stripe_session_id=not.is.null&refunded_at=is.null&disputed_at=is.null&select=id`);
      if (own < 1) return 'referrer has no completed paid ride';
    }
    const since = encodeURIComponent(new Date(Date.now() - 30 * 86400000).toISOString());
    if (await count(`referrals?referrer_id=eq.${x.referrer_id}&bonus_referrer_at=gte.${since}&select=id`) >= lim.max30) return 'monthly limit';
    if (await count(`referrals?referrer_id=eq.${x.referrer_id}&bonus_referrer_at=not.is.null&select=id`) >= lim.maxTotal) return 'lifetime limit';
  }
  return null;
}

// -> { granted: number of credits given, held: number held back }
async function awardReferralBonuses() {
  const { url } = env();
  const [refCents, friendCents] = [await setting('credit_referrer_cents', 500), await setting('credit_friend_cents', 500)];
  const [refPts, friendPts] = [await setting('bonus_points_referrer', 250), await setting('bonus_points_friend', 250)];
  const r = await fetch(`${url}/rest/v1/referrals?first_qualified_at=not.is.null&status=neq.flagged&or=(bonus_referrer_at.is.null,bonus_friend_at.is.null)&select=id,referrer_id,referred_id,bonus_referrer_at,bonus_friend_at&limit=100`, { headers: serviceHeaders() });
  const lim = { minFare: await setting('credit_min_fare_cents', 1500), needRide: (await setting('credit_require_referrer_ride', 1)) > 0,
    max30: await setting('credit_max_per_30d', 5), maxTotal: await setting('credit_max_per_referrer', 10) };
  let granted = 0, held = 0;
  for (const x of (r.ok ? await r.json() : [])) {
    const mark = (col) => fetch(`${url}/rest/v1/referrals?id=eq.${x.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify({ [col]: new Date().toISOString() }) });
    try {
      const why = await holdReason(x, lim);
      if (why) { held++; continue; }
      if (!x.bonus_referrer_at && (refCents > 0 || refPts > 0)) {
        const okC = refCents > 0 ? await grant(x.referrer_id, refCents, 'A friend you invited took their first ride', `refbonus:${x.id}:referrer`) : true;
        const okP = await grantPoints(x.referrer_id, refPts, 'A friend you invited took their first ride', `refpts:${x.id}:referrer`);
        if (okC && okP) {
          await mark('bonus_referrer_at'); granted += refCents;
          await sendPush(x.referrer_id, { title: 'You earned BAG Rewards', body: refPts > 0 ? `${refPts} points: your friend took their first ride.` : `$${(refCents / 100).toFixed(2)} in BagFree credits: your friend took their first ride.`, data: { type: 'rewards' } });
        }
      }
      if (!x.bonus_friend_at && (friendCents > 0 || friendPts > 0)) {
        const okC = friendCents > 0 ? await grant(x.referred_id, friendCents, 'Welcome bonus for joining with a friend\'s code', `refbonus:${x.id}:friend`) : true;
        const okP = await grantPoints(x.referred_id, friendPts, 'Welcome bonus for joining with a friend\'s code', `refpts:${x.id}:friend`);
        if (okC && okP) {
          await mark('bonus_friend_at'); granted += friendCents;
          await sendPush(x.referred_id, { title: 'You earned BAG Rewards', body: friendPts > 0 ? `${friendPts} points for joining with a friend's code.` : `$${(friendCents / 100).toFixed(2)} in BagFree credits for joining with a friend's code.`, data: { type: 'rewards' } });
        }
      }
    } catch (e) { console.error('referral bonus failed', x.id, e.message); }
  }
  return { granted, held };
}

module.exports = { awardReferralBonuses };
