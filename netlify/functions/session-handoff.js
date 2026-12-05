// Lets the app open the website already signed in, for the wallet-link page only.
// {action:'create'}  (Authorization: Bearer <app sign-in token>) -> { code }   one-time, valid 60 seconds
// {action:'redeem', code}  (no sign-in)                          -> { email, token_hash }  the page then calls verifyOtp({token_hash, type:'magiclink'})
// Only works while the token link switch is on. The code is stored hashed, used once, and never put in a server URL (the app sends it in the URL fragment).
const crypto = require('crypto');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const J = { 'Content-Type': 'application/json' };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const { url } = env();
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  const flag = await get('rewards_flags?key=eq.token_link_enabled&select=value');
  if (!(flag[0] && flag[0].value === true)) return reply(403, { error: 'Not available.' });

  if (body.action === 'create') {
    const user = await userFromRequest(event);
    if (!user) return reply(401, { error: 'Please sign in.' });
    const code = crypto.randomBytes(24).toString('base64url');
    const r = await fetch(`${url}/rest/v1/session_handoffs`, { method: 'POST', headers: serviceHeaders({ ...J, Prefer: 'return=minimal' }),
      body: JSON.stringify({ code_hash: sha(code), user_id: user.id, expires_at: new Date(Date.now() + 60000).toISOString() }) });
    if (!r.ok) return reply(500, { error: 'Could not start.' });
    return reply(200, { code });
  }

  if (body.action === 'redeem') {
    const code = String(body.code || '');
    if (code.length < 20 || code.length > 80) return reply(400, { error: 'Invalid link.' });
    // Atomic single use: only the request that flips used_at from null wins.
    const r = await fetch(`${url}/rest/v1/session_handoffs?code_hash=eq.${sha(code)}&used_at=is.null&expires_at=gt.${encodeURIComponent(new Date().toISOString())}`,
      { method: 'PATCH', headers: serviceHeaders({ ...J, Prefer: 'return=representation' }), body: JSON.stringify({ used_at: new Date().toISOString() }) });
    const rows = r.ok ? await r.json() : [];
    if (!rows.length) return reply(410, { error: 'This link expired. Open it again from the app.' });
    const u = await fetch(`${url}/auth/v1/admin/users/${rows[0].user_id}`, { headers: serviceHeaders() });
    const ud = u.ok ? await u.json() : null;
    if (!ud || !ud.email) return reply(500, { error: 'Could not sign you in.' });
    const g = await fetch(`${url}/auth/v1/admin/generate_link`, { method: 'POST', headers: serviceHeaders(J), body: JSON.stringify({ type: 'magiclink', email: ud.email }) });
    const gd = g.ok ? await g.json() : null;
    const th = gd && (gd.hashed_token || (gd.properties && gd.properties.hashed_token));
    if (!th) return reply(500, { error: 'Could not sign you in.' });
    return reply(200, { email: ud.email, token_hash: th });
  }
  return reply(400, { error: 'Unknown action.' });
};
