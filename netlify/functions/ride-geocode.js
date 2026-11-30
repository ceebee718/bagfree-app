// Address search for the ride screen (as-you-type suggestions), via Mapbox.
// GET ?q=text[&lat=..&lng=..]   Header: Authorization: Bearer <app sign-in token>
// -> { results: [{ label, lat, lng }] }
//
// The Mapbox token stays on the server. Signed-in users only, so strangers
// cannot spend your Mapbox quota.

const { reply, preflight, env, dbConfigured, userFromRequest, num } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'GET') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Ride tools are not configured on the server.' });

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  const { mapbox } = env();
  if (!mapbox) return reply(500, { error: 'Maps are not configured on the server.' });

  const qs = event.queryStringParameters || {};
  const q = String(qs.q || '').trim().slice(0, 120);
  if (q.length < 3) return reply(200, { results: [] });

  const params = new URLSearchParams({
    q,
    access_token: mapbox,
    autocomplete: 'true',
    limit: '5',
    country: process.env.APP_GEOCODE_COUNTRY || 'us',
    language: 'en',
  });
  const lat = num(qs.lat), lng = num(qs.lng);
  if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    params.set('proximity', `${lng},${lat}`);   // favour results near the rider
  }

  try {
    const res = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?${params}`);
    if (!res.ok) return reply(502, { error: 'Address search failed' });
    const j = await res.json();
    const results = (j.features || []).map((f) => {
      const p = f.properties || {};
      const c = f.geometry && f.geometry.coordinates;
      if (!Array.isArray(c)) return null;
      const label = p.full_address || [p.name, p.place_formatted].filter(Boolean).join(', ');
      return label ? { label, lat: c[1], lng: c[0] } : null;
    }).filter(Boolean);
    return reply(200, { results });
  } catch (e) {
    console.error('ride-geocode failed', e);
    return reply(502, { error: 'Address search failed' });
  }
};
