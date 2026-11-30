// Saves (or removes) this phone's push token for the signed-in rider.
// POST { token, platform?, action?: 'register' | 'unregister' }
// Header: Authorization: Bearer <app sign-in token>
// Service-role write so a phone that changes hands moves to the new account
// instead of staying with the old one.

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }
  const token = String(body.token || '');
  if (token.length < 20 || token.length > 4096) return reply(400, { error: 'Bad token' });
  const { url } = env();

  if (body.action === 'unregister') {
    // Only remove it if it belongs to this user.
    await fetch(`${url}/rest/v1/device_tokens?token=eq.${encodeURIComponent(token)}&user_id=eq.${user.id}`,
      { method: 'DELETE', headers: serviceHeaders() });
    return reply(200, { ok: true });
  }

  const platform = ['android', 'ios'].includes(body.platform) ? body.platform : 'android';
  const res = await fetch(`${url}/rest/v1/device_tokens?on_conflict=token`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({ token, user_id: user.id, platform, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) { console.error('register-device failed', await res.text()); return reply(502, { error: 'Could not save the device' }); }
  return reply(200, { ok: true });
};
