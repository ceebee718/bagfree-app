// Runs every 10 minutes (see netlify.toml): an order placed but still unpaid after 30 minutes is cancelled
// and any points the customer put toward it go back to them.
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const { url } = env();
    const r = await fetch(`${url}/rest/v1/rpc/expire_unpaid_orders`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ p_older_minutes: 30 }) });
    if (!r.ok) { console.error('expire_unpaid_orders', r.status, await r.text()); return { statusCode: 502, body: 'failed' }; }
    return { statusCode: 200, body: JSON.stringify({ expired: await r.json() }) };
  } catch (e) {
    console.error('order-expire failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
