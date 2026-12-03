// Runs daily (see netlify.toml): recalculates which referrals are active, tells people about changes,
// and applies each member's earned referral discount to the bill that is about to renew.
const { dbConfigured } = require('./lib/ride-common');
const { stripeClient } = require('./lib/payouts');
const ref = require('./lib/referrals');
const { env, serviceHeaders } = require('./lib/ride-common');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const { url } = env();
    const rc = await fetch(`${url}/rest/v1/rpc/referral_recompute`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }), body: '{}' });
    if (!rc.ok) throw new Error('recompute failed ' + rc.status + ' ' + (await rc.text()));
    const changed = await rc.json();
    const notified = await ref.notifyStatusChanges();
    const bonus = await require('./lib/referral-bonus').awardReferralBonuses().catch((e) => { console.error('referral bonus step failed', e.message); return null; });
    const stripe = stripeClient();
    const applied = stripe ? await ref.applyUpcoming(stripe, 4) : { skipped: 'stripe not configured' };
    return { statusCode: 200, body: JSON.stringify({ changed, notified, bonus, applied }) };
  } catch (e) {
    console.error('referral-apply failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
