// A rider applies to become a driver, or checks where their application stands.
// POST {}                      -> { status: 'none'|'pending'|'approved'|'rejected', note? }
// POST { apply: {full_name, phone, city, vehicle, plate, license_path, insurance_path} }
//   (the two paths are photos the app already uploaded to the private driver-docs bucket)
//                              -> same shape, status 'pending'
// Header: Authorization: Bearer <app sign-in token>

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');

// Does this file exist in the applicant's own folder of the private bucket?
async function docExists(url, uid, path) {
  if (typeof path !== 'string' || !path.startsWith(`${uid}/`) || path.includes('..')) return false;
  const name = path.slice(uid.length + 1);
  if (!/^[A-Za-z0-9._-]{3,100}$/.test(name)) return false;
  const res = await fetch(`${url}/storage/v1/object/list/driver-docs`, {
    method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefix: uid, search: name, limit: 5 }),
  });
  const rows = res.ok ? await res.json() : [];
  return rows.some((o) => o.name === name);
}

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  const load = async () => {
    const r = await fetch(`${url}/rest/v1/driver_applications?user_id=eq.${user.id}&select=*&limit=1`, { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    return rows[0] || null;
  };
  const shape = (a) => a
    ? { status: a.status, note: a.admin_note || null, bg_status: a.bg_status || 'not_started', bg_fee_cents: a.bg_status === 'fee_due' ? (a.bg_fee_cents || null) : null, bg_refund_rides: require('./lib/bg-check').refundRides(), bg_url: ['invited'].includes(a.bg_status) ? (a.bg_invitation_url || null) : null, full_name: a.full_name, phone: a.phone, city: a.city || '', vehicle: a.vehicle, plate: a.plate }
    : { status: 'none' };

  if (body.apply && typeof body.apply === 'object') {
    const a = body.apply;
    const row = {
      full_name: clean(a.full_name, 80), phone: clean(a.phone, 20), city: clean(a.city, 60),
      vehicle: clean(a.vehicle, 60), plate: clean(a.plate, 12).toUpperCase(),
      gender: ['woman', 'man', 'other'].includes(a.gender) ? a.gender : null,
      license_path: clean(a.license_path, 160), insurance_path: clean(a.insurance_path, 160),
    };
    if (!row.full_name || !row.phone || !row.vehicle || !row.plate) {
      return reply(400, { error: 'Please fill in your name, phone, vehicle and license plate.' });
    }
    if (!row.license_path || !row.insurance_path) {
      return reply(400, { error: 'Please upload a photo of your driver license and your vehicle insurance.' });
    }
    if (!(await docExists(url, user.id, row.license_path)) || !(await docExists(url, user.id, row.insurance_path))) {
      return reply(400, { error: 'We could not find your uploaded photos. Please upload them again.' });
    }
    row.has_license = true; row.has_insurance = true;
    const existing = await load();
    if (existing && existing.status === 'pending') return reply(200, shape(existing));
    if (existing && existing.status === 'approved') return reply(200, shape(existing));
    const res = await fetch(`${url}/rest/v1/driver_applications?on_conflict=user_id`, {
      method: 'POST',
      headers: serviceHeaders({ ...json, Prefer: 'resolution=merge-duplicates,return=representation' }),
      body: JSON.stringify({ user_id: user.id, ...row, status: 'pending', admin_note: null, reviewed_at: null, created_at: new Date().toISOString() }),
    });
    if (!res.ok) { console.error('driver-apply save failed', await res.text()); return reply(502, { error: 'Could not send your application.' }); }
    const saved = (await res.json())[0];
    // Tell the admins there is something to review.
    try {
      const ar = await fetch(`${url}/rest/v1/app_admins?select=user_id`, { headers: serviceHeaders() });
      const admins = ar.ok ? await ar.json() : [];
      await Promise.all(admins.map((x) => sendPush(x.user_id, {
        title: 'New driver application', body: `${row.full_name} · ${row.vehicle}`, data: { type: 'driver_application' },
      })));
    } catch {}
    return reply(200, shape(saved));
  }

  return reply(200, shape(await load()));
};
