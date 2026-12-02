// Admin only: grant (or take back) rewards credits.
// POST {}                                          -> { is_admin }
// POST { email | user_id, amount_cents, note }     -> { ok, balance_cents }   (amount_cents may be negative to take back; |amount| <= $500)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const crypto = require('crypto');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  if (body.amount_cents === undefined) return reply(200, { is_admin: true });

  const cents = Math.trunc(Number(body.amount_cents));
  if (!Number.isFinite(cents) || cents === 0 || Math.abs(cents) > 50000) return reply(400, { error: 'Enter an amount between $0.01 and $500.' });
  const note = String(body.note || '').trim().slice(0, 200);

  let target = null;
  if (body.user_id && UUID.test(String(body.user_id))) target = String(body.user_id);
  else if (body.email) {
    const email = String(body.email).trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply(400, { error: 'Enter a valid email.' });
    const f = await fetch(`${url}/rest/v1/rpc/admin_find_user`, { method: 'POST', headers: serviceHeaders(json), body: JSON.stringify({ p_email: email }) });
    target = f.ok ? await f.json() : null;
  }
  if (!target) return reply(404, { error: 'No customer found with that email.' });

  const p = await fetch(`${url}/rest/v1/profiles?id=eq.${target}&select=id&limit=1`, { headers: serviceHeaders() });
  if (!(p.ok && (await p.json()).length > 0)) return reply(404, { error: 'That customer has no BagFree profile yet.' });

  const key = 'admin:' + (body.request_id ? String(body.request_id).slice(0, 60) : crypto.randomUUID());
  const g = await fetch(`${url}/rest/v1/rpc/grant_credits`, {
    method: 'POST', headers: serviceHeaders(json),
    body: JSON.stringify({ p_user: target, p_cents: cents, p_reason: cents > 0 ? 'admin_grant' : 'admin_adjust', p_note: note || null, p_ref: 'admin:' + user.id, p_key: key }),
  });
  if (!g.ok) { console.error('grant_credits failed', g.status); return reply(500, { error: 'Could not grant credits.' }); }
  const balance = await g.json();
  if (cents > 0) {
    await sendPush(target, { title: 'You received credits', body: `$${(cents / 100).toFixed(2)} in BagFree credits was added to your account.${note ? ' ' + note : ''}`, data: { type: 'credits' } });
  }
  return reply(200, { ok: true, balance_cents: balance });
};
