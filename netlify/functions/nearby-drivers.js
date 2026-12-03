// Rider app: which cars are close to a pickup point, so the rider can decide to book.
// POST { lat, lng } -> { count, nearest_min, cars: [{ lat, lng }], drivers: [{ eta_min, vehicle }] }  (drivers soonest first)
// Privacy: no names or ids; positions are rounded to ~100 m; only on-duty drivers who are not already
// on a ride and who reported in the last 2 minutes; within ~8 km.
// Header: Authorization: Bearer <app sign-in token>
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest, point, drivingRoute, rideAllowsDriver } = require('./lib/ride-common');

const RADIUS_KM = 8;
const FRESH_MS = 2 * 60 * 1000;

function km(a, b) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const here = point(body);
  if (!here) return reply(400, { error: 'Missing location' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };

  const since = new Date(Date.now() - FRESH_MS).toISOString();
  const prof = (await get(`profiles?id=eq.${user.id}&select=gender&limit=1`))[0];
  const riderIsWoman = !!prof && prof.gender === 'woman';
  const asked = { women_only: riderIsWoman && body.women_only === true, rider_is_woman: riderIsWoman };
  const [presence, onDuty, busy] = await Promise.all([
    get(`driver_presence?updated_at=gte.${encodeURIComponent(since)}&select=driver_name,lat,lng&limit=300`),
    get('drivers?on_duty=eq.true&active=eq.true&select=name,vehicle,gender,women_riders_only&limit=300'),
    get('rides?status=in.(driverAssigned,arriving,pickedUp,inProgress)&select=driver_name&limit=300'),
  ]);
  const ok = new Set(onDuty.filter((d) => rideAllowsDriver(asked, d)).map((d) => d.name));
  const carOf = new Map(onDuty.map((d) => [d.name, d.vehicle || '']));
  const taken = new Set(busy.map((r) => r.driver_name));
  const near = presence
    .filter((p) => ok.has(p.driver_name) && !taken.has(p.driver_name))
    .map((p) => ({ lat: p.lat, lng: p.lng, vehicle: carOf.get(p.driver_name) || '', d: km(here, { lat: p.lat, lng: p.lng }) }))
    .filter((p) => p.d <= RADIUS_KM)
    .sort((a, b) => a.d - b.d)
    .map((p) => ({ ...p, eta: Math.max(1, Math.ceil(((p.d * 1.35) / 30) * 60)) }))
    .sort((a, b) => a.eta - b.eta || a.d - b.d)
    .slice(0, 8);

  let nearestMin = null;
  if (near.length) {
    // Rough estimate first (city speeds + winding roads), refined with a real route for the closest car.
    nearestMin = near[0].eta;
    try {
      const r = await drivingRoute({ lat: near[0].lat, lng: near[0].lng }, here, []);
      nearestMin = Math.max(1, Math.ceil(r.duration_s / 60));
      near[0].eta = nearestMin;
    } catch {}
  }
  const round = (x) => Math.round(x * 1000) / 1000;
  return reply(200, { count: near.length, nearest_min: nearestMin, cars: near.map((p) => ({ lat: round(p.lat), lng: round(p.lng) })),
    drivers: near.slice(0, 5).map((p) => ({ eta_min: p.eta, vehicle: p.vehicle })) });
};
