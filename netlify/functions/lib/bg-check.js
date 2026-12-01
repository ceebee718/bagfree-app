// Starting a driver's Checkr background check, and the fee the applicant pays first.
const { env, serviceHeaders } = require('./ride-common');
const checkr = require('./checkr');
const { sendPush } = require('./push');

// What BagFree charges an approved applicant for the check, in cents (APP_BG_FEE_CENTS; 0 = free).
// Default $54.99 = Checkr's Essential Criminal package.
function feeCents() {
  const v = process.env.APP_BG_FEE_CENTS;
  if (v === undefined || v === '') return 5499;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 20000 ? n : 5499;
}

// Creates the Checkr candidate + invitation for application [app] (a driver_applications row).
// Checkr emails the applicant. Returns { status, invitation_url }. Throws Checkr errors.
async function startCheck(app) {
  const { url } = env();
  const ur = await fetch(`${url}/auth/v1/admin/users/${app.user_id}`, { headers: serviceHeaders() });
  const email = ur.ok ? (await ur.json()).email : null;
  if (!email) { const e = new Error('This applicant has no email on their account.'); e.code = 'NO_EMAIL'; throw e; }
  let candidateId = app.bg_candidate_id;
  if (!candidateId) {
    const parts = String(app.full_name).trim().split(/\s+/);
    const cand = await checkr.call('POST', '/candidates', {
      email, first_name: parts[0], last_name: parts.slice(1).join(' ') || parts[0], custom_id: app.id,
    });
    candidateId = cand.id;
  }
  const inv = await checkr.call('POST', '/invitations', { candidate_id: candidateId, package: checkr.pkg(), tags: ['bagfree-driver'] });
  await fetch(`${url}/rest/v1/driver_applications?id=eq.${app.id}`, {
    method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
    body: JSON.stringify({ bg_status: 'invited', bg_candidate_id: candidateId, bg_invitation_id: inv.id, bg_invitation_url: inv.invitation_url || null, bg_report_id: null, bg_updated_at: new Date().toISOString() }),
  });
  await sendPush(app.user_id, { title: 'Complete your background check', body: 'Open your driver application to finish the secure check with Checkr.', data: { type: 'driver_decision' } });
  return { status: 'invited', invitation_url: inv.invitation_url || null };
}

module.exports = { feeCents, startCheck };
