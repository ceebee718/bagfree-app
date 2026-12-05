// A partner restaurant's own tools. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'me' }                         -> { restaurant|null, categories, items }
// POST { action: 'apply', name, address, lat, lng, phone, contact_email, contact_name, cuisine?, category?, tagline? } -> { restaurant }  (starts as 'pending' until BagFree approves)
// POST { action: 'update', is_open?, prep_minutes?, tagline?, phone?, image_url? }          -> { restaurant }
// POST { action: 'category_save', id?, name, sort_order? } | { action: 'category_delete', id }
// POST { action: 'item_save', id?, category_id?, name, description?, price_cents, available?, image_url?, sort_order? } | { action: 'item_delete', id }
// The restaurant can only open for orders once approved.
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');

const CATEGORIES = ['burgers', 'pizza', 'healthy', 'caribbean', 'coffee', 'desserts', 'southern', 'seafood', 'asian', 'mexican', 'other'];
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const UUID = /^[0-9a-f-]{36}$/;

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  const write = async (method, q, b, prefer = 'return=representation') => {
    const r = await fetch(`${url}/rest/v1/${q}`, { method, headers: serviceHeaders({ ...json, Prefer: prefer }), body: b ? JSON.stringify(b) : undefined });
    if (!r.ok) throw new Error(`${method} ${q.split('?')[0]} ${r.status} ${await r.text()}`);
    return prefer === 'return=minimal' ? null : r.json();
  };

  const mine = (await get(`restaurants?owner_user_id=eq.${user.id}&select=*&limit=1`))[0] || null;
  const safe = (r) => r && ({ id: r.id, name: r.name, tagline: r.tagline, cuisine: r.cuisine, category: r.category, phone: r.phone, contact_email: r.contact_email, contact_name: r.contact_name, address: r.address,
    lat: r.lat, lng: r.lng, image_url: r.image_url, status: r.status, is_open: r.is_open, prep_minutes: r.prep_minutes, admin_note: r.admin_note });

  try {
    if (body.action === 'apply') {
      if (mine) return reply(409, { error: 'You already have a restaurant on BagFree.' });
      const name = clean(body.name, 80), address = clean(body.address, 200);
      const lat = Number(body.lat), lng = Number(body.lng);
      if (name.length < 2 || address.length < 5 || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
        return reply(400, { error: 'Enter your restaurant name and pick its address from the suggestions.' });
      const contactName = clean(body.contact_name, 80), contactEmail = clean(body.contact_email, 120).toLowerCase();
      const phone = clean(body.phone, 30);
      if (contactName.length < 2) return reply(400, { error: 'Enter the name of the authorized contact person.' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail)) return reply(400, { error: 'Enter a valid email address.' });
      if (phone.replace(/\D/g, '').length < 10) return reply(400, { error: 'Enter a valid phone number.' });
      const category = CATEGORIES.includes(body.category) ? body.category : 'other';
      const [row] = await write('POST', 'restaurants', { owner_user_id: user.id, name, address, lat, lng, phone, contact_email: contactEmail, contact_name: contactName,
        cuisine: clean(body.cuisine, 60), category, tagline: clean(body.tagline, 120) });
      const admins = await get('app_admins?select=user_id');
      await Promise.all(admins.map((a) => sendPush(a.user_id, { title: 'New restaurant application', body: name, data: { type: 'restaurant_application' } })));
      return reply(200, { restaurant: safe(row) });
    }

    if (body.action === 'me' || !body.action) {
      if (!mine) return reply(200, { restaurant: null, categories: [], items: [] });
      const [categories, items] = await Promise.all([
        get(`menu_categories?restaurant_id=eq.${mine.id}&select=id,name,sort_order&order=sort_order.asc`),
        get(`menu_items?restaurant_id=eq.${mine.id}&select=id,category_id,name,description,price_cents,image_url,available,sort_order&order=sort_order.asc,created_at.asc&limit=500`),
      ]);
      return reply(200, { restaurant: safe(mine), categories, items });
    }

    if (!mine) return reply(403, { error: 'Apply with your restaurant first.' });

    if (body.action === 'update') {
      const patch = {};
      if (typeof body.is_open === 'boolean') {
        if (body.is_open && mine.status !== 'approved') return reply(409, { error: 'You can open for orders once BagFree approves your restaurant.' });
        patch.is_open = body.is_open;
      }
      if (body.prep_minutes != null) { const n = Math.round(Number(body.prep_minutes)); if (!(n >= 5 && n <= 90)) return reply(400, { error: 'Prep time is 5 to 90 minutes.' }); patch.prep_minutes = n; }
      if (body.tagline != null) patch.tagline = clean(body.tagline, 120);
      if (body.phone != null) patch.phone = clean(body.phone, 30) || null;
      if (body.image_url != null) patch.image_url = /^https:\/\//.test(body.image_url) ? clean(body.image_url, 500) : null;
      if (!Object.keys(patch).length) return reply(400, { error: 'Nothing to change.' });
      const [row] = await write('PATCH', `restaurants?id=eq.${mine.id}`, patch);
      return reply(200, { restaurant: safe(row) });
    }

    if (body.action === 'category_save') {
      const name = clean(body.name, 60);
      if (!name) return reply(400, { error: 'Give the category a name.' });
      const f = { name, sort_order: Math.round(Number(body.sort_order) || 0) };
      if (body.id) { if (!UUID.test(body.id)) return reply(400, { error: 'Bad id' }); const [r] = await write('PATCH', `menu_categories?id=eq.${body.id}&restaurant_id=eq.${mine.id}`, f); return reply(200, { category: r || null }); }
      const [r] = await write('POST', 'menu_categories', { ...f, restaurant_id: mine.id });
      return reply(200, { category: r });
    }
    if (body.action === 'category_delete') {
      if (!UUID.test(body.id || '')) return reply(400, { error: 'Bad id' });
      await write('DELETE', `menu_categories?id=eq.${body.id}&restaurant_id=eq.${mine.id}`, null, 'return=minimal');
      return reply(200, { ok: true });
    }

    if (body.action === 'item_save') {
      const name = clean(body.name, 80);
      const price = Math.round(Number(body.price_cents));
      if (!name) return reply(400, { error: 'Give the dish a name.' });
      if (!(price >= 50 && price <= 100000)) return reply(400, { error: 'Price must be between $0.50 and $1,000.' });
      let category_id = null;
      if (body.category_id) {
        if (!UUID.test(body.category_id)) return reply(400, { error: 'Bad category' });
        if (!(await get(`menu_categories?id=eq.${body.category_id}&restaurant_id=eq.${mine.id}&select=id&limit=1`)).length) return reply(400, { error: 'Unknown category' });
        category_id = body.category_id;
      }
      const f = { name, description: clean(body.description, 300), price_cents: price, category_id,
        available: body.available !== false, sort_order: Math.round(Number(body.sort_order) || 0),
        image_url: /^https:\/\//.test(body.image_url || '') ? clean(body.image_url, 500) : null };
      if (body.id) { if (!UUID.test(body.id)) return reply(400, { error: 'Bad id' }); const [r] = await write('PATCH', `menu_items?id=eq.${body.id}&restaurant_id=eq.${mine.id}`, f); return reply(200, { item: r || null }); }
      const [r] = await write('POST', 'menu_items', { ...f, restaurant_id: mine.id });
      return reply(200, { item: r });
    }
    if (body.action === 'item_delete') {
      if (!UUID.test(body.id || '')) return reply(400, { error: 'Bad id' });
      await write('DELETE', `menu_items?id=eq.${body.id}&restaurant_id=eq.${mine.id}`, null, 'return=minimal');
      return reply(200, { ok: true });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('restaurant-manage failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
