// The app's Driver mode: "am I a driver?" and the on/off duty switch.
// POST {}                    -> { is_driver, name?, on_duty? }
// POST { on_duty: true|false } -> same, after switching
// Header: Authorization: Bearer <app sign-in token>

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const { url } = env();
  const where = `user_id=eq.${user.id}&active=eq.true`;

  if (typeof body.on_duty === 'boolean') {
    const r = await fetch(`${url}/rest/v1/drivers?${where}`, {
      method: 'PATCH',
      headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ on_duty: body.on_duty }),
    });
    const rows = r.ok ? await r.json() : [];
    if (!rows[0]) return reply(200, { is_driver: false });
    return reply(200, { is_driver: true, name: rows[0].name, on_duty: rows[0].on_duty });
  }

  const r = await fetch(`${url}/rest/v1/drivers?${where}&select=name,on_duty&limit=1`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  if (!rows[0]) return reply(200, { is_driver: false });
  return reply(200, { is_driver: true, name: rows[0].name, on_duty: rows[0].on_duty });
};
