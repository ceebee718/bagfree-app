// Runs every 5 minutes (see netlify.toml). A ride that no driver accepted
// within APP_RIDE_WAIT_MINUTES (default 10) is cancelled and refunded, so a
// rider is never left paying for a ride nobody is coming for.

const { env, dbConfigured, serviceHeaders, cancelAndRefund } = require('./lib/ride-common');
const { notifyRide } = require('./lib/push');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  const wait = Math.max(2, Number(process.env.APP_RIDE_WAIT_MINUTES) || 10);
  const cutoff = new Date(Date.now() - wait * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  const { url } = env();
  try {
    const res = await fetch(
      `${url}/rest/v1/rides?status=eq.requested&or=(expire_at.lt.${encodeURIComponent(nowIso)},and(expire_at.is.null,created_at.lt.${encodeURIComponent(cutoff)}))&select=id,ride_number,user_id&limit=50`,
      { headers: serviceHeaders() });
    if (!res.ok) return { statusCode: 502, body: 'query failed' };
    const rides = await res.json();
    let cancelled = 0;
    for (const r of rides) {
      const out = await cancelAndRefund(r.id, ['requested']);
      if (out.ok) { cancelled++; await notifyRide(r, 'expired'); console.log('expired ride', r.ride_number, out.refunded ? 'refunded' : 'NOT refunded'); }
    }
    return { statusCode: 200, body: JSON.stringify({ checked: rides.length, cancelled }) };
  } catch (e) {
    console.error('ride-expire failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
