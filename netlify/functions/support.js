// Customer / driver support. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'create', category, ref?, message } -> { ticket }
// POST { action: 'list' }                            -> { tickets: [...], unread }
// POST { action: 'get', id }                         -> { ticket, messages }   (marks staff replies as read)
// POST { action: 'reply', id, message }              -> { ok }
// POST { action: 'close', id }                       -> { ok }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { notifyAdmins, notifyCurator } = require('./lib/support-notify');

const CATEGORIES = ['ride', 'food', 'safety', 'payment', 'driver', 'restaurant', 'account', 'other'];
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, ' ').trim().slice(0, n);
const COLS = 'id,ticket_number,category,ref,subject,status,last_from,user_unread,created_at,updated_at';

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
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const mine = async (id) => (/^[0-9a-f-]{36}$/.test(String(id)) ? (await get(`support_tickets?id=eq.${id}&user_id=eq.${user.id}&select=*&limit=1`))[0] : null);

  try {
    if (body.action === 'list') {
      const tickets = await get(`support_tickets?user_id=eq.${user.id}&category=neq.curator&select=${COLS}&order=updated_at.desc&limit=50`);
      return reply(200, { tickets, unread: tickets.filter((t) => t.user_unread).length });
    }

    if (body.action === 'get') {
      const t = await mine(body.id);
      if (!t) return reply(404, { error: 'Request not found.' });
      const messages = await get(`support_messages?ticket_id=eq.${t.id}&select=sender,body,created_at&order=created_at.asc&limit=200`);
      if (t.user_unread) await fetch(`${url}/rest/v1/support_tickets?id=eq.${t.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ user_unread: false }) });
      return reply(200, { ticket: { ...t, user_unread: false }, messages });
    }

    if (body.action === 'create') {
      const category = CATEGORIES.includes(body.category) ? body.category : 'other';
      const message = clean(body.message, 2000);
      if (message.length < 5) return reply(400, { error: 'Please tell us a little more (at least 5 characters).' });
      // At most 5 new requests an hour per person.
      const since = new Date(Date.now() - 3600 * 1000).toISOString();
      if ((await get(`support_tickets?user_id=eq.${user.id}&created_at=gte.${since}&select=id&limit=6`)).length >= 5) return reply(429, { error: 'You have sent several requests already. We will get back to you soon.' });
      const prof = (await get(`profiles?id=eq.${user.id}&select=name&limit=1`))[0];
      const name = (prof && prof.name) || null;
      const ref = clean(body.ref, 40) || null;
      const row = { user_id: user.id, user_name: name, user_email: user.email || null, category, ref, subject: clean(message.split('\n')[0], 80) || 'Support request' };
      const r = await fetch(`${url}/rest/v1/support_tickets`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(row) });
      const t = r.ok ? (await r.json())[0] : null;
      if (!t) { console.error('support create failed', r.status, await r.text()); return reply(502, { error: 'Could not send your request. Please try again.' }); }
      await fetch(`${url}/rest/v1/support_messages`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ ticket_id: t.id, sender: 'user', body: message }) });
      await notifyAdmins(t, message, true);
      return reply(200, { ticket: t });
    }

    if (body.action === 'reply' || body.action === 'close') {
      const t = await mine(body.id);
      if (!t) return reply(404, { error: 'Request not found.' });
      if (body.action === 'close') {
        if (t.category === 'curator') return reply(400, { error: 'This chat stays open.' });
        await fetch(`${url}/rest/v1/support_tickets?id=eq.${t.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ status: 'closed', updated_at: new Date().toISOString() }) });
        return reply(200, { ok: true });
      }
      const message = clean(body.message, 2000);
      if (!message) return reply(400, { error: 'Write a message first.' });
      const recent = new Date(Date.now() - 600 * 1000).toISOString();
      if ((await get(`support_messages?ticket_id=eq.${t.id}&sender=eq.user&created_at=gte.${recent}&select=id&limit=11`)).length >= 10) return reply(429, { error: 'Please wait a few minutes before sending more.' });
      await fetch(`${url}/rest/v1/support_messages`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ ticket_id: t.id, sender: 'user', body: message }) });
      await fetch(`${url}/rest/v1/support_tickets?id=eq.${t.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ status: 'open', last_from: 'user', updated_at: new Date().toISOString() }) });
      if (t.category === 'curator') await notifyCurator(t, message); else await notifyAdmins(t, message, false);
      return reply(200, { ok: true });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('support failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
