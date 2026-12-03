// A traveler's own curator. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'mine' } -> { curator: {id,name,photo_url,bio,city}|null, ticket_id|null, unread }
// POST { action: 'open' } -> { ticket_id, curator }   (starts the chat with the assigned curator; reading and sending use the `support` function)
// A curator is assigned to a traveler by an admin (admin-curators.js); there is no charge yet.
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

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
  try { body = JSON.parse(event.body || '{}'); } catch {}

  try {
    const asg = (await get(`curator_assignments?user_id=eq.${user.id}&select=curator_id&limit=1`))[0];
    const curator = asg ? (await get(`curators?id=eq.${asg.curator_id}&active=eq.true&select=id,name,photo_url,bio,city&limit=1`))[0] || null : null;
    let ticket = (await get(`support_tickets?user_id=eq.${user.id}&category=eq.curator&select=id,curator_id,user_unread&limit=1`))[0] || null;

    if (body.action === 'open') {
      if (!curator) return reply(409, { error: 'You do not have a curator yet. Send us a concierge request and we will match you with one.' });
      if (!ticket) {
        const prof = (await get(`profiles?id=eq.${user.id}&select=name&limit=1`))[0];
        const ins = await fetch(`${url}/rest/v1/support_tickets`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify({
          user_id: user.id, user_name: (prof && prof.name) || null, user_email: user.email || null, category: 'curator', curator_id: curator.id, subject: `Chat with ${curator.name}`, status: 'answered', last_from: 'staff' }) });
        ticket = ins.ok ? (await ins.json())[0] : (await get(`support_tickets?user_id=eq.${user.id}&category=eq.curator&select=id,curator_id,user_unread&limit=1`))[0];
      } else if (ticket.curator_id !== curator.id) {
        await fetch(`${url}/rest/v1/support_tickets?id=eq.${ticket.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ curator_id: curator.id, subject: `Chat with ${curator.name}` }) });
      }
      if (!ticket) return reply(502, { error: 'Could not open the chat. Please try again.' });
      return reply(200, { ticket_id: ticket.id, curator });
    }
    return reply(200, { curator, ticket_id: ticket ? ticket.id : null, unread: !!(ticket && ticket.user_unread) });
  } catch (e) {
    console.error('curator-chat failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
