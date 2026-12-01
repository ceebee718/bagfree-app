// Admin only: review driver applications.
// POST {}                                   -> { is_admin, applications: [...] }  (pending first)
// POST { id, view: 'license'|'insurance' }   -> { url }  (link to the uploaded photo, valid 5 minutes)
// POST { id, decision: 'approve'|'reject', note? } -> { ok: true }
// Approving creates the driver record (vehicle, plate, phone) linked to the applicant's account.
// Header: Authorization: Bearer <app sign-in token>

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');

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
  const isAdmin = a.ok && (await a.json()).length > 0;
  if (!isAdmin) return reply(200, { is_admin: false, applications: [] });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  if (body.view) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id) || !['license', 'insurance'].includes(body.view)) return reply(400, { error: 'Bad request' });
    const rr = await fetch(`${url}/rest/v1/driver_applications?id=eq.${id}&select=license_path,insurance_path&limit=1`, { headers: serviceHeaders() });
    const row = (rr.ok ? await rr.json() : [])[0];
    const path = row && row[`${body.view}_path`];
    if (!path) return reply(404, { error: 'No file uploaded.' });
    const sr = await fetch(`${url}/storage/v1/object/sign/driver-docs/${path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'POST', headers: serviceHeaders(json), body: JSON.stringify({ expiresIn: 300 }),
    });
    const sj = sr.ok ? await sr.json() : null;
    if (!sj || !sj.signedURL) return reply(502, { error: 'Could not open the file.' });
    return reply(200, { url: `${url}/storage/v1${sj.signedURL}` });
  }

  if (body.decision) {
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad application id' });
    if (!['approve', 'reject'].includes(body.decision)) return reply(400, { error: 'Bad decision' });
    const note = String(body.note || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 300) || null;

    // Only a pending application can be decided (and only once).
    const claim = await fetch(`${url}/rest/v1/driver_applications?id=eq.${id}&status=eq.pending`, {
      method: 'PATCH',
      headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
      body: JSON.stringify({ status: body.decision === 'approve' ? 'approved' : 'rejected', admin_note: note, reviewed_at: new Date().toISOString() }),
    });
    const rows = claim.ok ? await claim.json() : [];
    const app = rows[0];
    if (!app) return reply(409, { error: 'That application was already decided.' });

    if (body.decision === 'approve') {
      // drivers.name is the key: add a number if the name is already taken.
      let name = app.full_name, n = 1;
      for (;;) {
        const res = await fetch(`${url}/rest/v1/drivers`, {
          method: 'POST',
          headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
          body: JSON.stringify({ name, user_id: app.user_id, vehicle: app.vehicle, plate: app.plate, phone: app.phone, active: true, on_duty: false }),
        });
        if (res.ok) break;
        const t = await res.text();
        if (res.status === 409 && /drivers_pkey/.test(t) && n < 20) { n++; name = `${app.full_name} ${n}`; continue; }
        // Roll the application back to pending so it can be retried.
        await fetch(`${url}/rest/v1/driver_applications?id=eq.${id}`, { method: 'PATCH', headers: serviceHeaders(json), body: JSON.stringify({ status: 'pending', reviewed_at: null }) });
        console.error('approve: could not create driver', t);
        return reply(502, { error: 'Could not create the driver record.' });
      }
    }
    await sendPush(app.user_id, body.decision === 'approve'
      ? { title: 'You are approved to drive', body: 'Open Driver mode to add your details and go on duty.', data: { type: 'driver_decision' } }
      : { title: 'Driver application update', body: note || 'We could not approve your application right now.', data: { type: 'driver_decision' } });
    return reply(200, { ok: true });
  }

  const r = await fetch(`${url}/rest/v1/driver_applications?select=id,full_name,phone,city,vehicle,plate,has_license,has_insurance,license_path,insurance_path,status,admin_note,created_at&order=status.asc,created_at.desc&limit=50`, { headers: serviceHeaders() });
  const list = r.ok ? await r.json() : [];
  list.sort((x, y) => (x.status === 'pending' ? 0 : 1) - (y.status === 'pending' ? 0 : 1));
  return reply(200, {
    is_admin: true,
    applications: list.map(({ license_path, insurance_path, ...x }) => ({ ...x, has_license_file: !!license_path, has_insurance_file: !!insurance_path })),
  });
};
