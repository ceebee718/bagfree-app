// Rider cancels a ride -> the ride is cancelled and the payment is refunded.
// POST { ride_id }   Header: Authorization: Bearer <app sign-in token>
// -> { ok: true, refunded: true|false }
// A rider can cancel until the driver has picked them up.

const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest, RIDER_CANCELLABLE, cancelAndRefund } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Ride tools are not configured on the server.' });

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }
  const rideId = String(body.ride_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(rideId)) return reply(400, { error: 'Bad ride id' });

  const { url } = env();
  try {
    // Only the rider's own ride.
    const r = await fetch(`${url}/rest/v1/rides?id=eq.${rideId}&user_id=eq.${encodeURIComponent(user.id)}&select=id`, { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    if (!rows.length) return reply(404, { error: 'Ride not found' });

    const out = await cancelAndRefund(rideId, RIDER_CANCELLABLE);
    if (!out.ok) return reply(409, { error: 'This ride can no longer be cancelled.' });
    return reply(200, { ok: true, refunded: out.refunded, refund_failed: Boolean(out.refundFailed) });
  } catch (e) {
    console.error('ride-cancel failed', e);
    return reply(502, { error: 'Could not cancel the ride right now.' });
  }
};
