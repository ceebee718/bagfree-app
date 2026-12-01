// Shared helpers for the app's paid membership (Stripe subscriptions).
const { env, serviceHeaders } = require('./ride-common');

// The person's Stripe customer (shared with the in-app ride payments).
async function customerFor(stripe, user) {
  const { url } = env();
  const read = async () => {
    const r = await fetch(`${url}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=customer_id`, { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    return rows[0] ? rows[0].customer_id : null;
  };
  const have = await read();
  if (have) return have;
  const c = await stripe.customers.create({ ...(user.email ? { email: user.email } : {}), metadata: { user_id: user.id } });
  await fetch(`${url}/rest/v1/stripe_customers?on_conflict=user_id`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
    body: JSON.stringify({ user_id: user.id, customer_id: c.id }),
  });
  return (await read()) || c.id;
}

async function setMembership(match, fields) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/profiles?${match}`, {
    method: 'PATCH',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
    body: JSON.stringify(fields),
  });
  if (!r.ok) throw new Error('profile update failed ' + r.status + ' ' + (await r.text()));
  return r.json();
}

module.exports = { customerFor, setMembership };
