// Starts an IN-APP payment for ONE ride (Stripe payment sheet in the app).
//
// Same rules as create-ride-checkout.js: the app sends only places and a ride
// type, the price is worked out HERE, and the ride is created only after Stripe
// confirms the money (ride-payment-status.js or app-stripe-webhook.js).
//
// POST { ride_type, pickup: {label,lat,lng}, dropoff: {label,lat,lng} }
// Header: Authorization: Bearer <app sign-in token>
// -> { client_secret, payment_intent_id, publishable_key, fare_cents, distance_m, duration_s }
//
// Env: APP_STRIPE_SECRET_KEY, APP_STRIPE_PUBLISHABLE_KEY (pk_live_... / pk_test_...)

const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, userFromRequest, point, quote } = require('./lib/ride-common');

const NAMES = { economy: 'Economy', comfort: 'Comfort', xl: 'XL' };

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });

  const { stripe: stripeSecret } = env();
  const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
  if (!stripeSecret || !publishable || !dbConfigured()) {
    console.error('In-app ride payment env vars are missing');
    return reply(500, { error: 'In-app payments are not configured on the server' });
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

  let q;
  try {
    q = await quote(from, to);
  } catch (e) {
    if (['NO_ROUTE', 'TOO_LONG'].includes(e.code)) return reply(422, { error: e.message });
    console.error('create-ride-payment-intent quote failed', e);
    return reply(502, { error: 'Could not price this trip right now.' });
  }
  const fare = q.fares[rideType];
  if (!Number.isInteger(fare) || fare < 50) return reply(500, { error: 'Pricing is not set up for this ride type' });

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  try {
    const pi = await stripe.paymentIntents.create({
      amount: fare,
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      ...(user.email ? { receipt_email: user.email } : {}),
      description: `BagFree ride (${rideType}): ${pickupLabel} -> ${dropoffLabel}`.slice(0, 300),
      statement_descriptor_suffix: 'BAGFREE',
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
        source: 'mobile_app_sheet',
      },
    });
    return reply(200, {
      client_secret: pi.client_secret,
      payment_intent_id: pi.id,
      publishable_key: publishable,
      fare_cents: fare, distance_m: q.distance_m, duration_s: q.duration_s,
    });
  } catch (err) {
    console.error('create-ride-payment-intent failed:', err);
    return reply(500, { error: 'Failed to start the payment', detail: err.message || String(err) });
  }
};
