// Admin only: Second Journey returns coming back.
// POST {}                                   -> { is_admin, returns: [{ order_number, delivery_address, location_label, return_date, return_method, return_window, return_note, overdue }] }  (soonest first)
// POST { order_number, action: 'received' } -> { ok }   (marks it returned and tells the customer)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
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
    const r = await fetch(`${url}/rest/v1/orders?order_number=eq.${encodeURIComponent(num)}&return_status=eq.scheduled`, {
      method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ return_status: 'returned', returned_at: new Date().toISOString(), updated_at: new Date().toISOString() }) });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return reply(404, { error: 'No scheduled return for that order.' });
    await fetch(`${url}/rest/v1/order_events`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
      body: JSON.stringify({ order_id: row.id, status: row.status || 'delivered', description: 'Return received. Thank you!' }) });
    await sendPush(row.user_id, { title: 'Return received', body: `We have your Second Journey items from order ${num}. Thank you!`, data: { type: 'order', order_number: num } });
    return reply(200, { ok: true });
  }

  const r = await fetch(`${url}/rest/v1/orders?return_status=eq.scheduled&select=order_number,delivery_address,location_label,return_date,return_method,return_window,return_note&order=return_date.asc&limit=200`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  const now = Date.now();
  return reply(200, { is_admin: true, returns: rows.map((x) => ({ ...x, overdue: x.return_date ? new Date(x.return_date).getTime() + 12 * 3600 * 1000 < now : false })) });
};
