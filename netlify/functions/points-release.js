// Hourly: held points that have waited out the hold period become spendable.
const { dbConfigured, env, serviceHeaders } = require('./lib/ride-common');
exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 200, body: 'not configured' };
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/release_due_points`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }), body: '{}' });
  const n = r.ok ? await r.json() : null;
  if (!r.ok) console.error('release_due_points failed', r.status, await r.text());
  return { statusCode: 200, body: JSON.stringify({ released: n }) };
};
