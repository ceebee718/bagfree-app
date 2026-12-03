// Is this position at a real hotel/lodging? Used so food is delivered to hotels only.
// -> true | false | null (could not check right now). Google Places when APP_GOOGLE_PLACES_KEY is set, else OpenStreetMap.
const RADIUS_M = 250;
const cache = new Map();            // "lat,lng" (about 11 m) -> { at, ok }
const TTL = 24 * 3600 * 1000;

async function viaGoogle(lat, lng, key) {
  try {
    const r = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.id' },
      body: JSON.stringify({ includedTypes: ['lodging'], maxResultCount: 1, locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: RADIUS_M } } }),
    });
    if (!r.ok) { console.error('hotel-check google failed', r.status); return null; }
    return ((await r.json()).places || []).length > 0;
  } catch (e) { console.error('hotel-check google error', e.message); return null; }
}

async function viaOsm(lat, lng) {
  const q = `[out:json][timeout:15];(nwr["tourism"~"^(hotel|motel|hostel|guest_house|resort)$"](around:${RADIUS_M},${lat},${lng}););out ids 1;`;
  for (const base of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
    try {
      const r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'BagFree/1.0 (hotel-check)' },
        body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(15000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (Array.isArray(j.elements)) return j.elements.length > 0;
    } catch { /* next mirror */ }
  }
  return null;
}

async function isNearHotel(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  const k = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.ok;
  const key = process.env.APP_GOOGLE_PLACES_KEY;
  let ok = key ? await viaGoogle(lat, lng, key) : null;
  if (ok !== true) { const o = await viaOsm(lat, lng); if (o === true || ok === null) ok = o; }   // Google said "no hotel": OSM may still know one
  if (ok !== null) cache.set(k, { at: Date.now(), ok });
  return ok;
}

module.exports = { isNearHotel, RADIUS_M };
