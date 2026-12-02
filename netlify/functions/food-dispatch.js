// Runs every minute (see netlify.toml): offers accepted food orders to drivers (nearest first) and
// refunds orders that no driver picked up in time.
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const dispatch = require('./lib/food-dispatch');
const food = require('./lib/food');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const r = await dispatch.tick();
    const { url } = env();
    const now = encodeURIComponent(new Date().toISOString());
    const res = await fetch(`${url}/rest/v1/food_orders?status=in.(accepted,ready)&driver_name=is.null&assign_by=lt.${now}&select=id,order_number,user_id,restaurant_id&limit=20`, { headers: serviceHeaders() });
    let refunded = 0;
    for (const o of res.ok ? await res.json() : []) {
      const out = await food.cancelAndRefund(o.id, ['accepted', 'ready'], 'cancelled');
      if (!out.ok) continue;
      refunded++;
      await sendPush(o.user_id, { title: 'Order cancelled', body: 'We could not find a driver, so you have been refunded in full. Sorry about that.', data: { type: 'food_order', order_number: o.order_number } });
      const owner = await food.ownerOf(o.restaurant_id);
      if (owner) await sendPush(owner.owner_user_id, { title: 'Order cancelled', body: `No driver was available for ${o.order_number}.`, data: { type: 'restaurant_order' } });
    }
    return { statusCode: 200, body: JSON.stringify({ ...r, refunded }) };
  } catch (e) {
    console.error('food-dispatch failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
