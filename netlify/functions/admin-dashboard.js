// Admin only: one overview of the business today.
// POST {}                                   -> { is_admin, today: {...}, pending: {...}, leads: [...], problems: [...] }
// POST { action: 'lead_status', id, kind?: 'hotel', status: 'new'|'contacted'|'done' } -> { ok }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const RIDE_ACTIVE = ['driverAssigned', 'arriving', 'pickedUp', 'inProgress'];
const FOOD_ACTIVE = ['placed', 'accepted', 'ready', 'pickedUp'];
const FOOD_PAID = ['placed', 'accepted', 'ready', 'pickedUp', 'delivered'];

// Midnight today in New York, as an ISO time.
function startOfTodayET() {
  const ny = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const mid = new Date(ny); mid.setHours(0, 0, 0, 0);
  return new Date(Date.now() - (ny - mid)).toISOString();
}

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  const a = await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`);
  if (!a.length) return reply(200, { is_admin: false });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.action === 'alert_resolve') {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const r = await fetch(`${url}/rest/v1/ride_alerts?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
      body: JSON.stringify({ status: 'resolved', resolved_at: new Date().toISOString(), note: String(body.note || '').slice(0, 300) || null }) });
    return r.ok ? reply(200, { ok: true }) : reply(502, { error: 'Could not update.' });
  }

  if (body.action === 'lead_status') {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id) || !['new', 'contacted', 'done'].includes(body.status)) return reply(400, { error: 'Bad request' });
    const table = body.kind === 'hotel' ? 'hotel_leads' : 'restaurant_leads';
    const r = await fetch(`${url}/rest/v1/${table}?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify({ status: body.status }) });
    return r.ok ? reply(200, { ok: true }) : reply(502, { error: 'Could not update.' });
  }

  const since = encodeURIComponent(startOfTodayET());
  const [rides, food, rideActive, foodActive, appsPending, restPending, leads, rideRef, foodRef, fPay, dEarn, dFood, dExtra, alerts, supportOpen, hotelLeads, conciergeOpen] = await Promise.all([
    get(`rides?created_at=gte.${since}&select=status,fare_cents,women_only&limit=1000`),
    get(`food_orders?created_at=gte.${since}&status=neq.awaiting_payment&select=status,total_cents&limit=1000`),
    get(`rides?status=in.(${RIDE_ACTIVE.join(',')})&select=id&limit=500`),
    get(`food_orders?status=in.(${FOOD_ACTIVE.join(',')})&select=id&limit=500`),
    get('driver_applications?status=eq.pending&select=id&limit=200'),
    get('restaurants?status=eq.pending&select=id&limit=200'),
    get('restaurant_leads?status=in.(new,contacted)&select=id,created_at,restaurant_name,contact_name,email,phone,city,status&order=created_at.desc&limit=15'),
    get('rides?refund_status=eq.failed&select=ride_number,fare_cents,created_at&order=created_at.desc&limit=20'),
    get('food_orders?refund_status=eq.failed&select=order_number,total_cents,created_at&order=created_at.desc&limit=20'),
    get('food_payouts?status=eq.failed&select=id,amount_cents,error,created_at&order=created_at.desc&limit=20'),
    get('driver_earnings?status=eq.failed&select=id,net_cents,error,created_at&order=created_at.desc&limit=20'),
    get('driver_food_earnings?status=eq.failed&select=id,amount_cents,error,created_at&order=created_at.desc&limit=20'),
    get('driver_extra_payouts?status=eq.failed&select=id,kind,amount_cents,error,created_at&order=created_at.desc&limit=20'),
    get('ride_alerts?status=eq.open&select=id,created_at,ride_number,rider_name,rider_email,driver_name,driver_plate,pickup,dropoff,latitude,longitude,location_at&order=created_at.desc&limit=20'),
    get('support_tickets?status=eq.open&category=neq.curator&select=id&limit=500'),
    get('hotel_leads?status=in.(new,contacted)&select=id,created_at,hotel_name,contact_name,role,email,phone,city,rooms,message,status&order=created_at.desc&limit=15'),
    get('trip_plan_items?kind=eq.concierge&status=eq.requested&select=id&limit=200'),
  ]);

  const tally = (rows) => rows.reduce((m, r) => { m[r.status] = (m[r.status] || 0) + 1; return m; }, {});
  const problems = [
    ...rideRef.map((x) => ({ kind: 'Ride refund failed', ref: x.ride_number, cents: x.fare_cents, error: null, at: x.created_at })),
    ...foodRef.map((x) => ({ kind: 'Food refund failed', ref: x.order_number, cents: x.total_cents, error: null, at: x.created_at })),
    ...fPay.map((x) => ({ kind: 'Restaurant payout failed', ref: x.id.slice(0, 8), cents: x.amount_cents, error: x.error, at: x.created_at })),
    ...dEarn.map((x) => ({ kind: 'Driver ride payout failed', ref: x.id.slice(0, 8), cents: x.net_cents, error: x.error, at: x.created_at })),
    ...dFood.map((x) => ({ kind: 'Driver delivery payout failed', ref: x.id.slice(0, 8), cents: x.amount_cents, error: x.error, at: x.created_at })),
    ...dExtra.map((x) => ({ kind: `Driver ${x.kind || 'extra'} payout failed`, ref: x.id.slice(0, 8), cents: x.amount_cents, error: x.error, at: x.created_at })),
  ].sort((x, y) => String(y.at).localeCompare(String(x.at)));

  return reply(200, {
    is_admin: true,
    today: {
      rides: { total: rides.length, by_status: tally(rides), women_only: rides.filter((r) => r.women_only).length,
        fares_cents: rides.filter((r) => r.status !== 'cancelled').reduce((s, r) => s + (r.fare_cents || 0), 0), active_now: rideActive.length },
      food: { total: food.length, by_status: tally(food), sales_cents: food.filter((o) => FOOD_PAID.includes(o.status)).reduce((s, o) => s + (o.total_cents || 0), 0), active_now: foodActive.length },
    },
    pending: { driver_applications: appsPending.length, restaurants: restPending.length, support: supportOpen.length, concierge: conciergeOpen.length },
    leads,
    hotel_leads: hotelLeads,
    safety_alerts: alerts,
    problems,
  });
};
