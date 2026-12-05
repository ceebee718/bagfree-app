// Featured restaurant slots: which "city" a restaurant competes in, and how many spots are left.
const { env, serviceHeaders } = require('./ride-common');

// Same cities/centres as the app's home bases; anything within 60 km counts as that city.
const BASES = [
  { city: 'Savannah', lat: 32.0809, lng: -81.0912 },
  { city: 'Atlanta', lat: 33.749, lng: -84.388 },
  { city: 'Tampa', lat: 27.9506, lng: -82.4572 },
  { city: 'Orlando', lat: 28.5383, lng: -81.3792 },
];
const RADIUS_KM = 60;

function km(aLat, aLng, bLat, bLng) {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLng = (bLng - aLng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

function cityFor(r) {
  let best = null;
  for (const b of BASES) {
    const d = km(r.lat, r.lng, b.lat, b.lng);
    if (d <= RADIUS_KM && (!best || d < best.d)) best = { city: b.city, d };
  }
  if (best) return best.city;
  // Outside our cities: use the city part of the address ("12 Main St, Austin, TX 78701" -> "Austin").
  const parts = String(r.address || '').split(',').map((s) => s.trim()).filter(Boolean);
  return (parts.length >= 3 ? parts[parts.length - 2] : parts[parts.length - 1] || 'Other').slice(0, 60);
}

async function settings() {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/food_settings?key=in.(featured_price_cents,featured_slots_per_city)&select=key,value`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  const m = Object.fromEntries(rows.map((x) => [x.key, Number(x.value)]));
  return { priceCents: m.featured_price_cents > 0 ? m.featured_price_cents : 9900, slots: m.featured_slots_per_city >= 0 ? m.featured_slots_per_city : 3 };
}

async function slotsLeft(city) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/featured_slots_left`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ p_city: city }) });
  return r.ok ? Number(await r.json()) : 0;
}

module.exports = { cityFor, settings, slotsLeft };
