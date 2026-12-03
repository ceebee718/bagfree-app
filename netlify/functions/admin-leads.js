// Admin only: the restaurant leads inbox (applications from /restaurants.html).
// POST { filter?: 'open'|'all'|'new'|'contacted'|'onboarded'|'declined' } -> { is_admin, leads: [...], counts: {status: n} }
// POST { id, status?, note? } -> { ok }    (status: new|contacted|onboarded|declined|done; note: your private note)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const STATUSES = ['new', 'contacted', 'onboarded', 'declined', 'done'];

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  if (!(await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length) return reply(200, { is_admin: false, leads: [], counts: {} });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.id) {
    const id = String(body.id);
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const patch = { updated_at: new Date().toISOString() };
    if (body.status !== undefined) { if (!STATUSES.includes(body.status)) return reply(400, { error: 'Bad status' }); patch.status = body.status; }
    if (body.note !== undefined) patch.admin_note = String(body.note).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 500) || null;
    const r = await fetch(`${url}/rest/v1/restaurant_leads?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify(patch) });
    return r.ok ? reply(200, { ok: true }) : reply(502, { error: 'Could not update.' });
  }

  const f = String(body.filter || 'open');
  const where = f === 'all' ? '' : f === 'open' ? '&status=in.(new,contacted)' : STATUSES.includes(f) ? `&status=eq.${f}` : '&status=in.(new,contacted)';
  const [leads, all] = await Promise.all([
    get(`restaurant_leads?select=id,created_at,restaurant_name,contact_name,email,phone,city,address,cuisine,message,status,admin_note${where}&order=created_at.desc&limit=100`),
    get('restaurant_leads?select=status&limit=1000'),
  ]);
  const counts = {};
  for (const x of all) counts[x.status] = (counts[x.status] || 0) + 1;
  return reply(200, { is_admin: true, leads, counts });
};
