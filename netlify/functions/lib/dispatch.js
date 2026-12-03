// Nearest-driver-first dispatch. A new ride is offered to the closest eligible driver for
// OFFER_SECONDS; if they do not accept (or decline), it moves to the next closest. When nobody
// is left to try (or no one has a fresh location), it goes to every on-duty driver as before.
const { env, serviceHeaders, notifyDriversNewRide, rideAllowsDriver } = require('./ride-common');

const OFFER_SECONDS = Math.max(10, Number(process.env.APP_RIDE_OFFER_SECONDS) || 20);
const RADIUS_KM = 15;
const FRESH_MS = 2 * 60 * 1000;
const JSON_H = { 'Content-Type': 'application/json' };

function km(a, b) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function get(q) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() });
  return r.ok ? r.json() : [];
}

// Eligible drivers for this ride, closest first: [{ name, user_id, d }]
async function candidates(ride) {
  if (!Number.isFinite(ride.pickup_lat) || !Number.isFinite(ride.pickup_lng)) return [];
  const since = new Date(Date.now() - FRESH_MS).toISOString();
  const [presence, drivers, busyRides, busyFood] = await Promise.all([
    get(`driver_presence?updated_at=gte.${encodeURIComponent(since)}&select=driver_name,lat,lng&limit=300`),
    get('drivers?on_duty=eq.true&active=eq.true&user_id=not.is.null&select=name,user_id,gender,women_riders_only&limit=300'),
    get('rides?status=in.(driverAssigned,arriving,pickedUp,inProgress)&select=driver_name&limit=300'),
    get('food_orders?status=in.(accepted,ready,pickedUp)&driver_name=not.is.null&select=driver_name&limit=300'),
  ]);
  const byName = new Map(drivers.map((d) => [d.name, d]));
  const taken = new Set([...busyRides, ...busyFood].map((r) => r.driver_name));
  const tried = new Set(ride.offer_tried || []);
  const here = { lat: ride.pickup_lat, lng: ride.pickup_lng };
  return presence
    .filter((p) => byName.has(p.driver_name) && !taken.has(p.driver_name) && !tried.has(p.driver_name) && rideAllowsDriver(ride, byName.get(p.driver_name)))
    .map((p) => ({ name: p.driver_name, user_id: byName.get(p.driver_name).user_id, d: km(here, { lat: p.lat, lng: p.lng }) }))
    .filter((p) => p.d <= RADIUS_KM)
    .sort((a, b) => a.d - b.d);
}

// Offer a waiting ride to its next driver (or to everyone). Safe to call more than once:
// only the call that wins the update sends anything.
async function offerNext(ride) {
  const { url } = env();
  const list = await candidates(ride);
  const sendPush = require('./push').sendPush;
  if (!list.length) {
    const up = await fetch(`${url}/rest/v1/rides?id=eq.${ride.id}&status=eq.requested&offer_all=eq.false`, {
      method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
      body: JSON.stringify({ offer_all: true, offered_to: null, offer_expires_at: null }) });
    const rows = up.ok ? await up.json() : [];
    if (rows[0]) await notifyDriversNewRide(rows[0]);
    return 'everyone';
  }
  const pick = list[0];
  const tried = [...(ride.offer_tried || []), pick.name];
  const up = await fetch(`${url}/rest/v1/rides?id=eq.${ride.id}&status=eq.requested&offered_to=is.null&offer_all=eq.false`, {
    method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
    body: JSON.stringify({ offered_to: pick.name, offer_expires_at: new Date(Date.now() + OFFER_SECONDS * 1000).toISOString(), offer_tried: tried }) });
  const rows = up.ok ? await up.json() : [];
  if (!rows[0]) return 'lost';
  const r = rows[0];
  const fare = Number.isFinite(r.fare_cents) ? ` · $${(r.fare_cents / 100).toFixed(2)}` : '';
  await sendPush(pick.user_id, { title: `New ride request · ${OFFER_SECONDS}s to accept`, body: `${(r.pickup || 'Pickup').split(',')[0]}${fare}`,
    data: { type: 'driver_ride', ride_number: r.ride_number } });
  return pick.name;
}

// If the current offer ran out, move on to the next driver. Returns true if this call moved it.
async function advanceExpired() {
  const { url } = env();
  const now = new Date().toISOString();
  const due = await get(`rides?status=eq.requested&offer_all=eq.false&offered_to=not.is.null&offer_expires_at=lt.${encodeURIComponent(now)}&select=id,offered_to&limit=20`);
  let moved = 0;
  for (const d of due) {
    const up = await fetch(`${url}/rest/v1/rides?id=eq.${d.id}&status=eq.requested&offered_to=eq.${encodeURIComponent(d.offered_to)}&offer_expires_at=lt.${encodeURIComponent(now)}`, {
      method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
      body: JSON.stringify({ offered_to: null, offer_expires_at: null }) });
    const rows = up.ok ? await up.json() : [];
    if (rows[0]) { moved++; await offerNext(rows[0]); }
  }
  return moved;
}

module.exports = { OFFER_SECONDS, offerNext, advanceExpired, candidates };
