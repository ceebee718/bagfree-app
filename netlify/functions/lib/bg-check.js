// Starting a driver's Checkr background check, and the fee the applicant pays first.
const { env, serviceHeaders } = require('./ride-common');
const checkr = require('./checkr');
const { sendPush } = require('./push');

// What BagFree charges an approved applicant for the check, in cents (APP_BG_FEE_CENTS; 0 = free).
// Default $89.99 = Checkr's Complete Criminal package.
function feeCents() {
  const v = process.env.APP_BG_FEE_CENTS;
  if (v === undefined || v === '') return 8999;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 20000 ? n : 8999;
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

// Completed rides after which the fee is refunded to the driver's card (APP_BG_REFUND_RIDES, default 10).
function refundRides() {
  const n = Math.round(Number(process.env.APP_BG_REFUND_RIDES));
  return Number.isFinite(n) && n >= 1 && n <= 500 ? n : 10;
}

// Called after a ride completes. Once the driver has finished [refundRides()] paid rides for other
// people, the background check fee goes back to the card it was paid with (once only).
async function maybeRefundFee(ride) {
  try {
    if (!ride || !ride.driver_name) return;
    const { url, stripe: stripeKey } = env();
    if (!stripeKey) return;
    const dr = await fetch(`${url}/rest/v1/drivers?name=eq.${encodeURIComponent(ride.driver_name)}&user_id=not.is.null&select=user_id&limit=1`, { headers: serviceHeaders() });
    const driverUid = dr.ok ? ((await dr.json())[0] || {}).user_id : null;
    if (!driverUid) return;
    const ar = await fetch(`${url}/rest/v1/driver_applications?user_id=eq.${driverUid}&status=eq.approved&bg_fee_payment_intent=not.is.null&bg_fee_refunded_at=is.null&select=id,bg_fee_cents,bg_fee_payment_intent&limit=1`, { headers: serviceHeaders() });
    const app = ar.ok ? (await ar.json())[0] : null;
    if (!app) return;
    // Only rides for other people count (a driver cannot ride with themselves to earn it back).
    const cr = await fetch(`${url}/rest/v1/rides?driver_name=eq.${encodeURIComponent(ride.driver_name)}&status=eq.completed&user_id=neq.${driverUid}&select=id&limit=${refundRides()}`, { headers: serviceHeaders() });
    const done = cr.ok ? (await cr.json()).length : 0;
    if (done < refundRides()) return;
    // Claim first so two rides finishing together refund only once.
    const claim = await fetch(`${url}/rest/v1/driver_applications?id=eq.${app.id}&bg_fee_refunded_at=is.null`, {
      method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ bg_fee_refunded_at: new Date().toISOString() }),
    });
    if (!claim.ok || !(await claim.json())[0]) return;
    try {
      const Stripe = require('stripe');
      const stripe = new Stripe(stripeKey, { apiVersion: '2024-06-20' });
      await stripe.refunds.create(
        { payment_intent: app.bg_fee_payment_intent, amount: app.bg_fee_cents, metadata: { type: 'driver_bg_fee_refund', application_id: app.id } },
        { idempotencyKey: `bgfee-refund-${app.id}` });
    } catch (e) {
      // Let the next completed ride try again.
      await fetch(`${url}/rest/v1/driver_applications?id=eq.${app.id}`, {
        method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
        body: JSON.stringify({ bg_fee_refunded_at: null }),
      });
      console.error('bg fee refund failed', e.message);
      return;
    }
    await sendPush(driverUid, { title: 'Your background check fee is refunded', body: `Thanks for completing ${refundRides()} rides. $${(app.bg_fee_cents / 100).toFixed(2)} is going back to your card.`, data: { type: 'driver_decision' } });
  } catch (e) { console.error('maybeRefundFee failed', e); }
}

module.exports = { feeCents, refundRides, startCheck, maybeRefundFee };
