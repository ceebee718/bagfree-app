// Admin only: review referrals the system flagged (shared device/card, sign-up burst, chargeback).
// POST {}                                   -> { is_admin, items: [...] }
// POST { id, decision: 'clear'|'confirm' }  -> { ok }   clear = it's fine (stays out of automatic flags); confirm = keep it blocked
// Header: Authorization: Bearer <app sign-in token>
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const REASONS = { shared_device: 'Same phone used by both accounts', shared_card: 'Same card used by both accounts',
  sign_up_burst: 'Many sign-ups in one day', chargeback: 'A friend\'s ride was disputed with the bank' };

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
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, items: [] });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.decision) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    if (!['clear', 'confirm'].includes(body.decision)) return reply(400, { error: 'Bad decision' });
    // Clearing sets it back to pending; the next daily recalculation puts it in the right state.
    const patch = body.decision === 'clear'
      ? { status: 'pending', flagged_reason: null, cleared: true, reviewed_at: new Date().toISOString() }
      : { reviewed_at: new Date().toISOString() };
    const r = await fetch(`${url}/rest/v1/referrals?id=eq.${id}&status=eq.flagged`, {
      method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(patch) });
    const rows = r.ok ? await r.json() : [];
    if (!rows[0]) return reply(404, { error: 'That referral is no longer flagged.' });
    return reply(200, { ok: true });
  }

  const r = await fetch(`${url}/rest/v1/referrals?status=eq.flagged&reviewed_at=is.null&select=id,referrer_id,referred_id,flagged_reason,created_at&order=created_at.desc&limit=100`, { headers: serviceHeaders() });
  if (!r.ok) return reply(502, { error: 'Could not load referrals.' });
  const rows = await r.json();
  const ids = [...new Set(rows.flatMap((x) => [x.referrer_id, x.referred_id]))];
  const names = {};
  if (ids.length) {
    const p = await fetch(`${url}/rest/v1/profiles?id=in.(${ids.join(',')})&select=id,name`, { headers: serviceHeaders() });
    if (p.ok) for (const x of await p.json()) names[x.id] = x.name || 'Unnamed';
  }
  return reply(200, { is_admin: true, items: rows.map((x) => ({
    id: x.id, referrer: names[x.referrer_id] || 'Unknown', referred: names[x.referred_id] || 'Unknown',
    reason: x.flagged_reason, reason_text: REASONS[x.flagged_reason] || 'Flagged for review', created_at: x.created_at })) });
};
