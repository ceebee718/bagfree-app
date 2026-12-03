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

// ---------- reserved (scheduled) rides ----------
const SCHEDULE_MIN_MINUTES = 30;       // earliest pickup that can be reserved
const SCHEDULE_MAX_HOURS = 24;         // furthest ahead
const RELEASE_LEAD_MINUTES = 45;       // drivers see a reserved ride this long before pickup
const waitMinutes = () => Math.max(2, Number(process.env.APP_RIDE_WAIT_MINUTES) || 10);

// body.scheduled_for (ISO text) -> { date } | { date: null } for "now" | { error }
function parseSchedule(raw) {
  if (raw === undefined || raw === null || raw === '') return { date: null };
  const d = new Date(String(raw));
  if (isNaN(d.getTime())) return { error: 'That pickup time is not valid.' };
  const mins = (d.getTime() - Date.now()) / 60000;
  if (mins < SCHEDULE_MIN_MINUTES) return { error: `Reserve at least ${SCHEDULE_MIN_MINUTES} minutes ahead, or request a ride now.` };
  if (mins > SCHEDULE_MAX_HOURS * 60) return { error: `You can reserve up to ${SCHEDULE_MAX_HOURS} hours ahead.` };
  return { date: d };
}

// Max extra stops between pickup and destination.
const MAX_STOPS = 3;

// Cleans the stops sent by the app -> [{label,lat,lng}] (or null if invalid).
function parseStops(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_STOPS) return null;
  const out = [];
  for (const s of raw) {
    const p = point(s);
    const label = String((s && s.label) || '').trim().slice(0, 70);
    if (!p || !label) return null;
    out.push({ label, lat: Math.round(p.lat * 1e5) / 1e5, lng: Math.round(p.lng * 1e5) / 1e5 });
  }
  return out;
}

// Stripe metadata values are limited to 500 characters, so stops travel compactly.
const encodeStops = (stops) => JSON.stringify(stops.map((s) => ({ l: s.label, a: s.lat, o: s.lng })));
function decodeStops(str) {
  try {
    const arr = JSON.parse(str || '[]');
    return parseStops(arr.map((s) => ({ label: s.l, lat: s.a, lng: s.o }))) || [];
  } catch { return []; }
}

// Driving distance (metres) and time (seconds) through [from, ...stops, to] via Mapbox.
async function drivingRoute(from, to, stops) {
  const { mapbox } = env();
  if (!mapbox) { const e = new Error('Maps are not configured on the server'); e.code = 'NO_MAPS'; throw e; }
  const pts = [from, ...(stops || []), to];
  const path = pts.map((p) => `${p.lng},${p.lat}`).join(';');
  const u = `https://api.mapbox.com/directions/v5/mapbox/driving/${path}` +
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

// { distance_m, duration_s, stops, stop_fee_cents, fares } for a trip. Each extra stop adds
// ride_pricing.stop_cents (default 200) on top of the distance/time fare.
// { discount_pct, points_mult, tier } for a signed-in person (all zero / 1 when not a member).
async function memberPerks(userId) {
  const none = { tier: 'none', discount_pct: 0, points_mult: 1 };
  if (!userId) return none;
  try {
    const { url } = env();
    const p = await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=membership_status&limit=1`, { headers: serviceHeaders() });
    const tier = p.ok ? ((await p.json())[0] || {}).membership_status : null;
    if (!tier || tier === 'none') return none;
    const t = await fetch(`${url}/rest/v1/membership_tiers?id=eq.${encodeURIComponent(tier)}&select=discount_pct,points_mult&limit=1`, { headers: serviceHeaders() });
    const row = t.ok ? (await t.json())[0] : null;
    if (!row) return none;
    return { tier, discount_pct: Math.min(50, Math.max(0, Number(row.discount_pct) || 0)), points_mult: Math.max(1, Number(row.points_mult) || 1) };
  } catch (e) { console.error('memberPerks failed', e); return none; }
}

async function quote(from, to, stops, discountPct) {
  stops = stops || [];
  const route = await drivingRoute(from, to, stops);
  if (route.distance_m / 1609.344 > MAX_TRIP_MILES) {
    const e = new Error(`Trips are limited to ${MAX_TRIP_MILES} miles`); e.code = 'TOO_LONG'; throw e;
  }
  const pricing = await loadPricing();
  const fares = {};
  let stopFee = 0;
  for (const [type, p] of Object.entries(pricing)) {
    const fee = stops.length * (Number.isInteger(p.stop_cents) ? p.stop_cents : 200);
    fares[type] = fareCents(p, route.distance_m, route.duration_s) + fee;
    stopFee = fee;
  }
  const pct = Math.min(50, Math.max(0, Number(discountPct) || 0));
  if (!pct) return { ...route, stops: stops.length, stop_fee_cents: stopFee, fares };
  const list = fares;
  const off = {};
  for (const [type, c] of Object.entries(list)) off[type] = Math.round(c * (100 - pct) / 100);
  return { ...route, stops: stops.length, stop_fee_cents: stopFee, fares: off, list_fares: list, member_discount_pct: pct };
}

// ---------- rides ----------
const num = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

// Creates the ride for a PAID payment (once only). [id] is the Checkout
// session id (cs_...) or the PaymentIntent id (pi_...), [md] the metadata we
// attached when the payment was created, [amount] what Stripe really charged.
// status / scheduled_for / expire_at for a new ride. Immediate rides wait for a driver the usual
// few minutes; a reserved ride starts as 'scheduled' (hidden from drivers) unless pickup is close,
// and if nobody has taken it 10 minutes before pickup it is cancelled and refunded.
function scheduleFields(scheduledFor) {
  const now = Date.now(), wait = waitMinutes() * 60000;
  const t = scheduledFor ? new Date(scheduledFor).getTime() : NaN;
  if (!Number.isFinite(t) || t <= now) return { status: 'requested', expire_at: new Date(now + wait).toISOString() };
  const status = (t - now) / 60000 > RELEASE_LEAD_MINUTES ? 'scheduled' : 'requested';
  const expire = Math.max(now + wait, t - 10 * 60000);
  return { status, scheduled_for: new Date(t).toISOString(), expire_at: new Date(expire).toISOString() };
}

async function createRideOnce(id, md, amount) {
  const { url } = env();
  const find = async () => {
    const r = await fetch(
      `${url}/rest/v1/rides?stripe_session_id=eq.${encodeURIComponent(id)}&select=id,ride_number,status`,
      { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  };
  let ride = await find();
  if (ride) return ride;

  // Women-only: the rider's own profile decides (never the request), so it can't be forged.
  let riderIsWoman = false;
  try {
    const pr = await fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(md.user_id)}&select=gender&limit=1`, { headers: serviceHeaders() });
    const prow = pr.ok ? (await pr.json())[0] : null;
    riderIsWoman = !!prow && prow.gender === 'woman';
  } catch { /* treated as not a woman */ }

  const res = await fetch(`${url}/rest/v1/rides`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify({
      ...scheduleFields(md.scheduled_for),
      rider_is_woman: riderIsWoman,
      women_only: riderIsWoman && md.women_only === '1',
      user_id: md.user_id,
      pickup: md.pickup,
      dropoff: md.dropoff,
      ride_type: md.ride_type,
      fare_cents: amount,                          // what Stripe actually charged
      stripe_session_id: id,
      pickup_lat: num(md.pickup_lat), pickup_lng: num(md.pickup_lng),
      dropoff_lat: num(md.dropoff_lat), dropoff_lng: num(md.dropoff_lng),
      distance_m: num(md.distance_m), duration_s: num(md.duration_s),
      stops: decodeStops(md.stops),
    }),
  });
  if (res.ok) {
    const rows = await res.json();
    // A reserved ride stays hidden from drivers until ride-release dispatches it.
    if (rows[0].status === 'requested') await require('./dispatch').offerNext(rows[0]);
    return rows[0];
  }
  ride = await find();            // the other path (webhook/poll) won the race
  if (ride) return ride;
  throw new Error('Could not save the ride: ' + (await res.text()));
}

// Hosted-page payments (Stripe Checkout).
async function ensureRideFromSession(session) {
  const md = session.metadata || {};
  if (md.type !== 'ride' || session.payment_status !== 'paid' || !md.user_id) return null;
  return createRideOnce(session.id, md, session.amount_total);
}

// In-app payments (PaymentIntent + payment sheet).
async function ensureRideFromPaymentIntent(pi) {
  const md = pi.metadata || {};
  if (md.type !== 'ride' || pi.status !== 'succeeded' || !md.user_id || !md.pickup) return null;
  return createRideOnce(pi.id, md, pi.amount_received || pi.amount);
}


// ---------- drivers ----------
// A driver is identified either by the courier-page PIN or by the app sign-in
// (an account linked to an active row in the drivers table).
// -> driver name, or null.
async function driverFromRequest(event, body) {
  if (body && body.pin) return courierForPin(body.pin);
  const user = await userFromRequest(event);
  if (!user) return null;
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/drivers?user_id=eq.${user.id}&active=eq.true&select=name&limit=1`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  return rows[0] ? rows[0].name : null;
}

// Women-only rides (opt-in on both sides):
//  - a rider who is a woman can ask for a woman driver (ride.women_only): only drivers confirmed as women get it;
//  - a woman driver can choose to take women riders only (driver.women_riders_only): she only gets rides
//    whose rider is a woman (ride.rider_is_woman).
// Everyone else is unaffected. The same check is used when offering, listing and accepting a ride.
function rideAllowsDriver(ride, driver) {
  if (ride && ride.women_only && !(driver && driver.gender === 'woman')) return false;
  if (driver && driver.women_riders_only && !(ride && ride.rider_is_woman)) return false;
  return true;
}

// Tells on-duty drivers a new ride is waiting (never throws).
async function notifyDriversNewRide(ride) {
  try {
    const { url } = env();
    const r = await fetch(`${url}/rest/v1/drivers?on_duty=eq.true&active=eq.true&user_id=not.is.null&select=user_id,gender,women_riders_only`, { headers: serviceHeaders() });
    const rows = (r.ok ? await r.json() : []).filter((d) => rideAllowsDriver(ride, d));
    const { sendPush } = require('./push'); // lazy: push.js requires this file
    const fare = Number.isFinite(ride.fare_cents) ? ` · $${(ride.fare_cents / 100).toFixed(2)}` : '';
    const when = ride.scheduled_for ? ` · pickup ${new Date(ride.scheduled_for).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })}` : '';
    await Promise.all(rows.map((d) => sendPush(d.user_id, {
      title: 'New ride request',
      body: `${(ride.pickup || 'Pickup').split(',')[0]}${fare}${when}`,
      data: { type: 'driver_ride', ride_number: ride.ride_number },
    })));
  } catch (e) { console.error('notifyDriversNewRide', e.message); }
}

// ---------- cancelling + refunds ----------
const RIDER_CANCELLABLE = ['scheduled', 'requested', 'driverAssigned', 'arriving'];

// Cancels a ride (only if it is still in one of [allowed] statuses) and refunds
// the Stripe payment in full. The status change happens first and atomically,
// so a ride can never be cancelled twice or refunded twice.
// -> { ok: false, reason: 'not_cancellable' } | { ok: true, refunded: bool }
async function cancelAndRefund(rideId, allowed) {
  const { url, stripe: stripeKey } = env();
  const json = { 'Content-Type': 'application/json' };
  const res = await fetch(
    `${url}/rest/v1/rides?id=eq.${encodeURIComponent(rideId)}&status=in.(${allowed.join(',')})`, {
      method: 'PATCH',
      headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ status: 'cancelled', refund_status: 'pending' }),
    });
  if (!res.ok) throw new Error('Could not cancel the ride: ' + (await res.text()));
  const rows = await res.json();
  if (!rows.length) return { ok: false, reason: 'not_cancellable' };
  const ride = rows[0];

  const setRefund = (patch) => fetch(`${url}/rest/v1/rides?id=eq.${encodeURIComponent(rideId)}`, {
    method: 'PATCH', headers: serviceHeaders(json), body: JSON.stringify(patch),
  });

  if (!ride.stripe_session_id || !stripeKey) {
    await setRefund({ refund_status: 'none' });
    return { ok: true, refunded: false };
  }
  try {
    const Stripe = require('stripe');
    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    // In-app payments store the PaymentIntent id; hosted-page ones a session id.
    let paymentIntent = ride.stripe_session_id;
    if (!paymentIntent.startsWith('pi_')) {
      const session = await stripe.checkout.sessions.retrieve(ride.stripe_session_id);
      if (!session.payment_intent) throw new Error('no payment intent on session');
      paymentIntent = session.payment_intent;
    }
    const refund = await stripe.refunds.create(
      { payment_intent: paymentIntent, reason: 'requested_by_customer' },
      { idempotencyKey: `ride-refund-${ride.id}` });
    await setRefund({ refund_status: 'refunded', refund_id: refund.id, refunded_at: new Date().toISOString() });
    return { ok: true, refunded: true };
  } catch (e) {
    console.error('REFUND FAILED for ride', ride.ride_number, e);
    await setRefund({ refund_status: 'failed' });     // shows up in the rides table for you to fix by hand
    return { ok: true, refunded: false, refundFailed: true };
  }
}

module.exports = {
  CORS, reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest,
  courierForPin, driverFromRequest, rideAllowsDriver, parseStops, encodeStops, decodeStops, MAX_STOPS,
  memberPerks, parseSchedule, scheduleFields, waitMinutes, RELEASE_LEAD_MINUTES, notifyDriversNewRide, point, drivingRoute, loadPricing, fareCents, quote,
  ensureRideFromSession, ensureRideFromPaymentIntent, num, RIDER_CANCELLABLE, cancelAndRefund,
};
