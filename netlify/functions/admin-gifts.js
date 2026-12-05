// Admin only: the monthly random gift draw and shipping.
// POST { action: 'list' }                       -> { is_admin, settings, gifts: [...] }  (claimed first)
// POST { action: 'draw', count? }               -> { drawn, pushed, emailed }  (forces a draw now, even if this month already ran)
// POST { action: 'ship', id, tracking? }        -> { ok }  (marks shipped; the winner is notified)
// POST { action: 'settings', draw_count?, draw_enabled?, offer_days? } -> { ok }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { runDraw } = require('./lib/gift-draw');

const UUID = /^[0-9a-f-]{36}$/;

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
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, gifts: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  try {
    if (body.action === 'draw') {
      const n = body.count == null ? null : Math.max(1, Math.min(200, Math.round(Number(body.count)) || 0)) || null;
      return reply(200, { ok: true, ...(await runDraw({ force: true, count: n })) });
    }
    if (body.action === 'ship') {
      if (!UUID.test(String(body.id || ''))) return reply(400, { error: 'Bad id' });
      const tracking = String(body.tracking || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80) || null;
      const r = await fetch(`${url}/rest/v1/gifts?id=eq.${body.id}&status=eq.claimed`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
        body: JSON.stringify({ status: 'shipped', tracking_number: tracking }) });
      const rows = r.ok ? await r.json() : [];
      if (!rows.length) return reply(409, { error: 'That gift is not waiting to be shipped.' });
      return reply(200, { ok: true });
    }
    if (body.action === 'settings') {
      const patch = {};
      if (body.draw_count != null) { const n = Math.round(Number(body.draw_count)); if (!(n >= 0 && n <= 200)) return reply(400, { error: 'Winners per month: 0 to 200.' }); patch.draw_count = n; }
      if (typeof body.draw_enabled === 'boolean') patch.draw_enabled = body.draw_enabled;
      if (body.offer_days != null) { const n = Math.round(Number(body.offer_days)); if (!(n >= 3 && n <= 90)) return reply(400, { error: 'Days to accept: 3 to 90.' }); patch.offer_days = n; }
      if (!Object.keys(patch).length) return reply(400, { error: 'Nothing to change.' });
      await fetch(`${url}/rest/v1/gift_settings?id=eq.1`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify(patch) });
      return reply(200, { ok: true });
    }
    const [g, s] = await Promise.all([
      fetch(`${url}/rest/v1/gifts?select=id,status,source,item_name,ship_name,ship_line1,ship_line2,ship_city,ship_region,ship_postal,ship_phone,tracking_number,offered_at,expires_at,claimed_at&order=offered_at.desc&limit=200`, { headers: serviceHeaders() }),
      fetch(`${url}/rest/v1/gift_settings?id=eq.1&select=*`, { headers: serviceHeaders() }),
    ]);
    const gifts = g.ok ? await g.json() : [];
    const order = { claimed: 0, offered: 1, shipped: 2 };
    gifts.sort((x, y) => (order[x.status] ?? 3) - (order[y.status] ?? 3));
    return reply(200, { is_admin: true, settings: s.ok ? (await s.json())[0] : null, gifts });
  } catch (e) {
    console.error('admin gifts failed', e.message);
    return reply(502, { error: 'Could not do that right now.' });
  }
};
