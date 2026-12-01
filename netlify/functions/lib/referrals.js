// BagFree+ referral rewards. Friends who ride keep a member's referral count up; the count sets a
// percentage off that member's NEXT membership bill (never a lifetime discount, never on rides).
const { env, serviceHeaders } = require('./ride-common');
const { sendPush } = require('./push');
const JSON_H = { 'Content-Type': 'application/json' };

// Newer Stripe API versions moved the billing period onto the subscription item.
function periodEnd(sub) {
  const s = sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end);
  return s ? new Date(s * 1000).toISOString() : null;
}
function monthlyCents(sub) {
  const it = sub.items && sub.items.data && sub.items.data[0];
  return it && it.price && it.price.unit_amount ? it.price.unit_amount * (it.quantity || 1) : 0;
}

async function rpc(name, body) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: serviceHeaders(JSON_H), body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error(`${name} failed ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

async function couponFor(stripe, pct) {
  const id = `bf_ref_${pct}`;
  try { return await stripe.coupons.retrieve(id); }
  catch (e) {
    if (e.code !== 'resource_missing' && e.statusCode !== 404) throw e;
    return stripe.coupons.create({ id, percent_off: pct, duration: 'once', name: `BagFree+ referral reward (${pct}% off)` });
  }
}

// Tell referrers when a friend becomes active or lapses (once per change).
async function notifyStatusChanges() {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/referrals?status=in.(active,inactive,pending)&select=id,referrer_id,status,notified_status,referred_id`, { headers: serviceHeaders() });
  if (!r.ok) return 0;
  const rows = (await r.json()).filter((x) => x.status !== x.notified_status);
  let n = 0;
  for (const x of rows) {
    const up = await fetch(`${url}/rest/v1/referrals?id=eq.${x.id}&or=(notified_status.is.null,notified_status.neq.${x.status})`, {
      method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }), body: JSON.stringify({ notified_status: x.status }) });
    const got = up.ok ? await up.json() : [];
    if (!got[0] || x.status === 'pending') continue;   // someone else notified, or nothing to say yet
    n++;
    if (x.status === 'active') {
      await sendPush(x.referrer_id, { title: 'A friend is now active', body: 'Your referral just took a ride. That counts toward your BagFree+ discount.', data: { type: 'referral' } });
    } else if (x.status === 'inactive') {
      await sendPush(x.referrer_id, { title: 'A referral went quiet', body: 'A friend has not ridden in 30 days, so they no longer count toward your BagFree+ discount.', data: { type: 'referral' } });
    }
  }
  return n;
}

// For every subscriber: remember the renewal date, and a few days before it renews, apply the
// discount they have earned (one time only, and only once per billing period).
async function applyUpcoming(stripe, leadDays) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/profiles?membership_sub_id=not.is.null&select=id,membership_sub_id,membership_period_end`, { headers: serviceHeaders() });
  if (!r.ok) throw new Error('profiles query failed ' + r.status);
  const members = await r.json();
  const out = { checked: members.length, applied: 0, skipped: 0 };
  for (const m of members) {
    try {
      const sub = await stripe.subscriptions.retrieve(m.membership_sub_id, { expand: ['items.data.price'] });
      const end = periodEnd(sub);
      if (!end) continue;
      if (end !== (m.membership_period_end ? new Date(m.membership_period_end).toISOString() : null)) {
        await fetch(`${url}/rest/v1/profiles?id=eq.${m.id}`, { method: 'PATCH', headers: serviceHeaders(JSON_H), body: JSON.stringify({ membership_period_end: end }) });
      }
      const daysLeft = (new Date(end).getTime() - Date.now()) / 86400000;
      if (!['active', 'trialing'].includes(sub.status) || sub.cancel_at_period_end || daysLeft > leadDays || daysLeft <= 0) continue;
      const exists = await fetch(`${url}/rest/v1/referral_benefits?user_id=eq.${m.id}&period_end=eq.${encodeURIComponent(end)}&select=id`, { headers: serviceHeaders() });
      if (exists.ok && (await exists.json()).length) continue;
      const rows = await rpc('referral_standing', { p_user: m.id });
      const st = Array.isArray(rows) ? rows[0] : rows;
      const pct = st ? Number(st.discount_pct) || 0 : 0;
      const price = monthlyCents(sub);
      let note = null; let couponId = null; let saved = 0; let status = 'applied';
      if (pct > 0 && price > 0) {
        const c = await couponFor(stripe, pct);
        await stripe.subscriptions.update(sub.id, { discounts: [{ coupon: c.id }] }, { idempotencyKey: `refbenefit:${m.id}:${end}` });
        couponId = c.id; saved = Math.round(price * pct / 100);
      } else {
        status = 'skipped'; note = st && !st.own_active && st.counted > 0 ? 'no_own_ride' : 'no_active_referrals';
        // Clear a leftover discount so nothing carries into this bill.
        if ((sub.discounts || []).length || sub.discount) await stripe.subscriptions.update(sub.id, { discounts: '' }, { idempotencyKey: `refclear:${m.id}:${end}` });
      }
      const ins = await fetch(`${url}/rest/v1/referral_benefits?on_conflict=user_id,period_end`, {
        method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'resolution=ignore-duplicates,return=representation' }),
        body: JSON.stringify({ user_id: m.id, period_end: end, active_count: st ? st.counted : 0, discount_pct: pct, saved_cents: saved, status, note, coupon_id: couponId }) });
      const made = ins.ok ? await ins.json() : [];
      if (made[0] && status === 'applied') {
        out.applied++;
        const body = pct >= 100 ? 'Your BagFree+ membership is free this month, thanks to your active referrals.' : `You earned ${pct}% off your next BagFree+ bill thanks to your active referrals.`;
        await sendPush(m.id, { title: 'Referral reward earned', body, data: { type: 'referral' } });
      } else if (made[0]) out.skipped++;
    } catch (e) { console.error('referral apply failed for', m.id, e.message); }
  }
  return out;
}

// Remember which card paid (only an anonymous Stripe fingerprint) so a referrer and a friend
// paying with the same card can be sent to review. Best effort; never blocks payments.
async function recordFingerprint(stripe, paymentIntentId, userId) {
  try {
    if (!paymentIntentId || !userId) return;
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const fp = pi.latest_charge && pi.latest_charge.payment_method_details && pi.latest_charge.payment_method_details.card
      && pi.latest_charge.payment_method_details.card.fingerprint;
    if (!fp) return;
    const { url } = env();
    await fetch(`${url}/rest/v1/user_card_fingerprints?on_conflict=user_id,fingerprint`, {
      method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify({ user_id: userId, fingerprint: fp }) });
  } catch (e) { console.error('recordFingerprint failed', e.message); }
}

// A chargeback: stamp the ride so it stops counting and the referral goes to review at the next recalculation.
async function markDisputed(stripe, dispute) {
  const { url } = env();
  const piId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : (dispute.payment_intent && dispute.payment_intent.id);
  if (!piId) return 0;
  const ids = [piId];
  try {
    const ss = await stripe.checkout.sessions.list({ payment_intent: piId, limit: 1 });
    if (ss.data[0]) ids.push(ss.data[0].id);
  } catch (e) { /* in-app payments have no session */ }
  const r = await fetch(`${url}/rest/v1/rides?stripe_session_id=in.(${ids.map((x) => encodeURIComponent(x)).join(',')})&disputed_at=is.null`, {
    method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }), body: JSON.stringify({ disputed_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error('could not mark dispute ' + r.status);
  return (await r.json()).length;
}

module.exports = { periodEnd, monthlyCents, notifyStatusChanges, applyUpcoming, couponFor, recordFingerprint, markDisputed };
