// Admin only: Second Journey returns coming back.
// POST {}                                   -> { is_admin, returns: [{ order_number, delivery_address, location_label, return_date, return_method, return_window, return_note, overdue }] }  (soonest first)
// Rentals the customer never scheduled a return for are listed too (unscheduled: true), due on the date set when they paid.
// POST { order_number, action: 'received' } -> { ok }   (marks it returned and tells the customer)
// POST { order_number, action: 'charge_unreturned' } -> { ok, charged_cents }  (only after the return date plus the grace period; charges the card saved at checkout)
// Each row also carries unreturned_fee_cents, can_charge and charge_after (when charging becomes allowed).
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const Stripe = require('stripe');
const { sendPush } = require('./lib/push');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  const a = await fetch(`${url}/rest/v1/app_admins?user_id=eq.${user.id}&select=user_id&limit=1`, { headers: serviceHeaders() });
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, returns: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.action === 'received') {
    const num = String(body.order_number || '');
    if (!/^BF-\d+$/.test(num)) return reply(400, { error: 'Bad order number' });
    const r = await fetch(`${url}/rest/v1/orders?order_number=eq.${encodeURIComponent(num)}&return_status=in.(scheduled,none)`, {
      method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ return_status: 'returned', returned_at: new Date().toISOString(), updated_at: new Date().toISOString() }) });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return reply(404, { error: 'No scheduled return for that order.' });
    await fetch(`${url}/rest/v1/order_events`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify({ order_id: row.id, status: row.status || 'delivered', description: 'Return received. Thank you!' }) });
    await sendPush(row.user_id, { title: 'Return received', body: `We have your Second Journey items from order ${num}. Thank you!`, data: { type: 'order', order_number: num } });
    return reply(200, { ok: true });
  }

  const graceDays = async () => {
    const g = await fetch(`${url}/rest/v1/service_prices?key=eq.return_grace_days&select=cents`, { headers: serviceHeaders() });
    const v = g.ok ? ((await g.json())[0] || {}).cents : null;
    return Number.isFinite(v) ? v : 3;
  };

  if (body.action === 'charge_unreturned') {
    const num = String(body.order_number || '');
    if (!/^BF-\d+$/.test(num)) return reply(400, { error: 'Bad order number' });
    const { stripe: stripeKey } = env();
    if (!stripeKey) return reply(500, { error: 'Payments are not configured on the server' });
    const r = await fetch(`${url}/rest/v1/orders?order_number=eq.${encodeURIComponent(num)}&select=id,user_id,status,return_status,return_date,return_due_at,unreturned_fee_cents,stripe_customer,stripe_payment_method,unreturned_charged_at,currency`, { headers: serviceHeaders() });
    const o = r.ok ? (await r.json())[0] : null;
    if (!o) return reply(404, { error: 'Order not found.' });
    const dueIso = o.return_date || o.return_due_at;
    if (!['scheduled', 'none'].includes(o.return_status) || !dueIso) return reply(409, { error: 'Only a rental that has not come back can be charged.' });
    if (o.unreturned_charged_at) return reply(409, { error: 'Already charged.' });
    if (!(o.unreturned_fee_cents > 0)) return reply(409, { error: 'No replacement value is set for these items.' });
    if (!o.stripe_customer || !o.stripe_payment_method) return reply(409, { error: 'No card was saved for this order.' });
    const after = new Date(dueIso).getTime() + 12 * 3600 * 1000 + (await graceDays()) * 24 * 3600 * 1000;
    if (Date.now() < after) return reply(409, { error: 'Still inside the grace period.' });
    const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
    let pi;
    try {
      pi = await stripe.paymentIntents.create({
        amount: o.unreturned_fee_cents, currency: o.currency || 'usd', customer: o.stripe_customer, payment_method: o.stripe_payment_method,
        off_session: true, confirm: true, description: `BagFree unreturned Second Journey items, order ${num}`.slice(0, 300),
        metadata: { type: 'unreturned_fee', order_id: o.id, order_number: num, user_id: o.user_id },
      }, { idempotencyKey: `unreturned:${o.id}:${o.unreturned_fee_cents}` });
    } catch (e) {
      console.error('unreturned charge failed', num, e.code || e.message);
      return reply(402, { error: e.code === 'authentication_required' ? 'The bank needs the customer to approve this charge. Contact them directly.' : 'The card was declined. Contact the customer.' });
    }
    if (pi.status !== 'succeeded') return reply(402, { error: 'The charge did not go through. Contact the customer.' });
    await fetch(`${url}/rest/v1/orders?id=eq.${o.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify({ return_status: 'unreturned_charged', unreturned_charged_at: new Date().toISOString(), unreturned_charge_pi: pi.id, updated_at: new Date().toISOString() }) });
    await fetch(`${url}/rest/v1/order_events`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify({ order_id: o.id, status: o.status || 'delivered', description: `Items not returned: $${(o.unreturned_fee_cents / 100).toFixed(2)} replacement charge` }) });
    await sendPush(o.user_id, { title: 'Items not returned', body: `We could not get your Second Journey items back, so $${(o.unreturned_fee_cents / 100).toFixed(2)} was charged to your card. Contact support if this is a mistake.`, data: { type: 'order', order_number: num } });
    return reply(200, { ok: true, charged_cents: o.unreturned_fee_cents });
  }

  const r = await fetch(`${url}/rest/v1/orders?or=(return_status.eq.scheduled,and(return_status.eq.none,return_due_at.not.is.null,unreturned_fee_cents.gt.0,payment_status.eq.paid,service_label.eq.Second%20Journey))&select=order_number,delivery_address,location_label,return_date,return_due_at,return_status,return_method,return_window,return_note,unreturned_fee_cents,stripe_payment_method&limit=200`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  const now = Date.now();
  const grace = await graceDays();
  const dueOf = (x) => x.return_date || x.return_due_at;
  rows.sort((a, b) => new Date(dueOf(a)) - new Date(dueOf(b)));
  return reply(200, { is_admin: true, grace_days: grace, returns: rows.map((x) => {
    const due = dueOf(x) ? new Date(dueOf(x)).getTime() + 12 * 3600 * 1000 : null;
    const chargeAfter = due == null ? null : due + grace * 24 * 3600 * 1000;
    const { stripe_payment_method: pm, ...rest } = x;
    return { ...rest, return_date: dueOf(x), unscheduled: x.return_status === 'none', overdue: due != null && due < now, charge_after: chargeAfter ? new Date(chargeAfter).toISOString() : null,
      can_charge: chargeAfter != null && now >= chargeAfter && x.unreturned_fee_cents > 0 && !!pm };
  }) });
};
