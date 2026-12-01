// PUBLIC: opens the driver's in-car camera for ONE ride, only while that ride is under way.
// GET ?t=<ride camera token>  -> { url } while the rider is in the car, { ended: true } otherwise.
// The token belongs to a single ride and stops working the moment the ride completes, is cancelled
// or the driver changes - so past riders (or their family) can no longer watch.
const { reply, preflight, env, dbConfigured, serviceHeaders } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'GET') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const t = String((event.queryStringParameters || {}).t || '');
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(t)) return reply(404, { error: 'This link is not valid.' });
  const { url } = env();

  const r = await fetch(`${url}/rest/v1/rides?cam_token=eq.${t}&select=status,driver_name&limit=1`, { headers: serviceHeaders() });
  const ride = (r.ok ? await r.json() : [])[0];
  if (!ride) return reply(404, { error: 'This link is not valid or has expired.' });
  if (!['pickedUp', 'inProgress'].includes(ride.status) || !ride.driver_name) return reply(200, { ended: true });

  const d = await fetch(`${url}/rest/v1/drivers?name=eq.${encodeURIComponent(ride.driver_name)}&select=camera_url&limit=1`, { headers: serviceHeaders() });
  const cam = d.ok ? ((await d.json())[0] || {}).camera_url : null;
  if (!cam) return reply(200, { ended: true });
  return reply(200, { url: cam });
};
