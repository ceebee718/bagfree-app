// Public: a restaurant asks to become a BagFree partner (from /restaurants.html).
// POST { restaurant_name, contact_name, email, phone?, city?, address?, cuisine?, message?, website? (honeypot) } -> { ok }
// Stored in restaurant_leads (service role only). Emails the team if RESEND_API_KEY + CONCIERGE_TEAM_EMAIL are set.
const { sendPush } = require('./lib/push');
const { reply, preflight, env, dbConfigured, serviceHeaders } = require('./lib/ride-common');

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  let b = {};
  try { b = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  if (b.website) return reply(200, { ok: true });          // honeypot: bots fill this, people never see it
  const lead = {
    restaurant_name: clean(b.restaurant_name, 120), contact_name: clean(b.contact_name, 100), email: clean(b.email, 160).toLowerCase(),
    phone: clean(b.phone, 30) || null, city: clean(b.city, 80) || null, address: clean(b.address, 200) || null,
    cuisine: clean(b.cuisine, 80) || null, message: clean(b.message, 1000) || null,
  };
  if (!lead.restaurant_name || !lead.contact_name) return reply(400, { error: 'Please enter the restaurant and your name.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lead.email)) return reply(400, { error: 'Please enter a valid email.' });

  const { url } = env();
  // One application per email per day (stops accidental double sends and simple flooding).
  const since = new Date(Date.now() - 86400000).toISOString();
  const dup = await fetch(`${url}/rest/v1/restaurant_leads?email=eq.${encodeURIComponent(lead.email)}&created_at=gte.${since}&select=id&limit=1`, { headers: serviceHeaders() });
  if (dup.ok && (await dup.json()).length) return reply(200, { ok: true });

  const r = await fetch(`${url}/rest/v1/restaurant_leads`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify(lead) });
  if (!r.ok) { console.error('restaurant lead insert failed', r.status); return reply(500, { error: 'Could not send. Please email us instead.' }); }

  // Tell the admins right away (push), so a lead never sits unnoticed.
  try {
    const ar = await fetch(`${url}/rest/v1/app_admins?select=user_id`, { headers: serviceHeaders() });
    for (const a of (ar.ok ? await ar.json() : [])) {
      await sendPush(a.user_id, { title: 'New restaurant lead', body: `${lead.restaurant_name}${lead.city ? ' · ' + lead.city : ''} wants to partner.`, data: { type: 'restaurant_lead' } });
    }
  } catch (e) { console.error('lead push failed', e.message); }

  const key = process.env.RESEND_API_KEY, to = process.env.CONCIERGE_TEAM_EMAIL;
  if (key && to) {
    const rows = Object.entries(lead).filter(([, v]) => v).map(([k, v]) => `<tr><td style="color:#777;padding:2px 12px 2px 0">${esc(k.replace('_', ' '))}</td><td>${esc(v)}</td></tr>`).join('');
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: [to], reply_to: lead.email,
        subject: `New restaurant partner lead: ${lead.restaurant_name}`, html: `<table style="font-family:Arial,sans-serif;font-size:14px">${rows}</table>` }) }).catch((e) => console.error('lead email failed', e.message));
  }
  return reply(200, { ok: true });
};
