// Monthly random gift draw: the database picks the winners and creates their offers and
// in-app alerts; this sends each winner a push and an email. Best-effort on the messages.
const { env, serviceHeaders } = require('./ride-common');
const { sendPush } = require('./push');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function rpc(name, body) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body || {}) });
  if (!r.ok) throw new Error(`${name} ${r.status} ${await r.text()}`);
  return r.json();
}

async function emailWinner(w) {
  const key = process.env.RESEND_API_KEY;
  if (!key || !w.email) return false;
  const link = `${(process.env.APP_SITE_URL || 'https://bagfree.app').replace(/\/$/, '')}/gift.html`;
  const hi = w.first_name ? `Hi ${esc(w.first_name)},` : 'Hi,';
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222">
    <h2 style="margin:0 0 10px">You've been selected for a free BagFree gift</h2>
    <p>${hi}</p>
    <p>Each month we randomly choose a few BagFree users to receive a free gift, and this month that is you.</p>
    <p><b>To accept:</b> tap the button below, sign in, pick your gift and tell us where to send it. We will ship it to you in a BagFree bag.</p>
    <p style="margin:20px 0"><a href="${link}" style="background:#c9a96e;color:#0a1226;padding:12px 22px;text-decoration:none;font-weight:bold;border-radius:4px">Claim my gift</a></p>
    <p style="font-size:13px;color:#555">Prefer the app? Open <b>Account &rarr; Gifts</b> in the BagFree app. Or copy this link: ${link}</p>
    <p style="color:#777;font-size:13px">Please accept within 30 days or the gift goes to someone else.</p></div>`;
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: [w.email], subject: 'You have been selected for a free BagFree gift', html }) });
    return r.ok;
  } catch (e) { console.error('gift email failed', e.message); return false; }
}

// -> { drawn, pushed, emailed }
async function runDraw({ force = false, count = null } = {}) {
  const expired = await rpc('expire_gifts').catch((e) => { console.error(e.message); return 0; });
  const winners = await rpc('run_monthly_gift_draw', { p_force: force, p_count: count });
  let pushed = 0, emailed = 0;
  for (const w of winners) {
    try { await sendPush(w.user_id, { title: 'You\'ve been selected for a free gift', body: 'Open Account > Gifts to accept it.', data: { type: 'gift' } }); pushed++; } catch (e) { console.error('gift push failed', e.message); }
    if (await emailWinner(w)) emailed++;
  }
  return { expired, drawn: winners.length, pushed, emailed };
}

module.exports = { runDraw };
