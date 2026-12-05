// Inclusive+ by Nuor (pre-planned trips): rides and food orders a traveler schedules ahead.
//
//  * Nothing is charged when planning. A saved card is required.
//  * The plan is "released" (the real ride / food order is created and the card is charged off-session)
//    - rides: 23 hours before pickup (the ride then follows the normal reserved-ride flow)
//    - food:  45 minutes before delivery (restaurant accepts, preps, a driver is dispatched as usual)
//  * Free cancel until 30 minutes before the scheduled time. After that a late fee applies:
//    food = the food subtotal (the restaurant already prepped), ride = a flat fee (default $10), never more than was paid.
//  * A reminder goes out 1 hour before.
const Stripe = require('stripe');
const { env, serviceHeaders, memberPerks, quote, point, encodeStops, ensureRideFromPaymentIntent, cancelAndRefund, RIDER_CANCELLABLE } = require('./ride-common');
const { customerFor } = require('./membership-stripe');
const food = require('./food');

const FREE_CANCEL_MIN = 30;
const RIDE_RELEASE_MS = 23 * 3600 * 1000;
const FOOD_RELEASE_MS = 45 * 60 * 1000;
const MIN_AHEAD_MS = 2 * 3600 * 1000;
const MAX_AHEAD_MS = 90 * 24 * 3600 * 1000;
const lateRideFee = () => Math.max(0, Number(process.env.APP_PLAN_LATE_RIDE_FEE_CENTS) || 1000);
const CONCIERGE_TIERS = ['standard', 'premium', 'plus'];
// Standard $15 (a restaurant reservation), Premium $49 (any request, priority, options, follow-up), Premium Plus $99 (adds a phone call).
const conciergeFee = (tier = 'standard') => tier === 'plus' ? Math.max(100, Number(process.env.APP_CONCIERGE_PLUS_FEE_CENTS) || 9900)
  : tier === 'premium' ? Math.max(100, Number(process.env.APP_CONCIERGE_PREMIUM_FEE_CENTS) || 4900)
  : Math.max(100, Number(process.env.APP_CONCIERGE_FEE_CENTS) || 1500);
const CONCIERGE_MIN_AHEAD_MS = 6 * 3600 * 1000;
const JSON_H = { 'Content-Type': 'application/json' };
const TZ = 'America/New_York';
const when = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: TZ });

const get = async (q) => { const { url } = env(); const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
const patchRows = async (table, filter, body) => {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/${table}?${filter}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }), body: JSON.stringify(body) });
  return r.ok ? r.json() : [];
};
const stripeClient = () => { const k = env().stripe; return k ? new Stripe(k, { apiVersion: '2024-06-20' }) : null; };

function releaseAt(kind, scheduledFor) {
  const t = new Date(scheduledFor).getTime();
  return new Date(kind === 'ride' ? Math.max(Date.now(), t - RIDE_RELEASE_MS) : t - FOOD_RELEASE_MS);
}

// -> { error } | { date }
function parseWhen(raw) {
  const d = new Date(String(raw || ''));
  if (isNaN(d.getTime())) return { error: 'Pick a date and time.' };
  const ms = d.getTime() - Date.now();
  if (ms < MIN_AHEAD_MS) return { error: 'Plan at least 2 hours ahead. For anything sooner, order or request a ride directly.' };
  if (ms > MAX_AHEAD_MS) return { error: 'You can plan up to 90 days ahead.' };
  return { date: d };
}

// The card to charge: the customer's default, else their newest.
async function cardFor(stripe, customer) {
  const [pms, cust] = await Promise.all([
    stripe.paymentMethods.list({ customer, type: 'card', limit: 20 }),
    stripe.customers.retrieve(customer),
  ]);
  if (!pms.data.length) return null;
  const def = cust && !cust.deleted && cust.invoice_settings ? cust.invoice_settings.default_payment_method : null;
  return (pms.data.find((p) => p.id === def) || pms.data[0]).id;
}

async function charge(stripe, user, amount, description, metadata, key, descriptor) {
  const customer = await customerFor(stripe, user);
  const pm = await cardFor(stripe, customer);
  if (!pm) { const e = new Error('no card'); e.code = 'no_card'; throw e; }
  return stripe.paymentIntents.create({
    amount, currency: 'usd', customer, payment_method: pm, off_session: true, confirm: true,
    ...(user.email ? { receipt_email: user.email } : {}),
    description: description.slice(0, 300), statement_descriptor_suffix: descriptor, metadata,
  }, { idempotencyKey: key });
}

// ---- concierge-arranged items (restaurant reservations, ...) ----------------------------------
// The traveler pays a flat planning fee when they ask. A real concierge arranges it and confirms (admin-trip-plan.js).
// Cancel before it is confirmed = full refund; after = the fee stays (the concierge already did the work).

function parseConciergeWhen(raw) {
  const d = new Date(String(raw || ''));
  if (isNaN(d.getTime())) return { error: 'Pick a date and time.' };
  const ms = d.getTime() - Date.now();
  if (ms < CONCIERGE_MIN_AHEAD_MS) return { error: 'Ask your concierge at least 6 hours ahead so there is time to arrange it.' };
  if (ms > MAX_AHEAD_MS) return { error: 'You can plan up to 90 days ahead.' };
  return { date: d };
}

async function refundFee(item) {
  const stripe = stripeClient();
  if (!stripe || !item.fee_pi) return { ok: false };
  try {
    await stripe.refunds.create({ payment_intent: item.fee_pi, reason: 'requested_by_customer' }, { idempotencyKey: `concierge-refund-${item.id}` });
    return { ok: true };
  } catch (e) { console.error('CONCIERGE REFUND FAILED', item.id, e.message); return { ok: false }; }
}

// ---- releasing -------------------------------------------------------------------------

async function releaseRide(item, user, stripe) {
  const p = item.payload, from = point(p.pickup), to = point(p.dropoff);
  const perks = await memberPerks(item.user_id);
  const q = await quote(from, to, p.stops || [], perks.discount_pct);
  const fare = q.fares[p.ride_type];
  if (!Number.isInteger(fare) || fare < 50) throw new Error('pricing unavailable');
  const pi = await charge(stripe, user, fare, `Valet by Nuor planned ride (${p.ride_type}): ${p.pickup.label} -> ${p.dropoff.label}`.slice(0, 300), {
    type: 'ride', user_id: item.user_id, ride_type: p.ride_type, pickup: p.pickup.label, dropoff: p.dropoff.label,
    pickup_lat: String(from.lat), pickup_lng: String(from.lng), dropoff_lat: String(to.lat), dropoff_lng: String(to.lng),
    distance_m: String(q.distance_m), duration_s: String(q.duration_s),
    ...((p.stops || []).length ? { stops: encodeStops(p.stops) } : {}),
    scheduled_for: new Date(item.scheduled_for).toISOString(),
    ...(p.women_only ? { women_only: '1' } : {}), source: 'trip_plan', plan_item_id: item.id,
  }, `plan-ride-${item.id}-${item.charge_attempts}`, 'BAGFREE');
  if (pi.status !== 'succeeded') { const e = new Error('payment ' + pi.status); e.code = 'card_failed'; throw e; }
  const ride = await ensureRideFromPaymentIntent(pi);
  if (!ride) throw new Error('charged but ride not created: ' + pi.id);
  await patchRows('rides', `id=eq.${ride.id}`, { plan_item_id: item.id });
  return { ref: ride.ride_number, ref_id: ride.id, quote_cents: fare };
}

async function releaseFood(item, user, stripe) {
  const p = item.payload;
  const rid = p.restaurant_id;
  const want = new Map(p.items.map((i) => [i.id, i.qty]));
  const [s, rest, items] = await Promise.all([
    food.settings(),
    get(`restaurants?id=eq.${rid}&select=id,name,status,is_open,lat,lng,delivery_radius_km&limit=1`),
    get(`menu_items?restaurant_id=eq.${rid}&id=in.(${[...want.keys()].join(',')})&select=id,name,price_cents,available`),
  ]);
  const r = rest[0];
  if (!r || r.status !== 'approved') { const e = new Error('restaurant unavailable'); e.code = 'unavailable'; throw e; }
  if (!r.is_open) { const e = new Error('restaurant closed'); e.code = 'unavailable'; throw e; }
  const byId = new Map(items.map((i) => [i.id, i]));
  let subtotal = 0; const rows = [];
  for (const [id, qty] of want) {
    const it = byId.get(id);
    if (!it || !it.available) { const e = new Error('item unavailable'); e.code = 'unavailable'; throw e; }
    subtotal += it.price_cents * qty; rows.push({ item_id: id, name: it.name, price_cents: it.price_cents, qty });
  }
  const dest = { lat: p.delivery.lat, lng: p.delivery.lng };
  const dist = food.km({ lat: r.lat, lng: r.lng }, dest) * 1.3;
  const perks = await memberPerks(item.user_id);
  const pr = food.price(s, subtotal, dist, perks.discount_pct, true);
  const { url } = env();
  const note = `PRE-ORDER: deliver by ${when(item.scheduled_for)}. ${String(p.note || '').slice(0, 200)}`.trim();
  const oRes = await fetch(`${url}/rest/v1/food_orders`, { method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
    body: JSON.stringify({ user_id: item.user_id, restaurant_id: rid, ...pr, delivery_label: p.delivery.label, delivery_lat: dest.lat, delivery_lng: dest.lng,
      distance_km: Math.round(dist * 10) / 10, note, plan_item_id: item.id, scheduled_for: new Date(item.scheduled_for).toISOString() }) });
  if (!oRes.ok) throw new Error('order insert ' + oRes.status);
  const order = (await oRes.json())[0];
  const orphan = () => patchRows('food_orders', `id=eq.${order.id}&status=eq.awaiting_payment`, { status: 'cancelled', refund_status: 'none' });
  try {
    const ir = await fetch(`${url}/rest/v1/food_order_items`, { method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }),
      body: JSON.stringify(rows.map((x) => ({ ...x, order_id: order.id }))) });
    if (!ir.ok) throw new Error('items insert ' + ir.status);
    const pi = await charge(stripe, user, pr.total_cents, `Valet by Nuor planned food order ${order.order_number} from ${r.name}`, {
      type: 'food_order', order_id: order.id, order_number: order.order_number, user_id: item.user_id, restaurant_id: rid, source: 'trip_plan', plan_item_id: item.id,
    }, `plan-food-${item.id}-${item.charge_attempts}`, 'BAGFREE FOOD');
    if (pi.status !== 'succeeded') { const e = new Error('payment ' + pi.status); e.code = 'card_failed'; throw e; }
    await patchRows('food_orders', `id=eq.${order.id}`, { stripe_payment_intent: pi.id });
    return { ref: order.order_number, ref_id: order.id, quote_cents: pr.total_cents };
  } catch (e) { await orphan(); throw e; }
}

// Releases one due item. Safe to call twice: the status flip is atomic.
async function release(item) {
  const { sendPush } = require('./push');
  const claimed = (await patchRows('trip_plan_items', `id=eq.${item.id}&status=eq.planned&release_at=lte.${encodeURIComponent(new Date().toISOString())}`,
    { charge_attempts: item.charge_attempts + 1, next_attempt_at: new Date(Date.now() + 10 * 60000).toISOString(), updated_at: new Date().toISOString() }))[0];
  if (!claimed) return 'skipped';
  const stripe = stripeClient();
  if (!stripe) return 'no_stripe';
  const user = { id: item.user_id, email: null };   // Stripe already has their email on the customer
  try {
    const out = item.kind === 'ride' ? await releaseRide(claimed, user, stripe) : await releaseFood(claimed, user, stripe);
    await patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'released', ...out, fail_reason: null, updated_at: new Date().toISOString() });
    await sendPush(item.user_id, { title: 'Inclusive+ · booked', body: `${item.title} · ${when(item.scheduled_for)}`, data: { type: 'trip_plan', item_id: item.id } }).catch(() => {});
    return 'released';
  } catch (e) {
    console.error('plan release failed', item.id, e.code || '', e.message);
    const unrecoverable = e.code === 'unavailable' || claimed.charge_attempts >= 3 || Date.now() > new Date(item.scheduled_for).getTime() - FREE_CANCEL_MIN * 60000;
    const reason = e.code === 'unavailable' ? 'unavailable' : e.code === 'no_card' ? 'no_card' : 'card_failed';
    if (unrecoverable) {
      await patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'failed', fail_reason: reason, updated_at: new Date().toISOString() });
      const body = reason === 'unavailable' ? `${item.title} could not be booked because it is no longer available. You were not charged.`
        : `We could not charge your card for ${item.title}, so it was not booked. Update your card and plan it again.`;
      await sendPush(item.user_id, { title: 'Inclusive+ · not booked', body, data: { type: 'trip_plan', item_id: item.id } }).catch(() => {});
      return 'failed';
    }
    await sendPush(item.user_id, { title: 'Inclusive+ · check your card', body: `We could not charge your card for ${item.title}. We will try again shortly.`, data: { type: 'trip_plan', item_id: item.id } }).catch(() => {});
    return 'retry';
  }
}

// ---- cancelling ------------------------------------------------------------------------

// -> { ok, fee_cents, refunded_cents } | { ok:false, error }
async function cancel(item) {
  if (item.kind === 'concierge') {
    if (item.status === 'requested') {
      const row = (await patchRows('trip_plan_items', `id=eq.${item.id}&status=eq.requested`, { status: 'cancelled', updated_at: new Date().toISOString() }))[0];
      if (!row) return { ok: false, error: 'This request can no longer be cancelled.' };
      const rf = await refundFee(item);
      return { ok: true, fee_cents: 0, refunded_cents: rf.ok ? item.quote_cents : 0 };
    }
    if (item.status === 'confirmed') {
      const row = (await patchRows('trip_plan_items', `id=eq.${item.id}&status=eq.confirmed`, { status: 'cancelled', fee_cents: item.quote_cents, updated_at: new Date().toISOString() }))[0];
      return row ? { ok: true, fee_cents: item.quote_cents, refunded_cents: 0 } : { ok: false, error: 'This can no longer be cancelled.' };
    }
    return { ok: false, error: 'This can no longer be cancelled.' };
  }
  const late = Date.now() > new Date(item.scheduled_for).getTime() - FREE_CANCEL_MIN * 60000;
  if (item.status === 'planned' || item.status === 'failed') {
    const row = (await patchRows('trip_plan_items', `id=eq.${item.id}&status=in.(planned,failed)`, { status: 'cancelled', updated_at: new Date().toISOString() }))[0];
    return row ? { ok: true, fee_cents: 0, refunded_cents: 0 } : { ok: false, error: 'This item can no longer be cancelled.' };
  }
  if (item.status !== 'released') return { ok: false, error: 'This item can no longer be cancelled.' };

  if (!late) {
    // Free: full refund through the normal paths.
    const out = item.kind === 'ride'
      ? await cancelAndRefund(item.ref_id, RIDER_CANCELLABLE)
      : await food.cancelAndRefund(item.ref_id, ['placed', 'accepted', 'ready'], 'cancelled');
    if (!out.ok) return { ok: false, error: 'This can no longer be cancelled.' };
    await patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'cancelled', updated_at: new Date().toISOString() });
    return { ok: true, fee_cents: 0, refunded_cents: item.quote_cents };
  }

  // Late: flip the status first (atomic), then refund everything except the fee.
  const { url } = env();
  let row, pi, paid, fee;
  if (item.kind === 'ride') {
    row = (await patchRows('rides', `id=eq.${item.ref_id}&status=in.(${RIDER_CANCELLABLE.join(',')})`, { status: 'cancelled', refund_status: 'pending' }))[0];
    if (!row) return { ok: false, error: 'This ride can no longer be cancelled.' };
    pi = row.stripe_session_id; paid = row.fare_cents; fee = Math.min(lateRideFee(), paid);
  } else {
    row = (await patchRows('food_orders', `id=eq.${item.ref_id}&status=in.(placed,accepted,ready)`, { status: 'cancelled', refund_status: 'pending', updated_at: new Date().toISOString() }))[0];
    if (!row) return { ok: false, error: 'This order can no longer be cancelled.' };
    pi = row.stripe_payment_intent; paid = row.total_cents; fee = Math.min(row.subtotal_cents, paid);
  }
  const table = item.kind === 'ride' ? 'rides' : 'food_orders';
  const refundAmount = paid - fee;
  let refundId = null, refunded = 0;
  try {
    const stripe = stripeClient();
    if (stripe && pi && refundAmount > 0) {
      const rf = await stripe.refunds.create({ payment_intent: pi, amount: refundAmount, reason: 'requested_by_customer' }, { idempotencyKey: `plan-late-refund-${item.id}` });
      refundId = rf.id; refunded = refundAmount;
    }
    await patchRows(table, `id=eq.${item.ref_id}`, { refund_status: refundAmount > 0 ? 'refunded' : 'none', ...(refundId ? { refund_id: refundId } : {}) });
  } catch (e) {
    console.error('LATE-CANCEL REFUND FAILED', item.id, e.message);
    await patchRows(table, `id=eq.${item.ref_id}`, { refund_status: 'failed' });
  }
  await patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'late_cancelled', fee_cents: fee, updated_at: new Date().toISOString() });
  return { ok: true, fee_cents: fee, refunded_cents: refunded };
}

module.exports = { CONCIERGE_TIERS, conciergeFee, parseConciergeWhen, refundFee, charge, FREE_CANCEL_MIN, parseWhen, releaseAt, cardFor, release, cancel, when, get, patchRows, stripeClient, lateRideFee };
