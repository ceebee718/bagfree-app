// Emails a partner restaurant when a paid order arrives, so it is seen even if the
// app is closed. Best-effort: needs RESEND_API_KEY (and optionally CONCIERGE_FROM_EMAIL);
// a failure here never blocks the order.
const { env, serviceHeaders } = require('./ride-common');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function ownerEmail(userId) {
  const { url } = env();
  const r = await fetch(`${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`, { headers: serviceHeaders() });
  return r.ok ? ((await r.json()).email || null) : null;
}

async function emailNewOrder({ order, ownerUserId, restaurantName, acceptMinutes }) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !ownerUserId) return false;
  try {
    let to = null;
    try {
      const cr = await fetch(`${env().url}/rest/v1/restaurants?owner_user_id=eq.${encodeURIComponent(ownerUserId)}&select=contact_email&limit=1`, { headers: serviceHeaders() });
      to = cr.ok ? ((await cr.json())[0] || {}).contact_email || null : null;
    } catch { /* fall back to the sign-in email */ }
    if (!to) to = await ownerEmail(ownerUserId);
    if (!to) return false;
    const { url } = env();
    const ir = await fetch(`${url}/rest/v1/food_order_items?order_id=eq.${order.id}&select=name,qty,price_cents`, { headers: serviceHeaders() });
    const items = ir.ok ? await ir.json() : [];
    const rows = items.map((i) => `<tr><td style="padding:2px 12px 2px 0">${esc(i.qty)} x ${esc(i.name)}</td><td>$${(i.price_cents * i.qty / 100).toFixed(2)}</td></tr>`).join('');
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222">
      <h2 style="margin:0 0 8px">New BagFree order ${esc(order.order_number)}</h2>
      <p style="margin:0 0 12px">${esc(restaurantName || 'Your restaurant')}: please open the BagFree app and accept it within ${esc(acceptMinutes)} minutes, or it will be cancelled and refunded.</p>
      <table>${rows}</table>
      <p style="margin:12px 0 0"><b>Food total: $${(order.subtotal_cents / 100).toFixed(2)}</b></p>
      ${order.note ? `<p style="margin:8px 0 0">Customer note: ${esc(order.note)}</p>` : ''}
      <p style="margin:16px 0 0;color:#777;font-size:13px">In the app: Account &rarr; Sell on BagFree &rarr; Orders.</p></div>`;
    const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'orders@bagfree.app', to: [to], subject: `New order ${order.order_number} - accept within ${acceptMinutes} min`, html }) });
    return res.ok;
  } catch (e) { console.error('restaurant order email failed', e.message); return false; }
}

module.exports = { emailNewOrder };
