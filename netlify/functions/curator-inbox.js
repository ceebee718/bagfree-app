// A curator's own inbox (curators who have a BagFree login). Header: Authorization: Bearer <app sign-in token>
// POST { action: 'me' }                    -> { is_curator }
// POST { action: 'list' }                  -> { tickets: [...] }   (travelers assigned to me)
// POST { action: 'get', id }               -> { ticket, messages }
// POST { action: 'reply', id, message }    -> { ok }   (pushes the traveler)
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
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const mine = await get(`curators?user_id=eq.${user.id}&select=id,name&limit=20`);
  if (!mine.length) return reply(200, { is_curator: false, tickets: [] });
  const ids = mine.map((c) => c.id).join(',');
  const own = async (id) => (/^[0-9a-f-]{36}$/.test(String(id)) ? (await get(`support_tickets?id=eq.${id}&category=eq.curator&curator_id=in.(${ids})&select=*&limit=1`))[0] : null);

  try {
    if (body.action === 'me') return reply(200, { is_curator: true });
    if (body.action === 'get') {
      const t = await own(body.id);
      if (!t) return reply(404, { error: 'Chat not found.' });
      return reply(200, { ticket: t, messages: await get(`support_messages?ticket_id=eq.${t.id}&select=sender,body,created_at&order=created_at.asc&limit=300`) });
    }
    if (body.action === 'reply') {
      const t = await own(body.id);
      if (!t) return reply(404, { error: 'Chat not found.' });
      const message = String(body.message || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, ' ').trim().slice(0, 2000);
      if (!message) return reply(400, { error: 'Write a message first.' });
      await fetch(`${url}/rest/v1/support_messages`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ ticket_id: t.id, sender: 'staff', body: message }) });
      await fetch(`${url}/rest/v1/support_tickets?id=eq.${t.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ status: 'answered', last_from: 'staff', user_unread: true, updated_at: new Date().toISOString() }) });
      const who = (mine.find((c) => c.id === t.curator_id) || mine[0]).name;
      await sendPush(t.user_id, { title: `${String(who).split(' ')[0]}, your Valet by Nuor curator`, body: message.slice(0, 120), data: { type: 'curator_chat', ticket_id: t.id } }).catch((e) => console.error('curator reply push failed', e.message));
      return reply(200, { ok: true });
    }
    const tickets = await get(`support_tickets?category=eq.curator&curator_id=in.(${ids})&select=id,ticket_number,user_name,user_email,subject,status,last_from,created_at,updated_at,category,ref&order=updated_at.desc&limit=100`);
    return reply(200, { is_curator: true, tickets });
  } catch (e) {
    console.error('curator-inbox failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
