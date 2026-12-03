// Push notifications to a rider's phone(s) through Firebase Cloud Messaging
// (HTTP v1). No dependencies. Does NOTHING (and never throws) when Firebase is
// not configured, so ride flows keep working before push is set up.
//
// Key: the whole Firebase service-account JSON, stored in the Supabase table
//      app_secrets as name 'fcm_service_account' (Firebase console -> Project
//      settings -> Service accounts -> Generate key).

const crypto = require('crypto');
const { env, serviceHeaders } = require('./ride-common');

let cached = { token: null, exp: 0 };

let acct = { value: undefined, at: 0 };

// The Firebase key is too big for Netlify's 4KB environment limit, so it is
// kept in the Supabase table app_secrets (name = 'fcm_service_account').
// APP_FCM_SERVICE_ACCOUNT still works if it ever fits.
async function account() {
  if (acct.value !== undefined && Date.now() - acct.at < 5 * 60 * 1000) return acct.value;
  let raw = process.env.APP_FCM_SERVICE_ACCOUNT;
  if (!raw) {
    try {
      const { url } = env();
      const r = await fetch(`${url}/rest/v1/app_secrets?name=eq.fcm_service_account&select=value`, { headers: serviceHeaders() });
      const rows = r.ok ? await r.json() : [];
      raw = rows[0] && rows[0].value;
    } catch { raw = null; }
  }
  let a = null;
  try {
    const j = raw ? JSON.parse(raw) : null;
    a = j && j.client_email && j.private_key && j.project_id ? j : null;
  } catch { a = null; }
  acct = { value: a, at: Date.now() };
  return a;
}

const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

async function accessToken(a) {
  if (cached.token && Date.now() < cached.exp - 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: a.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(a.private_key).toString('base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }),
  });
  if (!res.ok) throw new Error('FCM auth failed: ' + (await res.text()));
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.token;
}

// data values must be strings.
async function sendPush(userId, { title, body, data }) {
  try {
    const a = await account();
    const { url } = env();
    if (!a || !url || !userId) return { sent: 0 };
    const r = await fetch(`${url}/rest/v1/device_tokens?user_id=eq.${encodeURIComponent(userId)}&select=token`,
      { headers: serviceHeaders() });
    const tokens = r.ok ? (await r.json()).map((x) => x.token) : [];
    if (!tokens.length) return { sent: 0 };
    const at = await accessToken(a);
    let sent = 0;
    for (const token of tokens) {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${a.project_id}/messages:send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: {
          token,
          notification: { title, body },
          data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
          android: { priority: 'HIGH' },
          apns: { payload: { aps: { sound: 'default' } } },
        } }),
      });
      if (res.ok) { sent++; continue; }
      const txt = await res.text();
      // Phone uninstalled / token expired: forget it.
      if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(txt)) {
        await fetch(`${url}/rest/v1/device_tokens?token=eq.${encodeURIComponent(token)}`,
          { method: 'DELETE', headers: serviceHeaders() });
      } else console.error('push failed', res.status, txt.slice(0, 200));
    }
    return { sent };
  } catch (e) {
    console.error('sendPush error', e.message);
    return { sent: 0 };
  }
}

// What the rider is told for each ride step.
function rideMessage(status, ride) {
  const who = ride.driver_name || 'Your driver';
  const car = [ride.driver_vehicle, ride.driver_plate].filter(Boolean).join(' · ');
  switch (status) {
    case 'driverAssigned': return { title: 'Driver found', body: `${who} accepted your ride.` };
    case 'arriving': return { title: 'Your driver is on the way', body: car ? `${who} · ${car}` : `${who} is heading to your pickup.` };
    case 'stopDone': return { title: 'Stop complete', body: `${who} is heading to your next stop.` };
    case 'pickedUp': return ride.cam_token ? { title: 'Driver camera link shared', body: 'Open the ride to watch the in-car camera or send the link to family.' } : null;
    case 'completed': return { title: "You've arrived", body: 'Thanks for riding with Valet by Nuor.' };
    case 'requested': return { title: 'Finding you another driver', body: 'Your driver is no longer available. We are finding you another one.' };
    case 'expired': return { title: 'No driver available', body: 'We could not find a driver, so your ride was cancelled and refunded in full.' };
    default: return null;
  }
}

async function notifyRide(ride, status) {
  const m = rideMessage(status, ride);
  if (!m || !ride || !ride.user_id) return;
  await sendPush(ride.user_id, { ...m, data: { type: 'ride', ride_id: ride.id, ride_number: ride.ride_number, status } });
}

module.exports = { sendPush, notifyRide };
