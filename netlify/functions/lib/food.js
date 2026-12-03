// Shared helpers for partner-restaurant food orders.
const { env, serviceHeaders } = require('./ride-common');

const JSON_H = { 'Content-Type': 'application/json' };

async function settings() {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/food_settings?select=key,value`, { headers: serviceHeaders() });
  const out = { restaurant_commission_pct: 10, base_delivery_cents: 299, per_km_beyond_3_cents: 50, max_delivery_cents: 999,
    service_fee_pct: 8, min_order_cents: 800, ordering_enabled: 0, accept_window_seconds: 300,
    driver_base_cents: 250, driver_per_km_cents: 60, assign_window_minutes: 25,
    small_order_threshold_cents: 1500, small_order_fee_cents: 200,
    hotel_delivery_fee_cents: 200, promo_free_delivery_until: 0 };
  if (r.ok) for (const x of await r.json()) out[x.key] = Number(x.value);
  return out;
}

function km(a, b) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Straight-line distance x 1.3 approximates road distance.
function deliveryFee(s, distKm) {
  const extra = distKm > 3 ? Math.round((distKm - 3) * s.per_km_beyond_3_cents) : 0;
  return Math.min(s.max_delivery_cents, s.base_delivery_cents + extra);
}

// What the driver earns for a delivery: a base plus a rate per km (restaurant -> customer, road estimate).
function driverPay(s, distKm) { return Math.round(s.driver_base_cents + s.driver_per_km_cents * (Number(distKm) || 0)); }

// The one place prices are worked out. memberPct only reduces BagFree's own fees, never the restaurant's food.
// toHotel: delivered to a hotel front desk/room, which adds a flat handoff fee. While promo_free_delivery_until
// (unix seconds) is in the future the customer's delivery fee is waived (BagFree absorbs it; driver pay is unchanged).
function price(s, subtotal, distKm, memberPct, toHotel) {
  const delivery = deliveryFee(s, distKm);
  const service = Math.round(subtotal * s.service_fee_pct / 100);
  const small = subtotal < s.small_order_threshold_cents ? s.small_order_fee_cents : 0;
  const hotel = toHotel ? Math.max(0, Math.round(s.hotel_delivery_fee_cents)) : 0;
  const promo = Date.now() / 1000 < s.promo_free_delivery_until ? delivery : 0;
  const discount = Math.round((delivery - promo + service) * (memberPct || 0) / 100);
  return { subtotal_cents: subtotal, delivery_fee_cents: delivery, service_fee_cents: service, small_order_fee_cents: small, hotel_fee_cents: hotel,
    promo_discount_cents: promo, member_discount_cents: discount, to_hotel: !!toHotel,
    total_cents: subtotal + delivery + service + small + hotel - promo - discount, commission_cents: Math.round(subtotal * s.restaurant_commission_pct / 100) };
}

// Cancels an order that is still in [allowed] statuses and refunds the payment in full. The status flips first
// (atomically), so an order can never be refunded twice. -> { ok, order, refunded }
async function cancelAndRefund(orderId, allowed, newStatus) {
  const { url, stripe: key } = env();
  const res = await fetch(`${url}/rest/v1/food_orders?id=eq.${orderId}&status=in.(${allowed.join(',')})`, {
    method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
    body: JSON.stringify({ status: newStatus, refund_status: 'pending', updated_at: new Date().toISOString() }) });
  const rows = res.ok ? await res.json() : [];
  const order = rows[0];
  if (!order) return { ok: false };
  let refunded = false;
  try {
    if (key && order.stripe_payment_intent) {
      const Stripe = require('stripe');
      const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
      const rf = await stripe.refunds.create({ payment_intent: order.stripe_payment_intent }, { idempotencyKey: `foodrefund-${order.id}` });
      await fetch(`${url}/rest/v1/food_orders?id=eq.${order.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }),
        body: JSON.stringify({ refund_status: 'refunded', refund_id: rf.id }) });
      refunded = true;
    }
  } catch (e) {
    console.error('food refund failed', order.order_number, e.message);
    await fetch(`${url}/rest/v1/food_orders?id=eq.${order.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }),
      body: JSON.stringify({ refund_status: 'failed' }) });
  }
  return { ok: true, order, refunded };
}

async function ownerOf(restaurantId) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/restaurants?id=eq.${restaurantId}&select=owner_user_id,name&limit=1`, { headers: serviceHeaders() });
  return r.ok ? (await r.json())[0] || null : null;
}

module.exports = { settings, km, deliveryFee, driverPay, price, cancelAndRefund, ownerOf };
