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
  const key = process.env.RESEND_API_KEY, to = process.env.CONCIERGE_TEAM_EMAIL || 'larry@bagfree.app';
  if (key && to) {
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: String(to).split(',').map((x) => x.trim()).filter(Boolean), subject: `${title} (${ticket.category})`,
        html: `<p style="font-family:Arial,sans-serif;font-size:14px"><b>${esc(ticket.subject)}</b><br>${esc(ticket.user_name || '')} ${esc(ticket.user_email || '')}${ticket.ref ? `<br>Ref: ${esc(ticket.ref)}` : ''}</p><p style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap">${esc(text)}</p><p style="font-family:Arial,sans-serif;font-size:12px;color:#666">Reply in the BagFree app: Account → Support inbox.</p>` }) }).catch((e) => console.error('support email failed', e.message));
  }
}

// A traveler wrote to their curator: push the curator (or every admin when the curator has no login yet).
async function notifyCurator(ticket, text) {
  const { url } = env();
  let uid = null, name = 'your traveler';
  try {
    if (ticket.curator_id) {
      const r = await fetch(`${url}/rest/v1/curators?id=eq.${ticket.curator_id}&select=user_id&limit=1`, { headers: serviceHeaders() });
      uid = (r.ok ? await r.json() : [])[0]?.user_id || null;
    }
    name = ticket.user_name || name;
    if (uid) return await sendPush(uid, { title: `Message from ${name}`, body: String(text).slice(0, 120), data: { type: 'curator_chat', ticket_id: ticket.id } });
  } catch (e) { console.error('curator push failed', e.message); }
  return notifyAdmins({ ...ticket, subject: `Curator chat: ${name}` }, text, false);
}

module.exports = { notifyAdmins, notifyCurator };
