// Real hotels for the trip / Second Journey hotel picker.
// GET ?lat=..&lng=..            -> hotels near that position, nearest first
// GET ?q=Savannah               -> hotels in/near that city (or matching that hotel name)
//   Header: Authorization: Bearer <app sign-in token>
// -> { center: { lat, lng, label }, hotels: [{ id, name, city, address, lat, lng, distance_km }] }
//
// Hotels come from OpenStreetMap (Overpass); the city text is resolved with Mapbox.
// Results are cached for a while so the public Overpass servers are not hammered.

const { reply, preflight, env, dbConfigured, userFromRequest, num } = require('./lib/ride-common');

const MIRRORS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
const cache = new Map();           // key -> { at, value }
const TTL = 6 * 3600 * 1000;

function km(aLat, aLng, bLat, bLng) {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLng = (bLng - aLng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

async function overpass(query) {
  for (const base of MIRRORS) {
    try {
      const res = await fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'BagFree/1.0 (hotel-search)' },
        body: 'data=' + encodeURIComponent(query), signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) continue;
      const j = await res.json();
      if (Array.isArray(j.elements)) return j.elements;
    } catch { /* try next mirror */ }
  }
  return null;
}

function toHotels(elements, lat, lng) {
  const seen = new Set();
  const out = [];
  for (const el of elements) {
    const t = el.tags || {};
    const name = String(t.name || '').trim();
    if (!name) continue;
    const hLat = el.lat ?? (el.center && el.center.lat), hLng = el.lon ?? (el.center && el.center.lon);
    if (typeof hLat !== 'number' || typeof hLng !== 'number') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const street = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ');
    out.push({
      id: `osm_${el.type}_${el.id}`, name, city: t['addr:city'] || '',
      address: [street, t['addr:city']].filter(Boolean).join(', '),
      lat: hLat, lng: hLng, distance_km: Math.round(km(lat, lng, hLat, hLng) * 100) / 100,
    });
  }
  out.sort((a, b) => a.distance_km - b.distance_km);
  return out;
}

async function near(lat, lng, radius, limit) {
  const q = `[out:json][timeout:20];(node["tourism"="hotel"]["name"](around:${radius},${lat},${lng});way["tourism"="hotel"]["name"](around:${radius},${lat},${lng}););out center 120;`;
  const els = await overpass(q);
  return els ? toHotels(els, lat, lng).slice(0, limit) : null;
}

// ---- Google Places (preferred when APP_GOOGLE_PLACES_KEY is set) ----
const FIELDS = 'places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.location,places.rating,places.userRatingCount,places.photos,places.addressComponents';

function fromGoogle(places, lat, lng) {
  const out = [];
  for (const p of places || []) {
    const name = p.displayName && p.displayName.text;
    const loc = p.location;
    if (!name || !loc) continue;
    const comps = p.addressComponents || [];
    const loc1 = comps.find((c) => (c.types || []).includes('locality')) || comps.find((c) => (c.types || []).includes('postal_town'));
    out.push({
      id: 'g_' + p.id, name, city: (loc1 && loc1.longText) || '', address: p.shortFormattedAddress || p.formattedAddress || '',
      lat: loc.latitude, lng: loc.longitude,
      distance_km: lat === null ? null : Math.round(km(lat, lng, loc.latitude, loc.longitude) * 100) / 100,
      rating: typeof p.rating === 'number' ? p.rating : null, rating_count: p.userRatingCount || 0,
      photo: p.photos && p.photos[0] ? p.photos[0].name : null,
    });
  }
  return out;
}

async function googleCall(path, body, key) {
  const r = await fetch('https://places.googleapis.com/v1/' + path, {
    method: 'POST', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELDS },
    body: JSON.stringify(body),
  });
  if (!r.ok) { console.error('google places failed', r.status, (await r.text()).slice(0, 200)); return null; }
  return (await r.json()).places || [];
}

async function googleNear(lat, lng, key) {
  const places = await googleCall('places:searchNearby', {
    includedTypes: ['hotel'], maxResultCount: 20, rankPreference: 'DISTANCE', languageCode: 'en',
    locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: 20000 } },
  }, key);
  return places ? fromGoogle(places, lat, lng) : null;
}

async function googleText(q, key) {
  const text = /hotel|inn|resort|suites|lodge/i.test(q) ? q : `hotels in ${q}`;
  const places = await googleCall('places:searchText', { textQuery: text, includedType: 'lodging', strictTypeFiltering: true, pageSize: 20, languageCode: 'en' }, key);
  if (!places) return null;
  const list = fromGoogle(places, null, null);
  return { hotels: list, lat: list.length ? list[0].lat : null, lng: list.length ? list[0].lng : null };
}

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'GET') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  const qs = event.queryStringParameters || {};
  let lat = num(qs.lat), lng = num(qs.lng), label = '';
  const q = String(qs.q || '').trim().slice(0, 100);

  const gkey = process.env.APP_GOOGLE_PLACES_KEY;
  if (gkey) {
    const gk = 'g:' + (q ? q.toLowerCase() : `${(lat ?? 0).toFixed(2)},${(lng ?? 0).toFixed(2)}`);
    const gh = cache.get(gk);
    if (gh && Date.now() - gh.at < TTL) return reply(200, gh.value);
    try {
      if (q && q.length >= 2) {
        const r = await googleText(q, gkey);
        if (r) { const v = { center: { lat: r.lat, lng: r.lng, label: q }, hotels: r.hotels }; if (r.hotels.length) cache.set(gk, { at: Date.now(), value: v }); return reply(200, v); }
      } else if (!q && lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        const h = await googleNear(lat, lng, gkey);
        if (h) { const v = { center: { lat, lng, label: '' }, hotels: h }; if (h.length) cache.set(gk, { at: Date.now(), value: v }); return reply(200, v); }
      }
    } catch (e) { console.error('google hotels failed', e); }
    // fall through to OpenStreetMap
  }

  if (q) {
    if (q.length < 2) return reply(200, { center: null, hotels: [] });
    const { mapbox } = env();
    if (!mapbox) return reply(500, { error: 'Maps are not configured on the server.' });
    const p = new URLSearchParams({ q, access_token: mapbox, limit: '1', country: process.env.APP_GEOCODE_COUNTRY || 'us', language: 'en' });
    try {
      const g = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?${p}`, { signal: AbortSignal.timeout(10000) });
      const f = g.ok ? ((await g.json()).features || [])[0] : null;
      const c = f && f.geometry && f.geometry.coordinates;
      if (!Array.isArray(c)) return reply(200, { center: null, hotels: [] });
      lng = c[0]; lat = c[1];
      const pr = f.properties || {};
      label = pr.full_address || [pr.name, pr.place_formatted].filter(Boolean).join(', ');
    } catch { return reply(502, { error: 'Search failed' }); }
  }
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return reply(400, { error: 'Give a place or a position.' });

  const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const hit = cache.get(key);
  let hotels;
  if (hit && Date.now() - hit.at < TTL) hotels = hit.value;
  else {
    hotels = await near(lat, lng, 6000, 40);
    if (hotels && hotels.length === 0) hotels = await near(lat, lng, 20000, 40);
    if (hotels === null) return reply(502, { error: 'Hotel lookup is busy. Try again in a moment.' });
    cache.set(key, { at: Date.now(), value: hotels });
  }
  return reply(200, { center: { lat, lng, label }, hotels });
};
