// Price + time for a trip, before the rider pays.
// POST { pickup: {lat,lng}, dropoff: {lat,lng}, stops?: [{label,lat,lng}] (max 3) }   Header: Bearer <app sign-in token>
// -> { distance_m, duration_s, fares: { economy, comfort, xl } }   (cents)
//
// The same maths runs again in create-ride-checkout.js, which is what actually
// sets the charge — a quote is only a preview.

const { reply, preflight, dbConfigured, userFromRequest, point, quote, parseStops, memberPerks } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Ride tools are not configured on the server.' });

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }
  const pickup = point(body.pickup), dropoff = point(body.dropoff);
  if (!pickup || !dropoff) return reply(400, { error: 'Pickup and destination are required' });
  const stops = parseStops(body.stops);
  if (!stops) return reply(400, { error: 'Up to 3 stops, each picked from the suggestions.' });

  try {
    const perks = await memberPerks(user.id);
    return reply(200, await quote(pickup, dropoff, stops, perks.discount_pct));
  } catch (e) {
    if (['NO_ROUTE', 'TOO_LONG'].includes(e.code)) return reply(422, { error: e.message });
    console.error('ride-quote failed', e);
    return reply(502, { error: 'Could not price this trip right now.' });
  }
};
