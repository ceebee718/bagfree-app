// Support ticket notifications: push to every admin, plus an email to the team when Resend is set up.
const { serviceHeaders, env } = require('./ride-common');
const { sendPush } = require('./push');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function notifyAdmins(ticket, text, isNew) {
  const { url } = env();
  const title = ticket.category === 'safety' ? `SAFETY: support ${ticket.ticket_number}` : `${isNew ? 'New' : 'Reply on'} support ${ticket.ticket_number}`;
  try {
    const r = await fetch(`${url}/rest/v1/app_admins?select=user_id`, { headers: serviceHeaders() });
    for (const a of r.ok ? await r.json() : []) await sendPush(a.user_id, { title, body: String(text).slice(0, 120), data: { type: 'support', ticket_id: ticket.id } });
  } catch (e) { console.error('support push failed', e.message); }
  const key = process.env.RESEND_API_KEY, to = process.env.CONCIERGE_TEAM_EMAIL;
  if (key && to) {
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: [to], subject: `${title} (${ticket.category})`,
        html: `<p style="font-family:Arial,sans-serif;font-size:14px"><b>${esc(ticket.subject)}</b><br>${esc(ticket.user_name || '')} ${esc(ticket.user_email || '')}${ticket.ref ? `<br>Ref: ${esc(ticket.ref)}` : ''}</p><p style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap">${esc(text)}</p><p style="font-family:Arial,sans-serif;font-size:12px;color:#666">Reply in the BagFree app: Account → Support inbox.</p>` }) }).catch((e) => console.error('support email failed', e.message));
  }
}

module.exports = { notifyAdmins };
