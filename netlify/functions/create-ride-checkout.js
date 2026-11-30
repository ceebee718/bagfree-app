// netlify/functions/create-ride-checkout.js
//
// Creates a Stripe Checkout session for ONE ride, called by the BagFree
// mobile app when the user confirms a ride.
//
// The price is decided HERE, on the server, from the ride type — the app
// can never send an amount. Keep RIDE_TYPES in sync with the fares shown
// in the app's ride_request_screen.dart until fares become dynamic.
//
// REQUIRED ENV VARS (Netlify → Site Settings → Environment Variables):
//   APP_STRIPE_SECRET_KEY  — sk_test_... while testing, sk_live_... when live
//
// Request:  POST { ride_type: 'economy' | 'comfort' | 'xl', pickup, dropoff }
// Response: { url, id } — url is the Stripe-hosted payment page to open.

const Stripe = require('stripe');

// Amounts are in cents.
const RIDE_TYPES = {
  economy: { name: 'BagFree Ride — Economy', amount: 1600 },
  comfort: { name: 'BagFree Ride — Comfort', amount: 2400 },
  xl: { name: 'BagFree Ride — XL', amount: 3400 }
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function reply(statusCode, body) {
  return {
    statusCode,
    headers: { ...CORS, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: CORS, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return reply(405, { error: 'Method not allowed' });
  }

  const stripeSecret = process.env.APP_STRIPE_SECRET_KEY;
  if (!stripeSecret) {
    console.error('APP_STRIPE_SECRET_KEY env var is not set');
    return reply(500, { error: 'Stripe is not configured on the server' });
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch (e) {
    return reply(400, { error: 'Invalid JSON' });
  }

  const rideType = String(payload.ride_type || '').toLowerCase();
  const pickup = String(payload.pickup || '').trim().slice(0, 200);
  const dropoff = String(payload.dropoff || '').trim().slice(0, 200);

  if (!Object.prototype.hasOwnProperty.call(RIDE_TYPES, rideType)) {
    return reply(400, { error: 'Invalid ride_type' });
  }
  if (!pickup || !dropoff) {
    return reply(400, { error: 'Pickup and dropoff are required' });
  }

  const ride = RIDE_TYPES[rideType];
  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  const baseUrl = process.env.URL || `https://${event.headers.host || 'bagfree.app'}`;

  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: ride.amount,
            product_data: {
              name: ride.name,
              description: `${pickup} → ${dropoff}`.slice(0, 300)
            }
          },
          quantity: 1
        }
      ],
      // type: 'ride' lets webhooks tell a ride apart from a reservation.
      metadata: {
        type: 'ride',
        ride_type: rideType,
        pickup,
        dropoff,
        source: 'mobile_app'
      },
      payment_intent_data: {
        description: `BagFree ride (${rideType})`,
        statement_descriptor_suffix: 'BAGFREE',
        metadata: { type: 'ride', ride_type: rideType }
      },
      success_url: `${baseUrl}/ride-payment.html?status=paid&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/ride-payment.html?status=cancelled`
    });

    return reply(200, { url: session.url, id: session.id });
  } catch (err) {
    console.error('create-ride-checkout failed:', err);
    return reply(500, {
      error: 'Failed to create checkout session',
      detail: err.message || String(err)
    });
  }
};
