// Runs once a day (see netlify.toml): reminds customers whose Second Journey return is due within about a day.
const { env, dbConfigured, serviceHeaders } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const { url } = env();
    const soon = encodeURIComponent(new Date(Date.now() + 30 * 3600 * 1000).toISOString());
    const r = await fetch(`${url}/rest/v1/orders?return_status=eq.scheduled&return_reminded_at=is.null&return_date=lt.${soon}` +
      `&select=id,order_number,user_id,return_method,return_window&limit=200`, { headers: serviceHeaders() });
    if (!r.ok) return { statusCode: 502, body: 'query failed' };
    let n = 0;
    for (const o of await r.json()) {
      const body = o.return_method === 'hotel_desk'
        ? 'Reminder: leave your Second Journey items with the hotel front desk by tomorrow. Tell them it is for BagFree.'
        : `Reminder: your Second Journey pickup is tomorrow (${o.return_window || 'scheduled time'}). Have your items ready.`;
      await sendPush(o.user_id, { title: 'Your return is coming up', body, data: { type: 'order', order_number: o.order_number } });
      await fetch(`${url}/rest/v1/orders?id=eq.${o.id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
        body: JSON.stringify({ return_reminded_at: new Date().toISOString() }) });
      n++;
    }
    // Rentals nobody has scheduled a return for: nudge when they are due within about a day (or already late, once).
    const u = await fetch(`${url}/rest/v1/orders?return_status=eq.none&return_reminded_at=is.null&return_due_at=lt.${soon}&unreturned_fee_cents=gt.0&payment_status=eq.paid&service_label=eq.Second%20Journey` +
      `&select=id,order_number,user_id&limit=200`, { headers: serviceHeaders() });
    if (u.ok) for (const o of await u.json()) {
      await sendPush(o.user_id, { title: 'Time to return your items', body: 'Your Second Journey rental is due back. Open your order to schedule a pickup or drop off at the hotel desk.', data: { type: 'order', order_number: o.order_number } });
      await fetch(`${url}/rest/v1/orders?id=eq.${o.id}`, { method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
        body: JSON.stringify({ return_reminded_at: new Date().toISOString() }) });
      n++;
    }
    return { statusCode: 200, body: JSON.stringify({ reminded: n }) };
  } catch (e) {
    console.error('return-reminder failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
