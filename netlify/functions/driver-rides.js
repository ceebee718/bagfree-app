// Driver page: rides waiting for a driver, and this driver's active ride.
// POST { pin } or Authorization: Bearer <app sign-in>  -> { driver, open: [...], mine: [...] }

const dispatch = require('./lib/dispatch');
const { reply, preflight, env, dbConfigured, serviceHeaders, driverFromRequest, rideAllowsDriver } = require('./lib/ride-common');

const COLS = 'ride_number,status,pickup,dropoff,ride_type,fare_cents,distance_m,duration_s,' +
  'pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,created_at,driver_name,stops,stop_index,scheduled_for,women_only,rider_is_woman';

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Driver tools are not configured on the server.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const driver = await driverFromRequest(event, body);
  if (!driver) {
    await new Promise((r) => setTimeout(r, 800));
    return reply(401, { error: body.pin ? 'Wrong PIN' : 'This account is not set up as a driver.' });
  }

  const { url } = env();
  const get = async (query) => {
    const res = await fetch(`${url}/rest/v1/rides?${query}`, { headers: serviceHeaders() });
    if (!res.ok) throw new Error('rides query failed');
    return res.json();
  };
  try {
    await dispatch.advanceExpired().catch((e) => console.error('advanceExpired', e.message));
    const me = encodeURIComponent(driver);
    const [open0, mine, dRows] = await Promise.all([
      get(`status=eq.requested&or=(offer_all.eq.true,offered_to.eq.${me},and(offered_to.is.null,offer_tried.eq.{}))&select=${COLS}&order=created_at.asc&limit=30`),
      get(`driver_name=eq.${encodeURIComponent(driver)}&status=in.(driverAssigned,arriving,pickedUp,inProgress)` +
          `&select=${COLS}&order=created_at.asc&limit=5`),
      fetch(`${url}/rest/v1/drivers?name=eq.${me}&select=gender,women_riders_only&limit=1`, { headers: serviceHeaders() }).then((r) => (r.ok ? r.json() : [])),
    ]);
    const dflags = dRows[0] || {};
    // Women-only rules: never show a driver a ride she may not take. The rider's gender is not sent to the app.
    const strip = ({ rider_is_woman, ...rest }) => rest;
    const open = open0.filter((r) => rideAllowsDriver(r, dflags)).map(strip);
    return reply(200, { driver, open, mine: mine.map(strip), women_riders_only: !!dflags.women_riders_only });
  } catch (e) {
    console.error('driver-rides failed', e);
    return reply(502, { error: 'Could not load rides' });
  }
};
