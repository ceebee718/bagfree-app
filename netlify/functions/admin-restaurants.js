// Admin only: review partner restaurant applications.
// POST {}                                          -> { is_admin, restaurants: [...] }  (pending first)
// POST { id, decision: 'approve'|'suspend'|'reject', note? } -> { ok }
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
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, restaurants: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.decision) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const note = String(body.note || '').trim().slice(0, 300) || null;
    const patch = body.decision === 'approve' ? { status: 'approved', approved_at: new Date().toISOString(), admin_note: note }
      : body.decision === 'suspend' || body.decision === 'reject' ? { status: 'suspended', is_open: false, admin_note: note } : null;
    if (!patch) return reply(400, { error: 'Bad decision' });
    const r = await fetch(`${url}/rest/v1/restaurants?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(patch) });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return reply(404, { error: 'Restaurant not found.' });
    await sendPush(row.owner_user_id, body.decision === 'approve'
      ? { title: 'You are approved!', body: 'Your restaurant is approved on BagFree. Open your menu and go live when you are ready.', data: { type: 'restaurant_decision' } }
      : { title: 'Update on your restaurant', body: note || 'Your restaurant application needs attention. Open the app for details.', data: { type: 'restaurant_decision' } });
    return reply(200, { ok: true });
  }

  const r = await fetch(`${url}/rest/v1/restaurants?select=id,name,address,phone,cuisine,category,status,is_open,created_at,admin_note&order=created_at.desc&limit=100`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  rows.sort((x, y) => (x.status === 'pending' ? 0 : 1) - (y.status === 'pending' ? 0 : 1));
  return reply(200, { is_admin: true, restaurants: rows });
};
