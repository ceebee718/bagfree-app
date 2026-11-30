// Driving route (line to draw + distance + time) between two points, via
// Mapbox Directions. Replaces the public OSRM demo server in the app, and
// uses the same routing source as ride pricing so the ETA matches the fare.
//
// POST { from: {lat,lng}, to: {lat,lng} }  Authorization: Bearer <app token>
// -> { points: [[lat,lng],...], distance_m, duration_s }

const { reply, preflight, env, userFromRequest, point } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const { mapbox } = env();
  if (!mapbox) return reply(500, { error: 'Maps are not configured on the server' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }
  // Either { from, to } or { points: [a, b, ...] } (up to 5, e.g. pickup + stops + destination).
  let pts;
  if (Array.isArray(body.points)) {
    pts = body.points.slice(0, 5).map(point);
    if (pts.length < 2 || pts.some((p) => !p)) return reply(400, { error: 'Missing coordinates' });
  } else {
    const from = point(body.from), to = point(body.to);
    if (!from || !to) return reply(400, { error: 'Missing coordinates' });
    pts = [from, to];
  }
  const path = pts.map((p) => `${p.lng},${p.lat}`).join(';');

  // driving-traffic uses live + typical traffic for the duration; fall back
  // to plain driving if that profile is unavailable for any reason.
  const url = (profile) => `https://api.mapbox.com/directions/v5/mapbox/${profile}/${path}` +
    `?overview=full&geometries=geojson&access_token=${encodeURIComponent(mapbox)}`;
  try {
    let res = await fetch(url('driving-traffic'));
    if (!res.ok) res = await fetch(url('driving'));
    if (!res.ok) return reply(502, { error: 'Routing failed' });
    const j = await res.json();
    const r = j && j.routes && j.routes[0];
    if (!r) return reply(422, { error: 'No driving route between those places' });
    // GeoJSON is [lng,lat]; send [lat,lng], rounded to keep the reply small.
    const points = r.geometry.coordinates.map((c) => [Math.round(c[1] * 1e5) / 1e5, Math.round(c[0] * 1e5) / 1e5]);
    return reply(200, { points, distance_m: Math.round(r.distance), duration_s: Math.round(r.duration) });
  } catch (e) {
    console.error('ride-route failed', e);
    return reply(502, { error: 'Routing failed' });
  }
};
