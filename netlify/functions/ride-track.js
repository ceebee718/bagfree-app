// PUBLIC (no sign-in): live status of a shared ride, for the tracking page the rider texts to family.
// GET ?t=<share token>
// Returns only what a relative needs for safety: route, status, driver first name, car and plate,
// and the driver's live position. No rider name, phone, email, payment or driver phone number.
// The link stops working as soon as the ride is completed, cancelled or the rider stops sharing.
const { reply, preflight, env, dbConfigured, serviceHeaders } = require('./lib/ride-common');

const LIVE = ['requested', 'driverAssigned', 'arriving', 'pickedUp', 'inProgress'];

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'GET') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const t = String((event.queryStringParameters || {}).t || '');
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(t)) return reply(404, { error: 'This link is not valid.' });
  const { url } = env();

  const r = await fetch(`${url}/rest/v1/rides?share_token=eq.${t}&select=ride_number,status,pickup,dropoff,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,stops,stop_index,driver_name,driver_vehicle,driver_plate,cam_token,updated_at&limit=1`, { headers: serviceHeaders() });
  const ride = (r.ok ? await r.json() : [])[0];
  const noStore = { 'Cache-Control': 'no-store' };
  if (!ride) return { ...reply(404, { error: 'This link is not valid or has expired.' }), headers: { ...reply(404, {}).headers, ...noStore } };
  if (!LIVE.includes(ride.status)) {
    const res = reply(200, { ended: true, status: ride.status });
    return { ...res, headers: { ...res.headers, ...noStore } };
  }

  let driver = null;
  if (ride.driver_name) {
    const lr = await fetch(`${url}/rest/v1/courier_locations?order_number=eq.${encodeURIComponent(ride.ride_number)}&select=latitude,longitude,heading,updated_at&limit=1`, { headers: serviceHeaders() });
    const loc = (lr.ok ? await lr.json() : [])[0];
    driver = {
      first_name: String(ride.driver_name).split(' ')[0],
      vehicle: ride.driver_vehicle || '', plate: ride.driver_plate || '',
      lat: loc ? loc.latitude : null, lng: loc ? loc.longitude : null,
      // Stale positions (phone stopped reporting) are flagged rather than shown as live.
      live: !!loc && Date.now() - new Date(loc.updated_at).getTime() < 3 * 60 * 1000,
    };
  }
  const res = reply(200, {
    ended: false, status: ride.status, pickup: ride.pickup, dropoff: ride.dropoff,
    pickup_lat: ride.pickup_lat, pickup_lng: ride.pickup_lng, dropoff_lat: ride.dropoff_lat, dropoff_lng: ride.dropoff_lng,
    stops: ride.stops || [], stop_index: ride.stop_index || 0, driver,
    // The in-car camera link is only passed on once the rider is in the car.
    camera_link: ['pickedUp', 'inProgress'].includes(ride.status) && ride.cam_token
      ? `${(process.env.APP_SITE_URL || 'https://bagfree.app').replace(/\/$/, '')}/cam.html?t=${ride.cam_token}` : null,
  });
  return { ...res, headers: { ...res.headers, ...noStore } };
};
