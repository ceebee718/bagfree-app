// Driver app: "I am here" while on duty (used for the nearby-drivers view riders see).
// POST { latitude, longitude } -> { ok: true }
// Header: Authorization: Bearer <app sign-in token>. Only an on-duty, active driver is accepted.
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
  const lat = Number(body.latitude), lng = Number(body.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return reply(400, { error: 'Bad position' });
  const { url } = env();
  const d = await fetch(`${url}/rest/v1/drivers?user_id=eq.${user.id}&active=eq.true&on_duty=eq.true&select=name&limit=1`, { headers: serviceHeaders() });
  const drv = d.ok ? (await d.json())[0] : null;
  if (!drv) return reply(409, { error: 'You are not on duty.' });
  const res = await fetch(`${url}/rest/v1/driver_presence?on_conflict=driver_name`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({ driver_name: drv.name, lat, lng, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) { console.error('presence failed', await res.text()); return reply(502, { error: 'Could not update.' }); }
  return reply(200, { ok: true });
};
