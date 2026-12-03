// The app's Driver mode: "am I a driver?" and the on/off duty switch.
// POST {}                    -> { is_driver, name?, on_duty? }
// POST { on_duty: true|false } -> same, after switching
// POST { profile: { vehicle, plate, phone, camera_url? } } -> saves the driver's own vehicle details
// (returned as vehicle/plate/phone too)
// Header: Authorization: Bearer <app sign-in token>

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const { url } = env();
  const where = `user_id=eq.${user.id}&active=eq.true`;

  const shape = (d) => ({ is_driver: true, name: d.name, on_duty: d.on_duty, vehicle: d.vehicle || '', plate: d.plate || '', phone: d.phone || '', camera_url: d.camera_url || '', gender: d.gender || null, women_riders_only: !!d.women_riders_only });

  if (body.profile && typeof body.profile === 'object') {
    const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
    const vehicle = clean(body.profile.vehicle, 60), plate = clean(body.profile.plate, 12).toUpperCase(), phone = clean(body.profile.phone, 20);
    if (!vehicle || !plate) return reply(400, { error: 'Enter your vehicle (make, model, colour) and license plate.' });
    // Optional live-view link of the in-car camera; shared with the rider at pickup.
    let camera = String(body.profile.camera_url == null ? '' : body.profile.camera_url).trim();
    if (camera) {
      let u = null; try { u = new URL(camera); } catch {}
      if (!u || u.protocol !== 'https:' || camera.length > 300) return reply(400, { error: 'The camera link must be a full https:// link.' });
      camera = u.toString();
    }
    const r = await fetch(`${url}/rest/v1/drivers?${where}`, {
      method: 'PATCH',
      headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ vehicle, plate, phone: phone || null, camera_url: camera || null }),
    });
    const rows = r.ok ? await r.json() : [];
    if (!rows[0]) return reply(403, { error: 'This account is not set up as a driver.' });
    return reply(200, shape(rows[0]));
  }

  if (typeof body.women_riders_only === 'boolean') {
    // Only a driver confirmed as a woman (set by BagFree when her application is approved) can choose this.
    const c = await fetch(`${url}/rest/v1/drivers?${where}&select=gender&limit=1`, { headers: serviceHeaders() });
    const d = c.ok ? (await c.json())[0] : null;
    if (!d) return reply(200, { is_driver: false });
    if (body.women_riders_only && d.gender !== 'woman') return reply(403, { error: 'This option is available to drivers confirmed as women.' });
    const r = await fetch(`${url}/rest/v1/drivers?${where}`, {
      method: 'PATCH',
      headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ women_riders_only: body.women_riders_only }),
    });
    const rows = r.ok ? await r.json() : [];
    if (!rows[0]) return reply(200, { is_driver: false });
    return reply(200, shape(rows[0]));
  }

  if (typeof body.on_duty === 'boolean') {
    if (body.on_duty) {
      const c = await fetch(`${url}/rest/v1/drivers?${where}&select=vehicle,plate&limit=1`, { headers: serviceHeaders() });
      const d = c.ok ? (await c.json())[0] : null;
      if (d && (!d.vehicle || !d.plate)) return reply(400, { error: 'Add your vehicle and license plate before going on duty.' });
    }
    const r = await fetch(`${url}/rest/v1/drivers?${where}`, {
      method: 'PATCH',
      headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ on_duty: body.on_duty }),
    });
    const rows = r.ok ? await r.json() : [];
    if (!rows[0]) return reply(200, { is_driver: false });
    // Off duty: stop appearing on riders' maps right away.
    if (!body.on_duty) await fetch(`${url}/rest/v1/driver_presence?driver_name=eq.${encodeURIComponent(rows[0].name)}`, { method: 'DELETE', headers: serviceHeaders() });
    return reply(200, shape(rows[0]));
  }

  const r = await fetch(`${url}/rest/v1/drivers?${where}&select=name,on_duty,vehicle,plate,phone,camera_url,gender,women_riders_only&limit=1`, { headers: serviceHeaders() });
  const rows = r.ok ? await r.json() : [];
  if (!rows[0]) return reply(200, { is_driver: false });
  return reply(200, shape(rows[0]));
};
