// Shop / Valet / Second Journey / non-partner food orders (rows in `orders`): payment bookkeeping.
// place_order creates the order as payment_status 'unpaid'; it becomes 'paid' only here, after Stripe confirms.
const { env, serviceHeaders } = require('./ride-common');
const { awardSpendPoints } = require('./points');

const JSON_H = { 'Content-Type': 'application/json' };

// Idempotent. Marks the order paid for this PaymentIntent. If the order already expired (unpaid too long) the
// customer is refunded instead, so nobody pays for an order that was cancelled. Returns 'paid' | 'already' | 'refunded' | 'missing'.
async function markPaid(stripe, pi) {
  const { url } = env();
  const id = pi.metadata && pi.metadata.order_id;
  if (!id) return 'missing';
  const up = await fetch(`${url}/rest/v1/orders?id=eq.${encodeURIComponent(id)}&payment_status=eq.unpaid`, {
    method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
    body: JSON.stringify({ payment_status: 'paid', paid_at: new Date().toISOString(), stripe_payment_intent: pi.id, updated_at: new Date().toISOString(),
      // Kept so an unreturned Second Journey rental can be charged later (only set when the card was saved for that).
      ...(typeof pi.customer === 'string' ? { stripe_customer: pi.customer } : {}),
      ...(typeof pi.payment_method === 'string' ? { stripe_payment_method: pi.payment_method } : {}) }) });
  if (!up.ok) throw new Error('mark paid ' + up.status + ' ' + (await up.text()));
  const rows = await up.json();
  if (rows.length) {
    await fetch(`${url}/rest/v1/order_events`, { method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }),
      body: JSON.stringify({ order_id: id, status: rows[0].status || 'orderPlaced', description: 'Payment received' }) });
    // Points on what was actually paid (once per order; the key makes a repeat harmless).
    await awardSpendPoints(rows[0].user_id, rows[0].total_cents, `order:${rows[0].order_number}`, `order:${id}:earn`);
    return 'paid';
  }
  const cur = await fetch(`${url}/rest/v1/orders?id=eq.${encodeURIComponent(id)}&select=payment_status,stripe_payment_intent`, { headers: serviceHeaders() });
  const row = cur.ok ? (await cur.json())[0] : null;
  if (!row) return 'missing';
  if (row.payment_status === 'expired') {
    try { await stripe.refunds.create({ payment_intent: pi.id, metadata: { reason: 'order_expired_before_payment' } }, { idempotencyKey: `apporder-expired-refund:${pi.id}` }); }
    catch (e) { console.error('refund of expired app order failed', pi.id, e.message); }
    return 'refunded';
  }
  return 'already';
}

module.exports = { markPaid };
