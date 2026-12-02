// Nearest-driver-first dispatch for food deliveries (same idea as lib/dispatch.js for rides).
// The nearest free driver to the RESTAURANT gets the job for OFFER_SECONDS, then the next one; when nobody
// is left to try, every on-duty driver can take it.
const { env, serviceHeaders } = require('./ride-common');
const food = require('./food');

const OFFER_SECONDS = Math.max(10, Number(process.env.APP_FOOD_OFFER_SECONDS) || 25);
const RADIUS_KM = 15;
const FRESH_MS = 2 * 60 * 1000;
const JSON_H = { 'Content-Type': 'application/json' };

async function get(q) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() });
  return r.ok ? r.json() : [];
}
const patch = async (filter, b, rep = true) => {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/food_orders?${filter}`, { method: 'PATCH',
    headers: serviceHeaders({ ...JSON_H, Prefer: rep ? 'return=representation' : 'return=minimal' }), body: JSON.stringify(b) });
  return rep ? (r.ok ? r.json() : []) : null;
};

async function candidates(order, rest) {
  const since = new Date(Date.now() - FRESH_MS).toISOString();
  const [presence, drivers, busyRides, busyFood] = await Promise.all([
    get(`driver_presence?updated_at=gte.${encodeURIComponent(since)}&select=driver_name,lat,lng&limit=300`),
    get('drivers?on_duty=eq.true&active=eq.true&user_id=not.is.null&select=name,user_id&limit=300'),
    get('rides?status=in.(driverAssigned,arriving,pickedUp,inProgress)&select=driver_name&limit=300'),
    get('food_orders?status=in.(accepted,ready,pickedUp)&driver_name=not.is.null&select=driver_name&limit=300'),
  ]);
  const byName = new Map(drivers.map((d) => [d.name, d]));
  const taken = new Set([...busyRides, ...busyFood].map((r) => r.driver_name));
  const tried = new Set(order.offer_tried || []);
  const here = { lat: rest.lat, lng: rest.lng };
  return presence
    .filter((p) => byName.has(p.driver_name) && !taken.has(p.driver_name) && !tried.has(p.driver_name))
    .map((p) => ({ name: p.driver_name, user_id: byName.get(p.driver_name).user_id, d: food.km(here, { lat: p.lat, lng: p.lng }) }))
    .filter((p) => p.d <= RADIUS_KM)
    .sort((a, b) => a.d - b.d);
}

async function notifyAllOnDuty(order, rest) {
  const { sendPush } = require('./push');
  const rows = await get('drivers?on_duty=eq.true&active=eq.true&user_id=not.is.null&select=user_id');
  await Promise.all(rows.map((d) => sendPush(d.user_id, { title: 'Food delivery available', body: `${rest.name} · pays $${(order.driver_pay_cents / 100).toFixed(2)}`, data: { type: 'driver_food', order_number: order.order_number } })));
}

async function offerNext(order) {
  const rest = (await get(`restaurants?id=eq.${order.restaurant_id}&select=name,lat,lng&limit=1`))[0];
  if (!rest) return 'no_restaurant';
  const list = await candidates(order, rest);
  const { sendPush } = require('./push');
  if (!list.length) {
    const rows = await patch(`id=eq.${order.id}&driver_name=is.null&offer_all=eq.false`, { offer_all: true, offered_to: null, offer_expires_at: null });
    if (rows[0]) await notifyAllOnDuty(rows[0], rest);
    return 'everyone';
  }
  const pick = list[0];
  const rows = await patch(`id=eq.${order.id}&driver_name=is.null&offered_to=is.null&offer_all=eq.false`,
    { offered_to: pick.name, offer_expires_at: new Date(Date.now() + OFFER_SECONDS * 1000).toISOString(), offer_tried: [...(order.offer_tried || []), pick.name] });
  if (!rows[0]) return 'lost';
  await sendPush(pick.user_id, { title: `Food delivery · ${OFFER_SECONDS}s to accept`, body: `${rest.name} · pays $${(rows[0].driver_pay_cents / 100).toFixed(2)}`, data: { type: 'driver_food', order_number: rows[0].order_number } });
  return pick.name;
}

// Cron/lazy step: start offers for orders whose time has come, and move expired offers along.
async function tick() {
  const now = encodeURIComponent(new Date().toISOString());
  let started = 0, moved = 0;
  const fresh = await get(`food_orders?status=in.(accepted,ready)&driver_name=is.null&offered_to=is.null&offer_all=eq.false&dispatch_at=lt.${now}&select=*&limit=20`);
  for (const o of fresh) { if ((await offerNext(o)) !== 'lost') started++; }
  const due = await get(`food_orders?status=in.(accepted,ready)&driver_name=is.null&offer_all=eq.false&offered_to=not.is.null&offer_expires_at=lt.${now}&select=id,offered_to&limit=20`);
  for (const d of due) {
    const rows = await patch(`id=eq.${d.id}&driver_name=is.null&offered_to=eq.${encodeURIComponent(d.offered_to)}&offer_expires_at=lt.${now}`, { offered_to: null, offer_expires_at: null });
    if (rows[0]) { moved++; await offerNext(rows[0]); }
  }
  return { started, moved };
}

module.exports = { OFFER_SECONDS, offerNext, tick };
