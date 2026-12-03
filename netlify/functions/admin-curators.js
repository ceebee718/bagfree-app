// Admin only: manage curators and assign travelers to them.
// POST { action: 'list' }                                  -> { is_admin, curators: [{id,name,city,bio,photo_url,active,sort_order,has_login,travelers}] }
// POST { action: 'save', id?, name, city, bio?, photo_url?, active?, login_email? }  -> { ok, id }   (login_email lets the curator answer in the app)
// POST { action: 'assign', email, curator_id }             -> { ok }   (traveler must have a BagFree account)
// POST { action: 'unassign', email }                       -> { ok }
// POST { action: 'travelers', curator_id }                 -> { travelers: [{user_id, name, email}] }
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
const uuid = (s) => /^[0-9a-f-]{36}$/.test(String(s || ''));

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  if (!(await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length) return reply(200, { is_admin: false, curators: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const findUser = async (email) => {
    const f = await fetch(`${url}/rest/v1/rpc/admin_find_user`, { method: 'POST', headers: serviceHeaders(json), body: JSON.stringify({ p_email: clean(email, 160) }) });
    return f.ok ? await f.json() : null;
  };

  try {
    if (body.action === 'save') {
      const name = clean(body.name, 80), city = clean(body.city, 80);
      if (!name || !city) return reply(400, { error: 'Name and city are required.' });
      const row = { name, city, bio: clean(body.bio, 600) || null, photo_url: clean(body.photo_url, 500) || null, active: body.active !== false };
      if (row.photo_url && !/^https:\/\//.test(row.photo_url)) return reply(400, { error: 'Photo link must start with https://' });
      if (body.login_email !== undefined) {
        if (clean(body.login_email, 160) === '') row.user_id = null;
        else {
          const uid = await findUser(body.login_email);
          if (!uid) return reply(404, { error: 'No BagFree account with that login email. They need to sign up in the app first.' });
          row.user_id = uid;
        }
      }
      const r = uuid(body.id)
        ? await fetch(`${url}/rest/v1/curators?id=eq.${body.id}`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(row) })
        : await fetch(`${url}/rest/v1/curators`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }), body: JSON.stringify(row) });
      const saved = r.ok ? (await r.json())[0] : null;
      if (!saved) { console.error('curator save failed', r.status, await r.text()); return reply(502, { error: 'Could not save the curator.' }); }
      return reply(200, { ok: true, id: saved.id });
    }

    if (body.action === 'assign') {
      if (!uuid(body.curator_id)) return reply(400, { error: 'Pick a curator.' });
      const uid = await findUser(body.email);
      if (!uid) return reply(404, { error: 'No BagFree account with that email.' });
      const c = (await get(`curators?id=eq.${body.curator_id}&select=id,name&limit=1`))[0];
      if (!c) return reply(404, { error: 'Curator not found.' });
      const r = await fetch(`${url}/rest/v1/curator_assignments?on_conflict=user_id`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ user_id: uid, curator_id: c.id, assigned_by: user.id, assigned_at: new Date().toISOString() }) });
      if (!r.ok) return reply(502, { error: 'Could not assign.' });
      // An existing chat moves to the new curator.
      await fetch(`${url}/rest/v1/support_tickets?user_id=eq.${uid}&category=eq.curator`, { method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ curator_id: c.id, subject: `Chat with ${c.name}` }) });
      try { await require('./lib/push').sendPush(uid, { title: 'Meet your Valet by Nuor curator', body: `${c.name.split(' ')[0]} is now your curator. Tap to say hello.`, data: { type: 'curator_chat' } }); } catch (e) { console.error('assign push failed', e.message); }
      return reply(200, { ok: true });
    }

    if (body.action === 'unassign') {
      const uid = await findUser(body.email);
      if (!uid) return reply(404, { error: 'No BagFree account with that email.' });
      await fetch(`${url}/rest/v1/curator_assignments?user_id=eq.${uid}`, { method: 'DELETE', headers: serviceHeaders() });
      return reply(200, { ok: true });
    }

    if (body.action === 'travelers') {
      if (!uuid(body.curator_id)) return reply(400, { error: 'Bad curator.' });
      const a = await get(`curator_assignments?curator_id=eq.${body.curator_id}&select=user_id,assigned_at&order=assigned_at.desc&limit=200`);
      if (!a.length) return reply(200, { travelers: [] });
      const ids = a.map((x) => x.user_id).join(',');
      const [profs, tix] = await Promise.all([get(`profiles?id=in.(${ids})&select=id,name`), get(`support_tickets?user_id=in.(${ids})&category=eq.curator&select=user_id,user_email`)]);
      return reply(200, { travelers: a.map((x) => ({ user_id: x.user_id, name: (profs.find((p) => p.id === x.user_id) || {}).name || null, email: (tix.find((t) => t.user_id === x.user_id) || {}).user_email || null })) });
    }

    const [cs, asg] = await Promise.all([
      get('curators?select=id,name,city,bio,photo_url,active,sort_order,user_id&order=sort_order.asc,created_at.asc&limit=200'),
      get('curator_assignments?select=curator_id&limit=5000'),
    ]);
    const n = {};
    for (const a of asg) n[a.curator_id] = (n[a.curator_id] || 0) + 1;
    return reply(200, { is_admin: true, curators: cs.map((c) => ({ id: c.id, name: c.name, city: c.city, bio: c.bio, photo_url: c.photo_url, active: c.active, sort_order: c.sort_order, has_login: !!c.user_id, travelers: n[c.id] || 0 })) });
  } catch (e) {
    console.error('admin-curators failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
