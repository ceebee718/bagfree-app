// Runs on the 1st of each month (see netlify.toml): works out who earned last month's bonus
// and queues the payout (it is sent to their bank as soon as their Stripe account is ready).
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const bonus = require('./lib/driver-bonus');
const payouts = require('./lib/payouts');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const { url } = env();
    const m = bonus.monthRange(-1);
    const dr = await fetch(`${url}/rest/v1/drivers?active=eq.true&user_id=not.is.null&select=user_id`, { headers: serviceHeaders() });
    const drivers = dr.ok ? await dr.json() : [];
    let paid = 0;
    for (const d of drivers) {
      try {
        const s = await bonus.monthStats(d.user_id, m.start, m.end);
        const out = bonus.evaluate(s);
        if (!out.tier || out.bonus_cents <= 0) continue;
        const ins = await fetch(`${url}/rest/v1/driver_extra_payouts?on_conflict=driver_user_id,period`, {
          method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' }),
          body: JSON.stringify({ driver_user_id: d.user_id, kind: 'bonus', period: m.label, tier: out.tier, amount_cents: out.bonus_cents }) });
        const made = ins.ok ? await ins.json() : [];
        if (made[0]) {
          paid++;
          await sendPush(d.user_id, { title: `You earned a ${out.tier === 'gold' ? 'Gold' : 'Silver'} bonus`,
            body: `$${(out.bonus_cents / 100).toFixed(2)} for ${m.label}. It goes to your bank with your next payout.`, data: { type: 'driver_payout' } });
          await payouts.settle(d.user_id);
        }
      } catch (e) { console.error('driver bonus failed for', d.user_id, e.message); }
    }
    return { statusCode: 200, body: JSON.stringify({ period: m.label, drivers: drivers.length, bonuses: paid }) };
  } catch (e) {
    console.error('driver-bonus failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
