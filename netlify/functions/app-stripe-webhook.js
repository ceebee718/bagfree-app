// Stripe -> BagFree app webhook (separate from the website's stripe-webhook.js).
// Creates the ride as soon as Stripe confirms payment, even if the rider has
// closed the app. Optional: the app also creates the ride when it checks status.
//
// Stripe Dashboard (test mode) -> Developers -> Webhooks -> Add endpoint:
//   URL:    https://bagfree.app/.netlify/functions/app-stripe-webhook
//   Events: checkout.session.completed, checkout.session.async_payment_succeeded,
//           payment_intent.succeeded   (the last one is for in-app payments),
//           customer.subscription.updated, customer.subscription.deleted   (paid memberships),
//           charge.dispute.created   (chargebacks; takes the ride out of referral counts)
// Then put its signing secret (whsec_...) in Netlify as APP_STRIPE_WEBHOOK_SECRET.

const Stripe = require('stripe');
const { env, dbConfigured, ensureRideFromSession, ensureRideFromPaymentIntent } = require('./lib/ride-common');
const { setMembership } = require('./lib/membership-stripe');
const { env: envCfg, serviceHeaders } = require('./lib/ride-common');
const bgCheck = require('./lib/bg-check');
const checkrLib = require('./lib/checkr');
const referrals = require('./lib/referrals');

// Turns a restaurant's Featured placement on/off to match its Stripe subscription.
async function setFeatured(restaurantId, city, sub) {
  const { url } = envCfg();
  const json = { 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  const live = ['active', 'trialing'].includes(sub.status);
  const end = referrals.periodEnd(sub);
  const until = live && end ? end : null;           // off as soon as payment stops or it is cancelled
  const a = await fetch(`${url}/rest/v1/restaurants?id=eq.${encodeURIComponent(restaurantId)}`, { method: 'PATCH', headers: serviceHeaders(json),
    body: JSON.stringify({ featured_until: until, ...(until ? { featured_city: city || null } : {}) }) });
  if (!a.ok) throw new Error('restaurant update failed ' + a.status);
  const b = await fetch(`${url}/rest/v1/restaurant_featured?on_conflict=restaurant_id`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({ restaurant_id: restaurantId, stripe_sub_id: sub.id, city: city || null, status: sub.status, current_period_end: end, updated_at: new Date().toISOString() }) });
  if (!b.ok) throw new Error('featured record failed ' + b.status);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const { stripe: stripeSecret } = env();
  const webhookSecret = process.env.APP_STRIPE_WEBHOOK_SECRET;
  if (!stripeSecret || !webhookSecret || !dbConfigured()) return { statusCode: 500, body: 'Server not configured' };

  const sig = event.headers['stripe-signature'] || event.headers['Stripe-Signature'];
  if (!sig) return { statusCode: 400, body: 'Missing signature' };

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(raw, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(stripeEvent.type)) {
    const session = stripeEvent.data.object;
    if (session.metadata && session.metadata.type === 'membership' && session.subscription && session.payment_status === 'paid') {
      try {
        // Grants the tier the person paid for (the server is the only thing that can).
        await setMembership(`id=eq.${encodeURIComponent(session.metadata.user_id)}`,
          { membership_status: session.metadata.tier, membership_sub_id: session.subscription });
      } catch (e) {
        console.error('app-stripe-webhook could not grant membership', e);
        return { statusCode: 500, body: 'Could not grant membership' };
      }
    }
    if (session.metadata && session.metadata.type === 'restaurant_featured' && session.subscription && session.payment_status === 'paid') {
      try {
        const sub = await stripe.subscriptions.retrieve(session.subscription);
        await setFeatured(session.metadata.restaurant_id, session.metadata.city, sub);
      } catch (e) {
        console.error('app-stripe-webhook could not feature restaurant', e);
        return { statusCode: 500, body: 'Could not feature restaurant' };   // Stripe will retry
      }
    }
    if (session.metadata && session.metadata.type === 'driver_bg_fee' && session.payment_status === 'paid') {
      try {
        // Fee paid: mark it (once), then start the Checkr check right away.
        const { url } = envCfg();
        const up = await fetch(`${url}/rest/v1/driver_applications?id=eq.${encodeURIComponent(session.metadata.application_id)}&bg_status=eq.fee_due`, {
          method: 'PATCH',
          headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
          body: JSON.stringify({ bg_status: 'fee_paid', bg_fee_payment_intent: typeof session.payment_intent === 'string' ? session.payment_intent : null, bg_fee_paid_at: new Date().toISOString(), bg_updated_at: new Date().toISOString() }),
        });
        const app = up.ok ? (await up.json())[0] : null;
        if (!up.ok) throw new Error('could not record fee ' + up.status);
        if (app && checkrLib.configured()) {
          try { await bgCheck.startCheck(app); }
          catch (e) { console.error('bg fee paid but Checkr start failed (admin can retry)', e.message); }
        }
      } catch (e) {
        console.error('app-stripe-webhook could not record background fee', e);
        return { statusCode: 500, body: 'Could not record fee' };
      }
    }
    if (session.metadata && session.metadata.type === 'ride') {
      if (typeof session.payment_intent === 'string') await referrals.recordFingerprint(stripe, session.payment_intent, session.metadata.user_id);
      try {
        await ensureRideFromSession(session);
      } catch (e) {
        console.error('app-stripe-webhook could not create ride', e);
        return { statusCode: 500, body: 'Could not create ride' };   // Stripe will retry
      }
    }
  }

  // Featured restaurant renewal / end.
  if ((stripeEvent.type === 'customer.subscription.deleted' || stripeEvent.type === 'customer.subscription.updated')
      && stripeEvent.data.object.metadata && stripeEvent.data.object.metadata.type === 'restaurant_featured') {
    const sub = stripeEvent.data.object;
    try { await setFeatured(sub.metadata.restaurant_id, sub.metadata.city, sub); }
    catch (e) { console.error('app-stripe-webhook could not update featured restaurant', e); return { statusCode: 500, body: 'Could not update featured restaurant' }; }
  }

  // Subscription ended or stopped being paid: back to no membership (only if it is the one on file).
  if (stripeEvent.type === 'customer.subscription.deleted' || stripeEvent.type === 'customer.subscription.updated') {
    const sub = stripeEvent.data.object;
    if (stripeEvent.type === 'customer.subscription.updated' && sub.metadata && sub.metadata.type === 'membership' && sub.status === 'active') {
      try { const pe = require('./lib/referrals').periodEnd(sub); if (pe) await setMembership(`membership_sub_id=eq.${encodeURIComponent(sub.id)}`, { membership_period_end: pe }); }
      catch (e) { console.error('app-stripe-webhook could not save renewal date', e.message); }
    }
    if (sub.metadata && sub.metadata.type === 'membership' &&
        (stripeEvent.type === 'customer.subscription.deleted' || ['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status))) {
      try {
        await setMembership(`membership_sub_id=eq.${encodeURIComponent(sub.id)}`, { membership_status: 'none', membership_sub_id: null });
      } catch (e) {
        console.error('app-stripe-webhook could not end membership', e);
        return { statusCode: 500, body: 'Could not end membership' };
      }
    }
  }

  // In-app payments: a PaymentIntent that succeeded and carries our ride metadata.
  // (Hosted-page payments also fire this event, but their intent has no user_id,
  // so ensureRideFromPaymentIntent skips them.)
  if (stripeEvent.type === 'payment_intent.succeeded') {
    const pi = stripeEvent.data.object;
    if (pi.metadata && pi.metadata.type === 'app_order' && pi.metadata.order_id) {
      try { await require('./lib/app-orders').markPaid(stripe, pi); }
      catch (e) { console.error('app-stripe-webhook could not mark order paid', e); return { statusCode: 500, body: 'Could not record payment' }; }
    }
    if (pi.metadata && pi.metadata.type === 'food_order' && pi.metadata.order_id) {
      try {
        const { url } = envCfg();
        const food = require('./lib/food');
        const st = await food.settings();
        const up = await fetch(`${url}/rest/v1/food_orders?id=eq.${encodeURIComponent(pi.metadata.order_id)}&status=eq.awaiting_payment`, {
          method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
          body: JSON.stringify({ status: 'placed', placed_at: new Date().toISOString(), accept_by: new Date(Date.now() + st.accept_window_seconds * 1000).toISOString(), updated_at: new Date().toISOString() }) });
        const order = up.ok ? (await up.json())[0] : null;
        if (order) {
          const { sendPush } = require('./lib/push');
          const owner = await food.ownerOf(order.restaurant_id);
          if (owner) await sendPush(owner.owner_user_id, { title: 'New order!', body: `${order.order_number} · $${(order.subtotal_cents / 100).toFixed(2)} in food. Accept it within ${Math.round(st.accept_window_seconds / 60)} minutes.`, data: { type: 'restaurant_order' } });
          if (owner) await require('./lib/restaurant-email').emailNewOrder({ order, ownerUserId: owner.owner_user_id, restaurantName: owner.name, acceptMinutes: Math.round(st.accept_window_seconds / 60) });
          await sendPush(order.user_id, { title: 'Order sent', body: `Waiting for ${owner ? owner.name : 'the restaurant'} to accept.`, data: { type: 'food_order', order_number: order.order_number } });
        }
      } catch (e) { console.error('app-stripe-webhook could not place food order', e); return { statusCode: 500, body: 'Could not place order' }; }
    }
    if (pi.metadata && pi.metadata.type === 'food_tip' && pi.metadata.driver_user_id) {
      try {
        const { url } = envCfg();
        await fetch(`${url}/rest/v1/driver_extra_payouts`, {
          method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
          body: JSON.stringify({ driver_user_id: pi.metadata.driver_user_id, kind: 'tip', food_order_id: pi.metadata.food_order_id, amount_cents: pi.amount_received || pi.amount, source_payment_intent: pi.id }) });
        await require('./lib/payouts').settle(pi.metadata.driver_user_id);
        require('./lib/push').sendPush(pi.metadata.driver_user_id, { title: 'You got a tip', body: `A customer tipped you $${((pi.amount_received || pi.amount) / 100).toFixed(2)}.`, data: { type: 'driver_payout' } }).catch(() => {});
      } catch (e) { console.error('app-stripe-webhook could not record food tip', e); return { statusCode: 500, body: 'Could not record tip' }; }
    }
    if (pi.metadata && pi.metadata.type === 'ride_tip' && pi.metadata.driver_user_id) {
      try {
        const { url } = envCfg();
        await fetch(`${url}/rest/v1/driver_extra_payouts?on_conflict=ride_id`, {
          method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
          body: JSON.stringify({ driver_user_id: pi.metadata.driver_user_id, kind: 'tip', ride_id: pi.metadata.ride_id, amount_cents: pi.amount_received || pi.amount, source_payment_intent: pi.id }) });
        await require('./lib/payouts').settle(pi.metadata.driver_user_id);
        require('./lib/push').sendPush(pi.metadata.driver_user_id, { title: 'You got a tip', body: `A rider tipped you $${((pi.amount_received || pi.amount) / 100).toFixed(2)}.`, data: { type: 'driver_payout' } }).catch(() => {});
      } catch (e) { console.error('app-stripe-webhook could not record tip', e); return { statusCode: 500, body: 'Could not record tip' }; }
    }
    if (pi.metadata && pi.metadata.type === 'ride') {
      await referrals.recordFingerprint(stripe, pi.id, pi.metadata.user_id);
      try {
        await ensureRideFromPaymentIntent(pi);
      } catch (e) {
        console.error('app-stripe-webhook could not create ride from payment intent', e);
        return { statusCode: 500, body: 'Could not create ride' };
      }
    }
  }
  if (stripeEvent.type === 'charge.dispute.created') {
    try { await referrals.markDisputed(stripe, stripeEvent.data.object); }
    catch (e) { console.error('app-stripe-webhook could not record dispute', e); return { statusCode: 500, body: 'Could not record dispute' }; }
  }
  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
