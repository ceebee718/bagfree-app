// Checkr -> BagFree webhook. In the Checkr dashboard (Developer > Webhooks) add
//   https://bagfree.app/.netlify/functions/checkr-webhook
// and select: invitation.completed, invitation.expired, report.* events.
// Every request is checked against the X-Checkr-Signature header, and report results are always
// re-read from Checkr's API rather than trusted from the webhook body.
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');
const checkr = require('./lib/checkr');
const { sendPush } = require('./lib/push');

const ok = (b) => ({ statusCode: 200, body: JSON.stringify(b || { ok: true }) });

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  if (!dbConfigured() || !checkr.configured()) return { statusCode: 500, body: 'Not configured' };
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
  const sig = event.headers['x-checkr-signature'] || event.headers['X-Checkr-Signature'];
  if (!checkr.validSignature(raw, sig)) return { statusCode: 401, body: 'Bad signature' };

  let ev; try { ev = JSON.parse(raw); } catch { return { statusCode: 400, body: 'Bad JSON' }; }
  const type = String(ev.type || '');
  const objId = ev.data && ev.data.object && ev.data.object.id;
  if (!objId) return ok();
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };

  const find = async (filter) => {
    const r = await fetch(`${url}/rest/v1/driver_applications?${filter}&select=id,user_id,full_name,bg_status&limit=1`, { headers: serviceHeaders() });
    return (r.ok ? await r.json() : [])[0] || null;
  };
  const update = (id, patch) => fetch(`${url}/rest/v1/driver_applications?id=eq.${id}`, {
    method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }),
    body: JSON.stringify({ ...patch, bg_updated_at: new Date().toISOString() }),
  });

  try {
    if (type === 'invitation.completed' || type === 'invitation.expired') {
      const app = await find(`bg_invitation_id=eq.${encodeURIComponent(objId)}`);
      if (!app) return ok();
      if (type === 'invitation.expired') {
        if (app.bg_status === 'invited') await update(app.id, { bg_status: 'expired' });
        return ok();
      }
      const inv = await checkr.call('GET', `/invitations/${encodeURIComponent(objId)}`);
      const patch = { bg_report_id: inv.report_id || null };
      if (!['clear', 'consider', 'suspended', 'canceled'].includes(app.bg_status)) patch.bg_status = 'pending';
      await update(app.id, patch);
      return ok();
    }

    if (type.startsWith('report.')) {
      const report = await checkr.call('GET', `/reports/${encodeURIComponent(objId)}`);
      let app = await find(`bg_report_id=eq.${encodeURIComponent(objId)}`);
      if (!app && report.candidate_id) app = await find(`bg_candidate_id=eq.${encodeURIComponent(report.candidate_id)}`);
      if (!app) return ok();
      const status = checkr.statusFromReport(report);
      if (!status) return ok();
      await update(app.id, { bg_report_id: objId, bg_status: status });
      // Tell the admins when a check finishes (no result details in the push itself).
      if (['clear', 'consider'].includes(status) && app.bg_status !== status) {
        const ar = await fetch(`${url}/rest/v1/app_admins?select=user_id`, { headers: serviceHeaders() });
        const admins = ar.ok ? await ar.json() : [];
        await Promise.all(admins.map((x) => sendPush(x.user_id, {
          title: 'Background check finished', body: `${app.full_name}: ${status === 'clear' ? 'clear' : 'needs your review'}`,
          data: { type: 'driver_application' },
        })));
      }
    }
  } catch (e) {
    console.error('checkr-webhook failed', e.message, e.detail || '');
    return { statusCode: 500, body: 'Retry later' }; // Checkr retries on non-2xx
  }
  return ok();
};
