// Runs every 5 minutes (see netlify.toml). A reserved ride is hidden from drivers until about
// 45 minutes before pickup; then it becomes a normal waiting ride and on-duty drivers are alerted.
const { env, dbConfigured, serviceHeaders, notifyDriversNewRide, RELEASE_LEAD_MINUTES } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  const { url } = env();
  const until = new Date(Date.now() + RELEASE_LEAD_MINUTES * 60 * 1000).toISOString();
  try {
    const res = await fetch(
      `${url}/rest/v1/rides?status=eq.scheduled&scheduled_for=lte.${encodeURIComponent(until)}&select=id&limit=50`,
      { headers: serviceHeaders() });
    if (!res.ok) return { statusCode: 502, body: 'query failed' };
    const due = await res.json();
    let released = 0;
    for (const r of due) {
      // Only the run that flips scheduled -> requested alerts the drivers.
      const up = await fetch(`${url}/rest/v1/rides?id=eq.${r.id}&status=eq.scheduled`, {
        method: 'PATCH',
        headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify({ status: 'requested' }),
      });
      const rows = up.ok ? await up.json() : [];
      if (!rows[0]) continue;
      released++;
      await require('./lib/dispatch').offerNext(rows[0]);
      if (rows[0].user_id) await sendPush(rows[0].user_id, { title: 'Finding your driver', body: 'Your reserved ride is coming up. We are lining up a driver now.', data: { type: 'ride', ride_id: rows[0].id, ride_number: rows[0].ride_number, status: 'requested' } });
    }
    return { statusCode: 200, body: JSON.stringify({ due: due.length, released }) };
  } catch (e) {
    console.error('ride-release failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
