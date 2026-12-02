// Money for a delivered food order: the restaurant's share (food minus BagFree's commission) and the
// driver's delivery pay, both sent from the customer's payment through Stripe Connect.
const { env, serviceHeaders } = require('./ride-common');
const { sendPush } = require('./push');
const payouts = require('./payouts');

const JSON_H = { 'Content-Type': 'application/json' };

async function restaurantAccount(restaurantId) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/restaurant_payout_accounts?restaurant_id=eq.${restaurantId}&select=*&limit=1`, { headers: serviceHeaders() });
  return r.ok ? (await r.json())[0] || null : null;
}

async function refreshRestaurantAccount(stripe, row) {
  const acct = await stripe.accounts.retrieve(row.stripe_account_id);
  const next = { payouts_enabled: !!acct.payouts_enabled, details_submitted: !!acct.details_submitted };
  if (next.payouts_enabled !== row.payouts_enabled || next.details_submitted !== row.details_submitted) {
    const { url } = env();
    await fetch(`${url}/rest/v1/restaurant_payout_accounts?restaurant_id=eq.${row.restaurant_id}`, { method: 'PATCH',
      headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify({ ...next, updated_at: new Date().toISOString() }) });
  }
  return { ...row, ...next };
}

// Pays everything waiting for this restaurant, if its Stripe account is ready. Never throws.
async function settleRestaurant(restaurantId) {
  try {
    const stripe = payouts.stripeClient();
    if (!stripe) return { paid: 0 };
    let acct = await restaurantAccount(restaurantId);
    if (!acct) return { paid: 0 };
    if (!acct.payouts_enabled) acct = await refreshRestaurantAccount(stripe, acct);
    if (!acct.payouts_enabled) return { paid: 0 };
    const { url } = env();
    const r = await fetch(`${url}/rest/v1/food_payouts?restaurant_id=eq.${restaurantId}&status=in.(pending,failed)&select=id,amount_cents,source_payment_intent&order=created_at.asc&limit=50`, { headers: serviceHeaders() });
    let paid = 0, total = 0;
    for (const x of (r.ok ? await r.json() : [])) {
      const patch = (b) => fetch(`${url}/rest/v1/food_payouts?id=eq.${x.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify(b) });
      try {
        const charge = x.source_payment_intent ? await payouts.chargeIdFor(stripe, x.source_payment_intent) : null;
        const t = await stripe.transfers.create({ amount: x.amount_cents, currency: 'usd', destination: acct.stripe_account_id,
          ...(charge ? { source_transaction: charge } : {}), metadata: { type: 'restaurant_food', payout_id: x.id } }, { idempotencyKey: `foodpayout-${x.id}` });
        await patch({ status: 'paid', transfer_id: t.id, error: null, paid_at: new Date().toISOString() });
        paid++; total += x.amount_cents;
      } catch (err) {
        console.error('restaurant payout failed', x.id, err.message);
        await patch({ status: 'failed', error: String(err.message).slice(0, 200) });
      }
    }
    if (paid > 0) {
      const own = await fetch(`${url}/rest/v1/restaurants?id=eq.${restaurantId}&select=owner_user_id&limit=1`, { headers: serviceHeaders() });
      const o = own.ok ? (await own.json())[0] : null;
      if (o) await sendPush(o.owner_user_id, { title: 'You got paid', body: `$${(total / 100).toFixed(2)} is on its way to your bank account.`, data: { type: 'restaurant_order' } });
    }
    return { paid };
  } catch (e) { console.error('settleRestaurant failed', e); return { paid: 0 }; }
}

// Called once when a delivery is confirmed: record both shares (once per order) and try to pay them.
async function onDelivered(order) {
  try {
    const { url } = env();
    const restShare = order.subtotal_cents - order.commission_cents;
    const ins = (table, row) => fetch(`${url}/rest/v1/${table}?on_conflict=order_id`, { method: 'POST',
      headers: serviceHeaders({ ...JSON_H, Prefer: 'resolution=ignore-duplicates,return=minimal' }), body: JSON.stringify(row) });
    if (restShare > 0) await ins('food_payouts', { order_id: order.id, restaurant_id: order.restaurant_id, amount_cents: restShare, source_payment_intent: order.stripe_payment_intent });
    if (order.driver_user_id && order.driver_pay_cents > 0) {
      await ins('driver_food_earnings', { order_id: order.id, driver_user_id: order.driver_user_id, amount_cents: order.driver_pay_cents, source_payment_intent: order.stripe_payment_intent });
      await payouts.settle(order.driver_user_id);
    }
    await settleRestaurant(order.restaurant_id);
    // Points on what the customer paid, once the food actually arrived.
    await require('./points').awardSpendPoints(order.user_id, order.total_cents, `food:${order.order_number}`, `food:${order.id}:earn`);
  } catch (e) { console.error('food onDelivered failed', e); }
}

module.exports = { restaurantAccount, refreshRestaurantAccount, settleRestaurant, onDelivered };
