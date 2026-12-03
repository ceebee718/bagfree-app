// Creates the Stripe Checkout payment for ONE ride.
//
// The app sends only places and a ride type. The price is worked out HERE from
// the real driving route and the ride_pricing table, so the app can never pick
// its own price. The ride itself is created later (ride-payment-status.js or
// app-stripe-webhook.js) once Stripe confirms the money.
//
// POST { ride_type, pickup: {label,lat,lng}, dropoff: {label,lat,lng} }
// Header: Authorization: Bearer <app sign-in token>
// -> { url, id, fare_cents, distance_m, duration_s }
//
// Env: APP_STRIPE_SECRET_KEY (+ the ride-common ones)

const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, userFromRequest, point, quote, memberPerks, parseStops, encodeStops, parseSchedule } = require('./lib/ride-common');

const NAMES = { economy: 'Economy', comfort: 'Comfort', xl: 'XL' };

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });

  const { stripe: stripeSecret } = env();
  if (!stripeSecret || !dbConfigured()) {
    console.error('Ride payment env vars are missing');
    return reply(500, { error: 'Ride payments are not configured on the server' });
  }

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in to book a ride.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Invalid JSON' }); }

  const rideType = String(body.ride_type || '').toLowerCase();
  if (!NAMES[rideType]) return reply(400, { error: 'Invalid ride type' });

  const from = point(body.pickup), to = point(body.dropoff);
  const pickupLabel = String((body.pickup && body.pickup.label) || '').trim().slice(0, 200);
  const dropoffLabel = String((body.dropoff && body.dropoff.label) || '').trim().slice(0, 200);
  if (!from || !to || !pickupLabel || !dropoffLabel) {
    return reply(400, { error: 'Pick a pickup and a destination from the suggestions.' });
  }

  // Women-only ride: opt-in, and only for riders who confirmed in their profile that they are a woman.
  let womenOnly = false;
  if (body.women_only === true) {
    const { url } = env();
    const pr = await fetch(`${url}/rest/v1/profiles?id=eq.${user.id}&select=gender&limit=1`, { headers: serviceHeaders() });
    const prow = pr.ok ? (await pr.json())[0] : null;
    if (!prow || prow.gender !== 'woman') return reply(403, { error: 'Women-only rides are available to riders who have confirmed it in Account > Ride preferences.' });
    womenOnly = true;
  }

  const stops = parseStops(body.stops);
  if (!stops) return reply(400, { error: 'Up to 3 stops, each picked from the suggestions.' });

  const sched = parseSchedule(body.scheduled_for);
  if (sched.error) return reply(400, { error: sched.error });

  let q;
  try {
    q = await quote(from, to, stops, (await memberPerks(user.id)).discount_pct);
  } catch (e) {
    if (['NO_ROUTE', 'TOO_LONG'].includes(e.code)) return reply(422, { error: e.message });
    console.error('create-ride-checkout quote failed', e);
    return reply(502, { error: 'Could not price this trip right now.' });
  }
  const fare = q.fares[rideType];
  if (!Number.isInteger(fare) || fare < 50) return reply(500, { error: 'Pricing is not set up for this ride type' });

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  const baseUrl = process.env.URL || `https://${event.headers.host || 'bagfree.app'}`;

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      ...(user.email ? { customer_email: user.email } : {}),
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: fare,
          product_data: {
            name: `Valet by Nuor Ride — ${NAMES[rideType]}`,
            description: `${pickupLabel} → ${dropoffLabel}${stops.length ? ` (+${stops.length} stop${stops.length > 1 ? 's' : ''})` : ''}`.slice(0, 300),
          },
        },
        quantity: 1,
      }],
      // Everything the ride needs, so it can be created after payment.
      metadata: {
        type: 'ride',
        user_id: user.id,
        ride_type: rideType,
        pickup: pickupLabel,
        dropoff: dropoffLabel,
        pickup_lat: String(from.lat), pickup_lng: String(from.lng),
        dropoff_lat: String(to.lat), dropoff_lng: String(to.lng),
        distance_m: String(q.distance_m), duration_s: String(q.duration_s),
        ...(stops.length ? { stops: encodeStops(stops) } : {}),
        ...(sched.date ? { scheduled_for: sched.date.toISOString() } : {}),
        source: 'mobile_app',
      },
      payment_intent_data: {
        description: `Valet by Nuor ride (${rideType})`,
        statement_descriptor_suffix: 'BAGFREE',
        metadata: { type: 'ride', ride_type: rideType, ...(womenOnly ? { women_only: '1' } : {}) },
      },
      success_url: `${baseUrl}/ride-payment.html?status=paid&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/ride-payment.html?status=cancelled`,
    });
    return reply(200, {
      url: session.url, id: session.id,
      fare_cents: fare, distance_m: q.distance_m, duration_s: q.duration_s,
    });
  } catch (err) {
    console.error('create-ride-checkout failed:', err);
    return reply(500, { error: 'Failed to create checkout session', detail: err.message || String(err) });
  }
};
