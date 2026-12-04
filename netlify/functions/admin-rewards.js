// Admin only: BAG Rewards settings and a few totals. Header: Authorization: Bearer <app sign-in token>
// POST {}                              -> { is_admin, settings: [{key, source, label, value}], stats }
// POST { key: 'bonus_points_referrer', value: 300 } -> { ok }   (only the settings listed below can be changed)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const SETTINGS = [
  { key: 'rider_points_per_dollar', table: 'points_rules', label: 'Points per $1 on rides', max: 20 },
  { key: 'order_points_per_dollar', table: 'points_rules', label: 'Points per $1 on orders', max: 20 },
  { key: 'bonus_points_referrer', table: 'referral_settings', label: 'Points you earn when a friend takes a first ride', max: 5000 },
  { key: 'bonus_points_friend', table: 'referral_settings', label: 'Points your friend earns for joining with your code', max: 5000 },
  { key: 'shop_redeem_enabled', table: 'points_rules', label: 'Store redemption on (1) or off (0)', max: 1 },
];

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  if (!(await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length) return reply(200, { is_admin: false });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.key !== undefined) {
    const s = SETTINGS.find((x) => x.key === body.key);
    const v = Number(body.value);
    if (!s || !Number.isInteger(v) || v < 0 || v > s.max) return reply(400, { error: 'That value is not allowed.' });
    const r = await fetch(`${url}/rest/v1/${s.table}?key=eq.${s.key}`, { method: 'PATCH',
      headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }), body: JSON.stringify({ value: v }) });
    const rows = r.ok ? await r.json() : [];
    return rows.length ? reply(200, { ok: true }) : reply(502, { error: 'Could not save.' });
  }

  const [rules, refs, issued, balances] = await Promise.all([
    get('points_rules?select=key,value'), get('referral_settings?select=key,value'),
    get(`reward_redemptions?status=eq.issued&created_at=gte.${encodeURIComponent(new Date(Date.now() - 30 * 86400000).toISOString())}&select=value_cents&limit=2000`),
    get('profiles?rewards_points=gt.0&select=rewards_points&limit=5000'),
  ]);
  const val = (rows, k) => { const x = rows.find((r) => r.key === k); return x ? Number(x.value) : null; };
  return reply(200, {
    is_admin: true,
    settings: SETTINGS.map((s) => ({ key: s.key, label: s.label, max: s.max, value: val(s.table === 'points_rules' ? rules : refs, s.key) })),
    stats: { codes_30d: issued.length, redeemed_cents_30d: issued.reduce((a, x) => a + (x.value_cents || 0), 0),
      members_with_points: balances.length, points_outstanding: balances.reduce((a, x) => a + (x.rewards_points || 0), 0) },
  });
};
