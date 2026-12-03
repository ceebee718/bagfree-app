// A driver's food deliveries. Header: Authorization: Bearer <app sign-in token>. Only approved drivers.
// POST { action: 'list' }                    -> { open: [offers for me], mine: [my active deliveries] }
// POST { action: 'ping', order_number, latitude, longitude, heading?, speed? }  (live position for the customer's map)
// POST { action: 'accept'|'decline'|'release'|'pickedUp'|'delivered', order_number }
// A job is offered to the nearest free driver first (see lib/food-dispatch.js). Pickup needs the restaurant to
// have marked the food ready. Delivered pays the driver and the restaurant (lib/food-payouts.js).
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const dispatch = require('./lib/food-dispatch');
const fpay = require('./lib/food-payouts');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  const me = (await get(`drivers?user_id=eq.${user.id}&active=eq.true&select=name&limit=1`))[0];
  if (!me) return reply(403, { error: 'This account is not set up as a driver.' });
  const name = me.name, enc = encodeURIComponent(name);
  const patch = async (filter, b) => {
    const r = await fetch(`${url}/rest/v1/food_orders?${filter}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ ...b, updated_at: new Date().toISOString() }) });
    return r.ok ? (await r.json())[0] || null : null;
  };

  const shape = async (orders) => {
    if (!orders.length) return [];
    const rests = await get(`restaurants?id=in.(${[...new Set(orders.map((o) => o.restaurant_id))].join(',')})&select=id,name,address,lat,lng,phone`);
    const its = await get(`food_order_items?order_id=in.(${orders.map((o) => o.id).join(',')})&select=order_id,name,qty`);
    return orders.map((o) => {
      const r = rests.find((x) => x.id === o.restaurant_id) || {};
      return { order_number: o.order_number, status: o.status, restaurant: r.name || '', restaurant_address: r.address || '', restaurant_lat: r.lat, restaurant_lng: r.lng,
        restaurant_phone: r.phone || '', delivery_label: o.delivery_label, delivery_lat: o.delivery_lat, delivery_lng: o.delivery_lng, note: o.note || '',
        pay_cents: o.driver_pay_cents, distance_km: o.distance_km, items: its.filter((i) => i.order_id === o.id).map((i) => `${i.qty}x ${i.name}`),
        offer_expires_at: o.offered_to === name ? o.offer_expires_at : null, picked_up: o.status === 'pickedUp' };
    });
  };

  try {
    if (body.action === 'list' || !body.action) {
      await dispatch.tick().catch((e) => console.error('food tick', e.message));
      const [offers, open, mine] = await Promise.all([
        get(`food_orders?status=in.(accepted,ready)&driver_name=is.null&offered_to=eq.${enc}&select=*&limit=5`),
        get('food_orders?status=in.(accepted,ready)&driver_name=is.null&offer_all=eq.true&select=*&limit=10'),
        get(`food_orders?driver_name=eq.${enc}&status=in.(accepted,ready,pickedUp)&select=*&limit=3`),
      ]);
      return reply(200, { open: await shape([...offers, ...open]), mine: await shape(mine) });
    }

    const num = String(body.order_number || '').slice(0, 20);

    // Position ping while on a delivery: the customer's map follows this (courier_locations, same table rides use).
    if (body.action === 'ping') {
      const lat = Number(body.latitude), lng = Number(body.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return reply(400, { error: 'Bad position' });
      const mine = await get(`food_orders?order_number=eq.${encodeURIComponent(num)}&driver_name=eq.${enc}&status=in.(accepted,ready,pickedUp)&select=id&limit=1`);
      if (!mine.length) return reply(409, { error: 'This is not your active delivery.' });
      const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      const res = await fetch(`${url}/rest/v1/courier_locations?on_conflict=order_number`, {
        method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ order_number: num, courier_name: name, latitude: lat, longitude: lng, heading: n(body.heading), speed_mps: n(body.speed), updated_at: new Date().toISOString() }),
      });
      if (!res.ok) { console.error('food location upsert failed', await res.text()); return reply(502, { error: 'Could not save location' }); }
      return reply(200, { ok: true });
    }
    const clearPos = (n) => fetch(`${url}/rest/v1/courier_locations?order_number=eq.${encodeURIComponent(n)}`, { method: 'DELETE', headers: serviceHeaders() }).catch(() => {});
    const o = (await get(`food_orders?order_number=eq.${encodeURIComponent(num)}&select=*&limit=1`))[0];
    if (!o) return reply(404, { error: 'Order not found.' });
    const notify = (uid, title, text) => sendPush(uid, { title, body: text, data: { type: 'food_order', order_number: o.order_number } });

    if (body.action === 'accept') {
      const busyR = await get(`rides?driver_name=eq.${enc}&status=in.(driverAssigned,arriving,pickedUp,inProgress)&select=id&limit=1`);
      const busyF = await get(`food_orders?driver_name=eq.${enc}&status=in.(accepted,ready,pickedUp)&select=id&limit=1`);
      if (busyR.length || busyF.length) return reply(409, { error: 'Finish your current job first.' });
      const row = await patch(`id=eq.${o.id}&driver_name=is.null&status=in.(accepted,ready)&or=(offer_all.eq.true,offered_to.eq.${enc})`,
        { driver_name: name, driver_user_id: user.id, offered_to: null, offer_expires_at: null });
      if (!row) return reply(409, { error: 'That delivery was already taken.' });
      await notify(o.user_id, 'Driver assigned', `${name.split(' ')[0]} will pick up your food.`);
      return reply(200, { ok: true });
    }
    if (body.action === 'decline') {
      const row = await patch(`id=eq.${o.id}&driver_name=is.null&offered_to=eq.${enc}`, { offered_to: null, offer_expires_at: null });
      if (row) await dispatch.offerNext(row);
      return reply(200, { ok: true });
    }
    if (body.action === 'release') {
      const row = await patch(`id=eq.${o.id}&driver_name=eq.${enc}&status=in.(accepted,ready)`, { driver_name: null, driver_user_id: null, offered_to: null, offer_expires_at: null, offer_all: false });
      if (!row) return reply(409, { error: 'You can only drop a delivery before picking up the food.' });
      await clearPos(o.order_number);
      await dispatch.offerNext(row);
      return reply(200, { ok: true });
    }
    if (body.action === 'pickedUp') {
      const row = await patch(`id=eq.${o.id}&driver_name=eq.${enc}&status=eq.ready`, { status: 'pickedUp', picked_up_at: new Date().toISOString() });
      if (!row) return reply(409, { error: 'The restaurant has not marked the food ready yet.' });
      await notify(o.user_id, 'Your food is on the way', `${name.split(' ')[0]} picked it up.`);
      return reply(200, { ok: true });
    }
    if (body.action === 'delivered') {
      const row = await patch(`id=eq.${o.id}&driver_name=eq.${enc}&status=eq.pickedUp`, { status: 'delivered', delivered_at: new Date().toISOString() });
      if (!row) return reply(409, { error: 'Pick up the food first.' });
      await clearPos(o.order_number);
      await notify(o.user_id, 'Delivered', 'Enjoy your meal!');
      await fpay.onDelivered(row);
      return reply(200, { ok: true });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('driver-food failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
