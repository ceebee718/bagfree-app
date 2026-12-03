// Rider safety: "Alert BagFree" from the ride screen. Header: Authorization: Bearer <app sign-in token>
// POST { ride_number } -> { ok, already? }
// Saves an alert (ride, rider, driver and plate, last known position) and pushes + emails the BagFree team.
// It never replaces calling 911; the app shows that button first.
const { sendPush } = require('./lib/push');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const ACTIVE = ['requested', 'driverAssigned', 'arriving', 'pickedUp', 'inProgress'];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const rn = String(body.ride_number || '');
  if (!/^[A-Za-z0-9-]{3,40}$/.test(rn)) return reply(400, { error: 'Bad ride number' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };

  const ride = (await get(`rides?ride_number=eq.${rn}&user_id=eq.${user.id}&select=id,status,driver_name,driver_plate,pickup,dropoff,pickup_lat,pickup_lng&limit=1`))[0];
  if (!ride) return reply(404, { error: 'Ride not found' });
  if (!ACTIVE.includes(ride.status)) return reply(409, { error: 'This ride has ended.' });

  // One alert per ride every 10 minutes (a second tap does not spam the team, but still tells the rider it was sent).
  const since = encodeURIComponent(new Date(Date.now() - 10 * 60000).toISOString());
  if ((await get(`ride_alerts?ride_number=eq.${rn}&created_at=gte.${since}&select=id&limit=1`)).length) return reply(200, { ok: true, already: true });

  const [loc, prof] = await Promise.all([
    get(`courier_locations?order_number=eq.${rn}&select=latitude,longitude,updated_at&limit=1`),
    get(`profiles?id=eq.${user.id}&select=name&limit=1`),
  ]);
  const p = loc[0];
  const row = {
    ride_id: ride.id, ride_number: rn, user_id: user.id, rider_name: (prof[0] && prof[0].name) || null, rider_email: user.email || null,
    driver_name: ride.driver_name || null, driver_plate: ride.driver_plate || null, pickup: ride.pickup || null, dropoff: ride.dropoff || null,
    latitude: p ? p.latitude : ride.pickup_lat ?? null, longitude: p ? p.longitude : ride.pickup_lng ?? null, location_at: p ? p.updated_at : null,
  };
  const ins = await fetch(`${url}/rest/v1/ride_alerts`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify(row) });
  if (!ins.ok) { console.error('ride alert insert failed', ins.status, await ins.text()); return reply(502, { error: 'Could not send the alert. If you are in danger, call 911.' }); }

  const who = row.rider_name || row.rider_email || 'A rider';
  const text = `${who} pressed Alert on ride ${rn}${row.driver_name ? ` (driver ${row.driver_name}${row.driver_plate ? ', ' + row.driver_plate : ''})` : ''}.`;
  try {
    for (const a of await get('app_admins?select=user_id')) await sendPush(a.user_id, { title: 'SAFETY ALERT', body: text, data: { type: 'ride_alert', ride_number: rn } });
  } catch (e) { console.error('ride alert push failed', e.message); }
  const key = process.env.RESEND_API_KEY, to = process.env.CONCIERGE_TEAM_EMAIL;
  if (key && to) {
    const map = row.latitude != null ? `https://maps.google.com/?q=${row.latitude},${row.longitude}` : null;
    await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: [to], subject: `SAFETY ALERT: ride ${rn}`,
        html: `<p style="font-family:Arial,sans-serif;font-size:15px"><b>${esc(text)}</b></p><p style="font-family:Arial,sans-serif;font-size:14px">Rider: ${esc(row.rider_name)} ${esc(row.rider_email)}<br>Pickup: ${esc(row.pickup)}<br>Dropoff: ${esc(row.dropoff)}${map ? `<br><a href="${map}">Last known position</a>` : ''}</p>` }) }).catch((e) => console.error('alert email failed', e.message));
  }
  return reply(200, { ok: true });
};
