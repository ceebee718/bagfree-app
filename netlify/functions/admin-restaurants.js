// Admin only: review partner restaurant applications.
// POST {}                                          -> { is_admin, restaurants: [...] }  (pending first)
// POST { id, decision: 'approve'|'suspend'|'reject', note? } -> { ok }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const { parseMenu } = require('./lib/menu-parse');

const CATEGORIES = ['burgers', 'pizza', 'healthy', 'caribbean', 'coffee', 'desserts', 'southern', 'seafood', 'asian', 'mexican', 'other'];
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);

// Saves parsed menu text for a restaurant (replace=true clears the old menu first). -> { categories, items }
async function importMenu(url, json, restaurantId, text, replace) {
  const parsed = parseMenu(text);
  if (!parsed.categories.length) return null;
  const q = (m, path, b, prefer) => fetch(`${url}/rest/v1/${path}`, { method: m, headers: serviceHeaders({ ...json, Prefer: prefer || 'return=representation' }), body: b ? JSON.stringify(b) : undefined });
  if (replace) { await q('DELETE', `menu_items?restaurant_id=eq.${restaurantId}`, null, 'return=minimal'); await q('DELETE', `menu_categories?restaurant_id=eq.${restaurantId}`, null, 'return=minimal'); }
  const base = replace ? 0 : ((await (await fetch(`${url}/rest/v1/menu_categories?restaurant_id=eq.${restaurantId}&select=sort_order&order=sort_order.desc&limit=1`, { headers: serviceHeaders() })).json())[0] || { sort_order: -1 }).sort_order + 1;
  const cr = await q('POST', 'menu_categories', parsed.categories.map((c, i) => ({ restaurant_id: restaurantId, name: clean(c.name, 60), sort_order: base + i })));
  const cats = cr.ok ? await cr.json() : [];
  if (cats.length !== parsed.categories.length) throw new Error('category insert failed');
  const rows = [];
  parsed.categories.forEach((c, i) => c.items.forEach((it, j) => rows.push({ restaurant_id: restaurantId, category_id: cats[i].id, name: clean(it.name, 80), description: clean(it.description, 300), price_cents: it.price_cents, available: true, sort_order: j })));
  const ir = await q('POST', 'menu_items', rows, 'return=minimal');
  if (!ir.ok) throw new Error('item insert failed ' + ir.status);
  return { categories: cats.length, items: rows.length };
}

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
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, restaurants: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.action === 'menu_import') {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    try {
      const n = await importMenu(url, json, id, body.menu_text, body.replace === true);
      if (!n) return reply(422, { error: 'No menu items found. Put each item on its own line with a price, e.g. "Classic Burger - 12.50 - Beef, cheddar".' });
      return reply(200, { ok: true, ...n });
    } catch (e) { console.error('menu import failed', e.message); return reply(502, { error: 'Could not save the menu.' }); }
  }

  if (body.action === 'create') {
    // Admin sets up a restaurant on behalf of an owner who already has a BagFree account.
    const email = clean(body.owner_email, 160);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply(400, { error: 'Enter the owner\'s email (they need a BagFree account first).' });
    const name = clean(body.name, 80), address = clean(body.address, 200);
    const lat = Number(body.lat), lng = Number(body.lng);
    if (!name || !address || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return reply(400, { error: 'Name and a valid address are required.' });
    const f = await fetch(`${url}/rest/v1/rpc/admin_find_user`, { method: 'POST', headers: serviceHeaders(json), body: JSON.stringify({ p_email: email }) });
    const owner = f.ok ? await f.json() : null;
    if (!owner) return reply(404, { error: 'No BagFree account with that email. Ask them to sign up in the app first.' });
    const approve = body.approve !== false;
    const r = await fetch(`${url}/rest/v1/restaurants`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify({
      owner_user_id: owner, name, address, lat, lng, phone: clean(body.phone, 30) || null, cuisine: clean(body.cuisine, 60),
      category: CATEGORIES.includes(body.category) ? body.category : 'other', tagline: clean(body.tagline, 120),
      ...(approve ? { status: 'approved', approved_at: new Date().toISOString() } : {}) }) });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) { console.error('restaurant create failed', r.status); return reply(502, { error: 'Could not create the restaurant.' }); }
    let menu = null;
    if (String(body.menu_text || '').trim()) { try { menu = await importMenu(url, json, row.id, body.menu_text, true); } catch (e) { console.error('menu import failed', e.message); } }
    if (approve) await sendPush(owner, { title: 'Your restaurant is on BagFree', body: 'We set up your restaurant and menu. Open "Sell on BagFree" to review it and go live.', data: { type: 'restaurant_decision' } });
    return reply(200, { ok: true, id: row.id, menu });
  }

  if (body.action === 'feature') {
    // Admin gives (or removes) a free Featured placement, e.g. for a founding partner. days: 0 removes it.
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const days = Math.max(0, Math.min(365, Math.floor(Number(body.days) || 0)));
    const g = await fetch(`${url}/rest/v1/restaurants?id=eq.${id}&select=lat,lng,address&limit=1`, { headers: serviceHeaders() });
    const cur = g.ok ? (await g.json())[0] : null;
    if (!cur) return reply(404, { error: 'Restaurant not found.' });
    const patch = days ? { featured_until: new Date(Date.now() + days * 86400000).toISOString(), featured_city: require('./lib/featured').cityFor(cur) } : { featured_until: null };
    const r = await fetch(`${url}/rest/v1/restaurants?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify(patch) });
    if (!r.ok) return reply(502, { error: 'Could not update.' });
    return reply(200, { ok: true });
  }

  if (body.decision) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const note = String(body.note || '').trim().slice(0, 300) || null;
    const patch = body.decision === 'approve' ? { status: 'approved', approved_at: new Date().toISOString(), admin_note: note }
      : body.decision === 'suspend' || body.decision === 'reject' ? { status: 'suspended', is_open: false, admin_note: note } : null;
    if (!patch) return reply(400, { error: 'Bad decision' });
    const r = await fetch(`${url}/rest/v1/restaurants?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(patch) });
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return reply(404, { error: 'Restaurant not found.' });
    await sendPush(row.owner_user_id, body.decision === 'approve'
      ? { title: 'You are approved!', body: 'Your restaurant is approved on BagFree. Open your menu and go live when you are ready.', data: { type: 'restaurant_decision' } }
      : { title: 'Update on your restaurant', body: note || 'Your restaurant application needs attention. Open the app for details.', data: { type: 'restaurant_decision' } });
    return reply(200, { ok: true });
  }

  const r = await fetch(`${url}/rest/v1/restaurants?select=id,name,address,phone,contact_email,contact_name,cuisine,category,status,is_open,created_at,admin_note&order=created_at.desc&limit=100`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  rows.sort((x, y) => (x.status === 'pending' ? 0 : 1) - (y.status === 'pending' ? 0 : 1));
  return reply(200, { is_admin: true, restaurants: rows });
};
exports._importMenu = importMenu;
