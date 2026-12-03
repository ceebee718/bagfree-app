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

// -> { granted: number of credits given }
async function awardReferralBonuses() {
  const { url } = env();
  const [refCents, friendCents] = [await setting('credit_referrer_cents', 500), await setting('credit_friend_cents', 500)];
  const r = await fetch(`${url}/rest/v1/referrals?first_qualified_at=not.is.null&status=neq.flagged&or=(bonus_referrer_at.is.null,bonus_friend_at.is.null)&select=id,referrer_id,referred_id,bonus_referrer_at,bonus_friend_at&limit=100`, { headers: serviceHeaders() });
  let granted = 0;
  for (const x of (r.ok ? await r.json() : [])) {
    const mark = (col) => fetch(`${url}/rest/v1/referrals?id=eq.${x.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify({ [col]: new Date().toISOString() }) });
    try {
      if (!x.bonus_referrer_at && refCents > 0 && await grant(x.referrer_id, refCents, 'A friend you invited took their first ride', `refbonus:${x.id}:referrer`)) {
        await mark('bonus_referrer_at'); granted += refCents;
        await sendPush(x.referrer_id, { title: 'You earned credits', body: `$${(refCents / 100).toFixed(2)} in BagFree credits: your friend took their first ride.`, data: { type: 'credits' } });
      }
      if (!x.bonus_friend_at && friendCents > 0 && await grant(x.referred_id, friendCents, 'Welcome bonus for joining with a friend\'s code', `refbonus:${x.id}:friend`)) {
        await mark('bonus_friend_at'); granted += friendCents;
        await sendPush(x.referred_id, { title: 'You earned credits', body: `$${(friendCents / 100).toFixed(2)} in BagFree credits for joining with a friend's code.`, data: { type: 'credits' } });
      }
    } catch (e) { console.error('referral bonus failed', x.id, e.message); }
  }
  return { granted };
}

module.exports = { awardReferralBonuses };
