// A partner restaurant's orders. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'list' }                                -> { orders: [...] }  (new first; recent history after)
// POST { action: 'accept', id, prep_minutes? }           -> { ok }
// POST { action: 'reject', id }                          -> { ok }   (customer is refunded in full)
// POST { action: 'ready', id }                           -> { ok }   (food is ready for pickup)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const food = require('./lib/food');

const UUID = /^[0-9a-f-]{36}$/;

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

  const mine = (await get(`restaurants?owner_user_id=eq.${user.id}&select=id,name,prep_minutes&limit=1`))[0];
  if (!mine) return reply(403, { error: 'You do not have a restaurant on BagFree.' });

  if (body.action === 'list' || !body.action) {
    const orders = await get(`food_orders?restaurant_id=eq.${mine.id}&status=neq.awaiting_payment&select=id,order_number,status,subtotal_cents,commission_cents,note,prep_minutes,accept_by,placed_at,accepted_at,ready_at,driver_name,created_at&order=created_at.desc&limit=40`);
    const ids = orders.map((o) => o.id);
    const its = ids.length ? await get(`food_order_items?order_id=in.(${ids.join(',')})&select=order_id,name,qty`) : [];
    return reply(200, { restaurant: mine.name, orders: orders.map((o) => ({
      ...o, driver_first: o.driver_name ? String(o.driver_name).split(' ')[0] : null, driver_name: undefined, you_receive_cents: o.subtotal_cents - o.commission_cents, items: its.filter((i) => i.order_id === o.id).map((i) => ({ name: i.name, qty: i.qty })) })) });
  }

  const id = String(body.id || '');
  if (!UUID.test(id)) return reply(400, { error: 'Bad order id' });
  const own = (await get(`food_orders?id=eq.${id}&restaurant_id=eq.${mine.id}&select=id,user_id,order_number,status&limit=1`))[0];
  if (!own) return reply(404, { error: 'Order not found.' });
  const patch = (filter, b) => fetch(`${url}/rest/v1/food_orders?id=eq.${id}&${filter}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
    body: JSON.stringify({ ...b, updated_at: new Date().toISOString() }) }).then(async (r) => (r.ok ? (await r.json())[0] : null));

  if (body.action === 'accept') {
    const prep = Math.min(90, Math.max(5, Math.round(Number(body.prep_minutes) || mine.prep_minutes || 20)));
    const st = await food.settings();
    const ord = (await get(`food_orders?id=eq.${id}&select=distance_km&limit=1`))[0] || {};
    const now = Date.now();
    const dispatchAt = new Date(now + Math.max(0, prep - 10) * 60000);
    const row = await patch('status=eq.placed', { status: 'accepted', prep_minutes: prep, accepted_at: new Date(now).toISOString(),
      dispatch_at: dispatchAt.toISOString(), assign_by: new Date(now + (prep + st.assign_window_minutes) * 60000).toISOString(),
      driver_pay_cents: food.driverPay(st, ord.distance_km) });
    if (!row) return reply(409, { error: 'This order can no longer be accepted.' });
    await sendPush(own.user_id, { title: `${mine.name} accepted your order`, body: `Ready in about ${prep} minutes.`, data: { type: 'food_order', order_number: own.order_number } });
    return reply(200, { ok: true });
  }
  if (body.action === 'reject') {
    const out = await food.cancelAndRefund(id, ['placed'], 'rejected');
    if (!out.ok) return reply(409, { error: 'This order can no longer be rejected.' });
    await sendPush(own.user_id, { title: `${mine.name} could not take your order`, body: out.refunded ? 'You have been refunded in full.' : 'Your refund is being processed.', data: { type: 'food_order', order_number: own.order_number } });
    return reply(200, { ok: true });
  }
  if (body.action === 'ready') {
    const row = await patch('status=eq.accepted', { status: 'ready', ready_at: new Date().toISOString() });
    if (!row) return reply(409, { error: 'Accept the order first.' });
    await sendPush(own.user_id, { title: 'Your food is ready', body: `${mine.name} has your order ready for pickup.`, data: { type: 'food_order', order_number: own.order_number } });
    return reply(200, { ok: true });
  }
  return reply(400, { error: 'Unknown action' });
};
