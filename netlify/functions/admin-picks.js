// Admin only: curator picks (staff-written recommendations members can save and share).
// Header: Authorization: Bearer <app sign-in token>
// POST {}                                   -> { is_admin, items: [...] }   (all picks, newest first)
// POST { action:'save', id?, title, blurb?, category, city?, link_url?, image_url?, published, sort? } -> { ok, id }
// POST { action:'delete', id }              -> { ok }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const CATEGORIES = ['eat', 'shop', 'see', 'wellness', 'stay', 'other'];
const isId = (s) => /^[0-9a-f-]{36}$/.test(String(s || ''));
const httpsUrl = (s) => { const v = String(s || '').trim(); if (!v) return null; try { const u = new URL(v); return u.protocol === 'https:' ? u.toString() : false; } catch { return false; } };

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

  if (body.action === 'delete') {
    if (!isId(body.id)) return reply(400, { error: 'Bad id' });
    const r = await fetch(`${url}/rest/v1/curator_picks?id=eq.${body.id}`, { method: 'DELETE', headers: serviceHeaders({ Prefer: 'return=minimal' }) });
    return r.ok ? reply(200, { ok: true }) : reply(502, { error: 'Could not delete.' });
  }

  if (body.action === 'save') {
    const title = String(body.title || '').trim();
    if (title.length < 2 || title.length > 100) return reply(400, { error: 'Give it a title (2 to 100 characters).' });
    const blurb = String(body.blurb || '').trim().slice(0, 600) || null;
    const category = CATEGORIES.includes(body.category) ? body.category : 'other';
    const link = httpsUrl(body.link_url), image = httpsUrl(body.image_url);
    if (link === false) return reply(400, { error: 'The link must start with https://' });
    if (image === false) return reply(400, { error: 'The image link must start with https://' });
    const row = { title, blurb, category, city: String(body.city || '').trim().slice(0, 60) || null, link_url: link, image_url: image,
      published: body.published !== false, sort: Math.max(-1000, Math.min(1000, parseInt(body.sort, 10) || 0)) };
    const r = body.id
      ? (isId(body.id) ? await fetch(`${url}/rest/v1/curator_picks?id=eq.${body.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(row) }) : null)
      : await fetch(`${url}/rest/v1/curator_picks`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(row) });
    const rows = r && r.ok ? await r.json() : [];
    return rows[0] ? reply(200, { ok: true, id: rows[0].id }) : reply(502, { error: 'Could not save.' });
  }

  const r = await fetch(`${url}/rest/v1/curator_picks?select=*&order=created_at.desc&limit=300`, { headers: serviceHeaders() });
  return r.ok ? reply(200, { is_admin: true, items: await r.json() }) : reply(502, { error: 'Could not load picks.' });
};
