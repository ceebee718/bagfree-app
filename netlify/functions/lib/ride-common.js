// Shared helpers for the BagFree app's ride functions (maps, pricing, auth,
// creating a ride after Stripe confirms payment).
//
// Environment variables (Netlify -> Site configuration -> Environment variables):
//   APP_SUPABASE_URL                 the APP's Supabase project URL
//   APP_SUPABASE_SERVICE_ROLE_KEY    its secret key (sb_secret_... or legacy service_role)
//   APP_STRIPE_SECRET_KEY            sk_test_... while testing
//   MAPBOX_TOKEN (or APP_MAPBOX_TOKEN)   Mapbox token for address search + routing
//   COURIER_PINS                     "name:pin,name2:pin2" (drivers and couriers)
//   APP_STRIPE_WEBHOOK_SECRET        optional, only for app-stripe-webhook

const crypto = require('crypto');

// The app's public (publishable) key — safe to include, it ships inside the app.
// Used only to ask Supabase "who does this sign-in token belong to?".
const PUBLISHABLE_FALLBACK = 'sb_publishable_OgrvN2aE-lvZySm6s7jJxg_0sCHKxdr';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function reply(statusCode, body) {
  return {
    statusCode,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function preflight(event) {
  return event.httpMethod === 'OPTIONS' ? { statusCode: 204, headers: CORS, body: '' } : null;
}

function env() {
  return {
    url: process.env.APP_SUPABASE_URL,
    key: process.env.APP_SUPABASE_SERVICE_ROLE_KEY,
    publishable: process.env.APP_SUPABASE_PUBLISHABLE_KEY || PUBLISHABLE_FALLBACK,
    mapbox: process.env.APP_MAPBOX_TOKEN || process.env.MAPBOX_TOKEN,
    stripe: process.env.APP_STRIPE_SECRET_KEY,
  };
}

function dbConfigured() {
  const { url, key } = env();
  return Boolean(url && key);
}

function serviceHeaders(extra) {
  const { key } = env();
  return {
    apikey: key,
    // New-style sb_secret_ keys go in apikey only; legacy JWT keys also go in Authorization.
    ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}),
    ...(extra || {}),
  };
}

// The signed-in app user behind "Authorization: Bearer <supabase access token>".
async function userFromRequest(event) {
  const header = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return null;
  const { url, publishable } = env();
  try {
    const res = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: publishable, Authorization: `Bearer ${m[1]}` },
    });
    if (!res.ok) return null;
    const u = await res.json();
    return u && u.id ? { id: u.id, email: u.email || null } : null;
  } catch (_) {
    return null;
  }
}

// Returns the courier/driver's name for a valid PIN, else null.
function courierForPin(pin) {
  const entries = String(process.env.COURIER_PINS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const given = Buffer.from(String(pin || ''));
  let match = null;
  for (const entry of entries) {
    const idx = entry.indexOf(':');
    if (idx < 1) continue;
    const name = entry.slice(0, idx).trim();
    const expected = Buffer.from(entry.slice(idx + 1).trim());
    if (expected.length > 0 && expected.length === given.length && crypto.timingSafeEqual(expected, given)) {
      match = name;
    }
  }
  return match;
}

// ---------- coordinates ----------
function point(p) {
  if (!p || typeof p !== 'object') return null;
  const lat = Number(p.lat), lng = Number(p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

// ---------- routing + fares ----------
const MAX_TRIP_MILES = 120;

// Driving distance (metres) and time (seconds) between two points, via Mapbox.
async function drivingRoute(from, to) {
  const { mapbox } = env();
  if (!mapbox) { const e = new Error('Maps are not configured on the server'); e.code = 'NO_MAPS'; throw e; }
  const u = `https://api.mapbox.com/directions/v5/mapbox/driving/${from.lng},${from.lat};${to.lng},${to.lat}` +
    `?overview=false&access_token=${encodeURIComponent(mapbox)}`;
  const res = await fetch(u);
  if (!res.ok) { const e = new Error('Routing failed'); e.code = 'ROUTE_FAILED'; throw e; }
  const j = await res.json();
  const r = j && j.routes && j.routes[0];
  if (!r) { const e = new Error('No driving route between those places'); e.code = 'NO_ROUTE'; throw e; }
  return { distance_m: Math.round(r.distance), duration_s: Math.round(r.duration) };
}

async function loadPricing() {
  const { url } = env();
  const res = await fetch(`${url}/rest/v1/ride_pricing?select=*`, { headers: serviceHeaders() });
  if (!res.ok) throw new Error('Could not load pricing');
  const rows = await res.json();
  const out = {};
  for (const r of rows) out[r.ride_type] = r;
  return out;
}

function fareCents(p, distance_m, duration_s) {
  const miles = distance_m / 1609.344;
  const mins = duration_s / 60;
  const raw = p.base_cents + p.per_mile_cents * miles + p.per_min_cents * mins;
  return Math.max(p.min_cents, Math.round(raw));
}

// { distance_m, duration_s, fares: { economy, comfort, xl } } for a trip.
async function quote(from, to) {
  const route = await drivingRoute(from, to);
  if (route.distance_m / 1609.344 > MAX_TRIP_MILES) {
    const e = new Error(`Trips are limited to ${MAX_TRIP_MILES} miles`); e.code = 'TOO_LONG'; throw e;
  }
  const pricing = await loadPricing();
  const fares = {};
  for (const [type, p] of Object.entries(pricing)) fares[type] = fareCents(p, route.distance_m, route.duration_s);
  return { ...route, fares };
}

// ---------- rides ----------
const num = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

// Creates the ride for a PAID Stripe Checkout session (once only).
// Safe to call from both the polling endpoint and the webhook.
async function ensureRideFromSession(session) {
  const md = session.metadata || {};
  if (md.type !== 'ride' || session.payment_status !== 'paid' || !md.user_id) return null;
  const { url } = env();
  const find = async () => {
    const r = await fetch(
      `${url}/rest/v1/rides?stripe_session_id=eq.${encodeURIComponent(session.id)}&select=id,ride_number,status`,
      { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  };
  let ride = await find();
  if (ride) return ride;

  const res = await fetch(`${url}/rest/v1/rides`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify({
      user_id: md.user_id,
      pickup: md.pickup,
      dropoff: md.dropoff,
      ride_type: md.ride_type,
      fare_cents: session.amount_total,            // what Stripe actually charged
      stripe_session_id: session.id,
      pickup_lat: num(md.pickup_lat), pickup_lng: num(md.pickup_lng),
      dropoff_lat: num(md.dropoff_lat), dropoff_lng: num(md.dropoff_lng),
      distance_m: num(md.distance_m), duration_s: num(md.duration_s),
    }),
  });
  if (res.ok) {
    const rows = await res.json();
    return rows[0];
  }
  ride = await find();            // the other path (webhook/poll) won the race
  if (ride) return ride;
  throw new Error('Could not save the ride: ' + (await res.text()));
}

module.exports = {
  CORS, reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest,
  courierForPin, point, drivingRoute, loadPricing, fareCents, quote,
  ensureRideFromSession, num,
};
