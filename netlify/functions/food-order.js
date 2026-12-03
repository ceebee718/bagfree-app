// Customer: price and pay for a partner-restaurant order. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'quote'|'pay', restaurant_id, items: [{ id, qty }], delivery: { label, lat, lng, hotel? }, note? }
//  quote -> { subtotal_cents, delivery_fee_cents, service_fee_cents, small_order_fee_cents, member_discount_cents, total_cents, min_order_cents }
//  pay   -> { order_number, client_secret, publishable_key, customer_id?, ephemeral_key?, ...totals }  (open Stripe's payment sheet)
// POST { action: 'tip_status', order_number } -> { can_tip, tip_cents }
// POST { action: 'tip', order_number, tip_cents } -> { client_secret, publishable_key, customer_id?, ephemeral_key? }  (100% to the driver, after delivery)
// Prices are always worked out here from the restaurant's real menu; the app only sends item ids and quantities.
// The restaurant only sees the order after Stripe confirms payment (app-stripe-webhook.js).
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest, memberPerks } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');
const food = require('./lib/food');

const UUID = /^[0-9a-f-]{36}$/;

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in to order.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const { url, stripe: stripeKey } = env();
  const json = { 'Content-Type': 'application/json' };
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };

  if (body.action === 'tip_status' || body.action === 'tip') {
    const num = String(body.order_number || '').slice(0, 20);
    const o = (await get(`food_orders?order_number=eq.${encodeURIComponent(num)}&user_id=eq.${user.id}&select=id,status,driver_user_id,delivered_at&limit=1`))[0];
    if (!o) return reply(404, { error: 'Order not found.' });
    const done = (await get(`driver_extra_payouts?food_order_id=eq.${o.id}&kind=eq.tip&select=amount_cents&limit=1`))[0];
    const recent = o.delivered_at && Date.now() - new Date(o.delivered_at).getTime() < 7 * 86400000;
    const can = o.status === 'delivered' && !!o.driver_user_id && !done && recent;
    if (body.action === 'tip_status') return reply(200, { can_tip: can, tip_cents: done ? done.amount_cents : 0 });
    const cents = Math.round(Number(body.tip_cents));
    if (!can) return reply(409, { error: 'This order can no longer be tipped.' });
    if (!(cents >= 100 && cents <= 10000)) return reply(400, { error: 'Tips are $1 to $100.' });
    const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
    if (!stripeKey || !publishable) return reply(500, { error: 'Tips are not available right now.' });
    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    let customer = null, ephemeral = null;
    try {
      customer = await customerFor(stripe, user);
      ephemeral = (await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' })).secret;
    } catch (e) { customer = null; ephemeral = null; }
    try {
      const pi = await stripe.paymentIntents.create({ amount: cents, currency: 'usd', ...(customer ? { customer } : {}), automatic_payment_methods: { enabled: true },
        description: `Valet by Nuor tip for food order ${num}`, statement_descriptor_suffix: 'BAGFREE TIP',
        metadata: { type: 'food_tip', food_order_id: o.id, order_number: num, user_id: user.id, driver_user_id: o.driver_user_id } },
        { idempotencyKey: `foodtip-${o.id}-${cents}-${Math.floor(Date.now() / 600000)}` });
      return reply(200, { client_secret: pi.client_secret, publishable_key: publishable, ...(customer && ephemeral ? { customer_id: customer, ephemeral_key: ephemeral } : {}) });
    } catch (e) {
      console.error('food tip failed', e.message);
      return reply(502, { error: 'Could not start the tip payment.' });
    }
  }

  const action = body.action === 'pay' ? 'pay' : 'quote';
  const rid = String(body.restaurant_id || '').replace(/^bf_/, '');
  if (!UUID.test(rid)) return reply(400, { error: 'Pick a restaurant.' });
  const d = body.delivery || {};
  const dest = { lat: Number(d.lat), lng: Number(d.lng) };
  let label = String(d.label || '').trim().slice(0, 200);
  if (d.hotel !== true) return reply(422, { error: 'Valet by Nuor delivers to hotels only. Choose your hotel and room.' });
  if (label) label = ('Hotel: ' + label).slice(0, 200);   // drivers see it in the delivery address
  if (!Number.isFinite(dest.lat) || !Number.isFinite(dest.lng) || !label) return reply(400, { error: 'Enter where to deliver.' });
  const atHotel = await require('./lib/hotel-check').isNearHotel(dest.lat, dest.lng);
  if (atHotel === false) return reply(422, { error: 'That location is not a hotel. Valet by Nuor delivers to hotels only.' });
  if (atHotel === null) return reply(503, { error: 'We could not confirm the hotel right now. Please try again in a moment.' });
  const lines = Array.isArray(body.items) ? body.items.slice(0, 40) : [];
  const want = new Map();
  for (const l of lines) {
    const id = String(l && l.id || ''); const q = Math.round(Number(l && l.qty));
    if (!UUID.test(id) || !(q >= 1 && q <= 20)) return reply(400, { error: 'Something in your cart is not valid.' });
    want.set(id, (want.get(id) || 0) + q);
  }
  if (!want.size) return reply(400, { error: 'Your cart is empty.' });

  const [s, rest, items, adm] = await Promise.all([
    food.settings(),
    get(`restaurants?id=eq.${rid}&select=id,name,status,is_open,lat,lng,delivery_radius_km,owner_user_id&limit=1`),
    get(`menu_items?restaurant_id=eq.${rid}&id=in.(${[...want.keys()].join(',')})&select=id,name,price_cents,available`),
    get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`),
  ]);
  const r = rest[0];
  if (!r || r.status !== 'approved') return reply(404, { error: 'That restaurant is not available.' });
  if (!(s.ordering_enabled > 0) && !adm.length) return reply(409, { error: 'Ordering from partner restaurants is opening soon.' });
  if (!r.is_open) return reply(409, { error: `${r.name} is closed right now.` });
  if (r.owner_user_id === user.id && !adm.length) return reply(409, { error: 'You cannot order from your own restaurant.' });
  const dist = food.km({ lat: r.lat, lng: r.lng }, dest) * 1.3;
  if (dist > Number(r.delivery_radius_km)) return reply(422, { error: `${r.name} does not deliver that far.` });
  const byId = new Map(items.map((i) => [i.id, i]));
  let subtotal = 0; const rows = [];
  for (const [id, qty] of want) {
    const it = byId.get(id);
    if (!it || !it.available) return reply(409, { error: 'An item in your cart is no longer available. Please update your cart.' });
    subtotal += it.price_cents * qty; rows.push({ item_id: id, name: it.name, price_cents: it.price_cents, qty });
  }
  if (subtotal < s.min_order_cents) return reply(422, { error: `The minimum order is $${(s.min_order_cents / 100).toFixed(2)}.`, min_order_cents: s.min_order_cents });
  const perks = await memberPerks(user.id);
  const p = food.price(s, subtotal, dist, perks.discount_pct, true);

  if (action === 'quote') return reply(200, { ...p, min_order_cents: s.min_order_cents, restaurant: r.name });

  const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
  if (!stripeKey || !publishable) return reply(500, { error: 'In-app payments are not configured on the server' });
  try {
    const oRes = await fetch(`${url}/rest/v1/food_orders`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ user_id: user.id, restaurant_id: rid, ...p, delivery_label: label, delivery_lat: dest.lat, delivery_lng: dest.lng,
        distance_km: Math.round(dist * 10) / 10, note: String(body.note || '').trim().slice(0, 300) || null }) });
    if (!oRes.ok) throw new Error('order insert ' + oRes.status + ' ' + (await oRes.text()));
    const order = (await oRes.json())[0];
    const ir = await fetch(`${url}/rest/v1/food_order_items`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify(rows.map((x) => ({ ...x, order_id: order.id }))) });
    if (!ir.ok) throw new Error('items insert ' + ir.status);

    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    let customer = null, ephemeral = null;
    try {
      customer = await customerFor(stripe, user);
      ephemeral = (await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' })).secret;
    } catch (e) { customer = null; ephemeral = null; }
    const pi = await stripe.paymentIntents.create({
      amount: p.total_cents, currency: 'usd', ...(customer ? { customer } : {}), automatic_payment_methods: { enabled: true },
      ...(user.email ? { receipt_email: user.email } : {}),
      description: `Valet by Nuor food order ${order.order_number} from ${r.name}`.slice(0, 300), statement_descriptor_suffix: 'BAGFREE FOOD',
      metadata: { type: 'food_order', order_id: order.id, order_number: order.order_number, user_id: user.id, restaurant_id: rid },
    });
    await fetch(`${url}/rest/v1/food_orders?id=eq.${order.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify({ stripe_payment_intent: pi.id }) });
    return reply(200, { order_number: order.order_number, client_secret: pi.client_secret, publishable_key: publishable,
      ...(customer && ephemeral ? { customer_id: customer, ephemeral_key: ephemeral } : {}), ...p });
  } catch (e) {
    console.error('food-order pay failed', e.message);
    return reply(502, { error: 'Could not start the payment. Please try again.' });
  }
};
