// Admin only: the support inbox.
// POST { action: 'list', filter?: 'open'|'answered'|'closed'|'all' } -> { is_admin, tickets, counts }
// POST { action: 'get', id }                                         -> { ticket, messages }
// POST { action: 'reply', id, message, close? }                      -> { ok }   (pushes the customer)
// POST { action: 'status', id, status: 'open'|'closed' }             -> { ok }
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
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  if (!(await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length) return reply(200, { is_admin: false, tickets: [], counts: {} });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const patch = (id, b) => fetch(`${url}/rest/v1/support_tickets?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ ...b, updated_at: new Date().toISOString() }) });
  const idOk = /^[0-9a-f-]{36}$/.test(String(body.id || ''));

  try {
    if (body.action === 'get') {
      if (!idOk) return reply(400, { error: 'Bad id' });
      const t = (await get(`support_tickets?id=eq.${body.id}&select=*&limit=1`))[0];
      if (!t) return reply(404, { error: 'Request not found.' });
      return reply(200, { ticket: t, messages: await get(`support_messages?ticket_id=eq.${t.id}&select=sender,body,created_at&order=created_at.asc&limit=200`) });
    }
    if (body.action === 'reply') {
      if (!idOk) return reply(400, { error: 'Bad id' });
      const t = (await get(`support_tickets?id=eq.${body.id}&select=*&limit=1`))[0];
      if (!t) return reply(404, { error: 'Request not found.' });
      const message = String(body.message || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, ' ').trim().slice(0, 2000);
      if (!message) return reply(400, { error: 'Write a message first.' });
      await fetch(`${url}/rest/v1/support_messages`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ ticket_id: t.id, sender: 'staff', body: message }) });
      await patch(t.id, { status: body.close ? 'closed' : 'answered', last_from: 'staff', user_unread: true });
      await sendPush(t.user_id, { title: `BagFree support (${t.ticket_number})`, body: message.slice(0, 120), data: { type: 'support', ticket_id: t.id } }).catch((e) => console.error('support reply push failed', e.message));
      return reply(200, { ok: true });
    }
    if (body.action === 'status') {
      if (!idOk || !['open', 'closed'].includes(body.status)) return reply(400, { error: 'Bad request' });
      await patch(body.id, { status: body.status });
      return reply(200, { ok: true });
    }
    // list
    const f = String(body.filter || 'open');
    const where = f === 'all' ? '' : ['open', 'answered', 'closed'].includes(f) ? `&status=eq.${f}` : '&status=eq.open';
    const [tickets, all] = await Promise.all([
      get(`support_tickets?select=id,ticket_number,user_name,user_email,category,ref,subject,status,last_from,created_at,updated_at&category=neq.curator${where}&order=updated_at.desc&limit=100`),
      get('support_tickets?select=status&category=neq.curator&limit=2000'),
    ]);
    const counts = {};
    for (const x of all) counts[x.status] = (counts[x.status] || 0) + 1;
    return reply(200, { is_admin: true, tickets, counts });
  } catch (e) {
    console.error('admin-support failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
