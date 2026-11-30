// Driver page: rides waiting for a driver, and this driver's active ride.
// POST { pin }  -> { driver, open: [...], mine: [...] }

const { reply, preflight, env, dbConfigured, serviceHeaders, courierForPin } = require('./lib/ride-common');

const COLS = 'ride_number,status,pickup,dropoff,ride_type,fare_cents,distance_m,duration_s,' +
  'pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,created_at,driver_name';

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured() || !process.env.COURIER_PINS) return reply(500, { error: 'Driver tools are not configured on the server.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const driver = courierForPin(body.pin);
  if (!driver) {
    await new Promise((r) => setTimeout(r, 800));
    return reply(401, { error: 'Wrong PIN' });
  }

  const { url } = env();
  const get = async (query) => {
    const res = await fetch(`${url}/rest/v1/rides?${query}`, { headers: serviceHeaders() });
    if (!res.ok) throw new Error('rides query failed');
    return res.json();
  };
  try {
    const [open, mine] = await Promise.all([
      get(`status=eq.requested&select=${COLS}&order=created_at.asc&limit=30`),
      get(`driver_name=eq.${encodeURIComponent(driver)}&status=in.(driverAssigned,arriving,pickedUp,inProgress)` +
          `&select=${COLS}&order=created_at.asc&limit=5`),
    ]);
    return reply(200, { driver, open, mine });
  } catch (e) {
    console.error('driver-rides failed', e);
    return reply(502, { error: 'Could not load rides' });
  }
};
