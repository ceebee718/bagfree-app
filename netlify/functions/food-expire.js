// Runs every minute (see netlify.toml): a paid order the restaurant did not accept in time is
// cancelled and refunded in full, so a customer is never left waiting on a restaurant that is not there.
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const food = require('./lib/food');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const { url } = env();
    const now = encodeURIComponent(new Date().toISOString());
    const r = await fetch(`${url}/rest/v1/food_orders?status=eq.placed&accept_by=lt.${now}&select=id,order_number,user_id,restaurant_id&limit=50`, { headers: serviceHeaders() });
    if (!r.ok) return { statusCode: 502, body: 'query failed' };
    let expired = 0;
    for (const o of await r.json()) {
      const out = await food.cancelAndRefund(o.id, ['placed'], 'expired');
      if (!out.ok) continue;
      expired++;
      await sendPush(o.user_id, { title: 'Order cancelled', body: out.refunded ? 'The restaurant did not respond, so you have been refunded in full.' : 'The restaurant did not respond. Your refund is being processed.', data: { type: 'food_order', order_number: o.order_number } });
      const owner = await food.ownerOf(o.restaurant_id);
      if (owner) await sendPush(owner.owner_user_id, { title: 'You missed an order', body: `Order ${o.order_number} expired. Keep the app open while you are open for orders.`, data: { type: 'restaurant_order' } });
    }
    return { statusCode: 200, body: JSON.stringify({ expired }) };
  } catch (e) {
    console.error('food-expire failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
