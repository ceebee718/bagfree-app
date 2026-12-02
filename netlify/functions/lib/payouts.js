// Driver payouts with Stripe Connect (Express accounts).
// Riders pay BagFree. When a ride completes, the driver's share (fare minus BagFree's commission)
// is recorded in driver_earnings and transferred to their connected Stripe account, which pays
// out to their bank. Until the driver has finished Stripe's onboarding, earnings wait as 'pending'
// and are paid automatically the next time payouts are checked.
const { env, serviceHeaders } = require('./ride-common');
const { sendPush } = require('./push');

const JSON_H = { 'Content-Type': 'application/json' };

// BagFree's commission, in percent of the fare (APP_DRIVER_COMMISSION_PCT, default 12.5).
function commissionPct() {
  const n = Number(process.env.APP_DRIVER_COMMISSION_PCT);
  return Number.isFinite(n) && n >= 0 && n <= 60 ? n : 12.5;
}

function stripeClient() {
  const { stripe: key } = env();
  if (!key) return null;
  const Stripe = require('stripe');
  return new Stripe(key, { apiVersion: '2024-06-20' });
}

async function driverUserId(driverName) {
  if (!driverName) return null;
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/drivers?name=eq.${encodeURIComponent(driverName)}&user_id=not.is.null&select=user_id&limit=1`, { headers: serviceHeaders() });
  return r.ok ? ((await r.json())[0] || {}).user_id || null : null;
}

async function accountRow(userId) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/driver_payout_accounts?user_id=eq.${userId}&select=*&limit=1`, { headers: serviceHeaders() });
  return r.ok ? (await r.json())[0] || null : null;
}

// Re-read the connected account from Stripe and save whether it can receive money yet.
async function refreshAccount(stripe, row) {
  const acct = await stripe.accounts.retrieve(row.stripe_account_id);
  const next = { payouts_enabled: !!acct.payouts_enabled, details_submitted: !!acct.details_submitted };
  if (next.payouts_enabled !== row.payouts_enabled || next.details_submitted !== row.details_submitted) {
    const { url } = env();
    await fetch(`${url}/rest/v1/driver_payout_accounts?user_id=eq.${row.user_id}`, {
      method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }),
      body: JSON.stringify({ ...next, updated_at: new Date().toISOString() }),
    });
  }
  return { ...row, ...next };
}

// The charge that paid for a ride (ride.stripe_session_id is a Checkout session cs_ or PaymentIntent pi_).
async function chargeIdFor(stripe, ref) {
  let piId = ref;
  if (String(ref).startsWith('cs_')) piId = (await stripe.checkout.sessions.retrieve(ref)).payment_intent;
  const pi = await stripe.paymentIntents.retrieve(piId);
  return typeof pi.latest_charge === 'string' ? pi.latest_charge : (pi.latest_charge && pi.latest_charge.id) || null;
}

// Pays out everything waiting for this driver, if their account is ready. Never throws.
async function settle(driverUid) {
  try {
    const stripe = stripeClient();
    if (!stripe || !driverUid) return { paid: 0 };
    let acct = await accountRow(driverUid);
    if (!acct) return { paid: 0 };
    if (!acct.payouts_enabled) acct = await refreshAccount(stripe, acct);
    if (!acct.payouts_enabled) return { paid: 0 };
    const { url } = env();
    const er = await fetch(`${url}/rest/v1/driver_earnings?driver_user_id=eq.${driverUid}&status=in.(pending,failed)&select=id,ride_id,net_cents&order=created_at.asc&limit=50`, { headers: serviceHeaders() });
    const rows = er.ok ? await er.json() : [];
    let paid = 0, total = 0;
    for (const e of rows) {
      const patch = (b) => fetch(`${url}/rest/v1/driver_earnings?id=eq.${e.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify(b) });
      try {
        if (e.net_cents <= 0) { await patch({ status: 'paid', paid_at: new Date().toISOString() }); continue; }
        const rr = await fetch(`${url}/rest/v1/rides?id=eq.${e.ride_id}&select=ride_number,stripe_session_id&limit=1`, { headers: serviceHeaders() });
        const ride = rr.ok ? (await rr.json())[0] : null;
        const charge = ride && ride.stripe_session_id ? await chargeIdFor(stripe, ride.stripe_session_id) : null;
        const t = await stripe.transfers.create({
          amount: e.net_cents, currency: 'usd', destination: acct.stripe_account_id,
          ...(charge ? { source_transaction: charge } : {}),
          transfer_group: ride ? ride.ride_number : undefined,
          metadata: { type: 'driver_earning', earning_id: e.id, ride_id: e.ride_id },
        }, { idempotencyKey: `earning-${e.id}` });
        await patch({ status: 'paid', transfer_id: t.id, error: null, paid_at: new Date().toISOString() });
        paid++; total += e.net_cents;
      } catch (err) {
        console.error('payout transfer failed', e.id, err.message);
        await patch({ status: 'failed', error: String(err.message).slice(0, 200) });
      }
    }
    // Food delivery pay waiting for this driver.
    const fr = await fetch(`${url}/rest/v1/driver_food_earnings?driver_user_id=eq.${driverUid}&status=in.(pending,failed)&select=id,amount_cents,source_payment_intent&order=created_at.asc&limit=50`, { headers: serviceHeaders() });
    for (const x of (fr.ok ? await fr.json() : [])) {
      const patchF = (b) => fetch(`${url}/rest/v1/driver_food_earnings?id=eq.${x.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify(b) });
      try {
        const charge = x.source_payment_intent ? await chargeIdFor(stripe, x.source_payment_intent) : null;
        const t = await stripe.transfers.create({
          amount: x.amount_cents, currency: 'usd', destination: acct.stripe_account_id,
          ...(charge ? { source_transaction: charge } : {}), metadata: { type: 'driver_food_delivery', earning_id: x.id },
        }, { idempotencyKey: `foodearn-${x.id}` });
        await patchF({ status: 'paid', transfer_id: t.id, error: null, paid_at: new Date().toISOString() });
        paid++; total += x.amount_cents;
      } catch (err) {
        console.error('food earning transfer failed', x.id, err.message);
        await patchF({ status: 'failed', error: String(err.message).slice(0, 200) });
      }
    }
    // Tips and monthly bonuses waiting for this driver.
    const xr = await fetch(`${url}/rest/v1/driver_extra_payouts?driver_user_id=eq.${driverUid}&status=in.(pending,failed)&select=id,kind,amount_cents,source_payment_intent&order=created_at.asc&limit=50`, { headers: serviceHeaders() });
    for (const x of (xr.ok ? await xr.json() : [])) {
      const patch = (b) => fetch(`${url}/rest/v1/driver_extra_payouts?id=eq.${x.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify(b) });
      try {
        let charge = null;
        if (x.source_payment_intent) charge = await chargeIdFor(stripe, x.source_payment_intent);
        const t = await stripe.transfers.create({
          amount: x.amount_cents, currency: 'usd', destination: acct.stripe_account_id,
          ...(charge ? { source_transaction: charge } : {}),
          metadata: { type: 'driver_' + x.kind, extra_id: x.id },
        }, { idempotencyKey: `extra-${x.id}` });
        await patch({ status: 'paid', transfer_id: t.id, error: null, paid_at: new Date().toISOString() });
        paid++; total += x.amount_cents;
      } catch (err) {
        console.error('extra payout failed', x.id, err.message);
        await patch({ status: 'failed', error: String(err.message).slice(0, 200) });
      }
    }
    if (paid > 0) {
      await sendPush(driverUid, { title: 'You got paid', body: `$${(total / 100).toFixed(2)} is on its way to your bank account.`, data: { type: 'driver_payout' } });
    }
    return { paid };
  } catch (e) { console.error('settle failed', e); return { paid: 0 }; }
}

// Called when a ride completes: record the driver's share (once per ride) and try to pay it.
async function onRideCompleted(ride) {
  try {
    const uid = await driverUserId(ride.driver_name);
    if (!uid || !(ride.fare_cents > 0)) return;
    const gross = ride.fare_cents;
    const commission = Math.round(gross * commissionPct() / 100);
    const { url } = env();
    await fetch(`${url}/rest/v1/driver_earnings?on_conflict=ride_id`, {
      method: 'POST',
      headers: serviceHeaders({ ...JSON_H, Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify({ ride_id: ride.id, driver_user_id: uid, gross_cents: gross, commission_cents: commission, net_cents: gross - commission }),
    });
    await settle(uid);
  } catch (e) { console.error('onRideCompleted failed', e); }
}

module.exports = { commissionPct, stripeClient, accountRow, refreshAccount, chargeIdFor, settle, onRideCompleted };
