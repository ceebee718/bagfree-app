// Rider: get (or stop) a public live-tracking link for one of their rides.
// POST { ride_number }                 -> { url }
// POST { ride_number, revoke: true }   -> { ok: true }   (the old link stops working)
// Header: Authorization: Bearer <app sign-in token>
const crypto = require('crypto');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const ACTIVE = ['requested', 'driverAssigned', 'arriving', 'pickedUp', 'inProgress'];

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const rn = String(body.ride_number || '');
  if (!/^[A-Za-z0-9-]{3,40}$/.test(rn)) return reply(400, { error: 'Bad ride number' });

  const r = await fetch(`${url}/rest/v1/rides?ride_number=eq.${rn}&user_id=eq.${user.id}&select=id,status,share_token&limit=1`, { headers: serviceHeaders() });
  const ride = (r.ok ? await r.json() : [])[0];
  if (!ride) return reply(404, { error: 'Ride not found' });

  const patch = (token) => fetch(`${url}/rest/v1/rides?id=eq.${ride.id}`, {
    method: 'PATCH', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
    body: JSON.stringify({ share_token: token }),
  });

  if (body.revoke === true) {
    if (ride.share_token) await patch(null);
    return reply(200, { ok: true });
  }
  if (!ACTIVE.includes(ride.status)) return reply(409, { error: 'This ride has ended, so it can no longer be shared.' });

  let token = ride.share_token;
  if (!token) {
    token = crypto.randomBytes(18).toString('base64url');
    const res = await patch(token);
    if (!res.ok) return reply(502, { error: 'Could not create a share link.' });
  }
  const site = (process.env.APP_SITE_URL || 'https://bagfree.app').replace(/\/$/, '');
  return reply(200, { url: `${site}/track.html?t=${token}` });
};
