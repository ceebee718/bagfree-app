// netlify/functions/ride-payment-status.js
//
// Tells the mobile app whether a ride's Stripe Checkout session has been
// paid. The app polls this after sending the user to the payment page.
//
// Deliberately returns nothing personal (no email, no address) — only
// whether it is paid — and only for sessions created by
// create-ride-checkout.js. Unlike get-session.js it sends CORS headers,
// so it also works from the web preview.
//
// Required env var: APP_STRIPE_SECRET_KEY
// Request: GET ?session_id=cs_xxx      Response: { paid: true | false }

const Stripe = require('stripe');

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};

function reply(statusCode, body) {
  return { statusCode, headers: HEADERS, body: JSON.stringify(body) };
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: HEADERS, body: '' };
  }
  if (event.httpMethod !== 'GET') {
    return reply(405, { error: 'Method not allowed' });
  }

  const sessionId =
    (event.queryStringParameters && event.queryStringParameters.session_id) || '';
  if (!/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    return reply(400, { error: 'Invalid or missing session_id' });
  }

  const stripeSecret = process.env.APP_STRIPE_SECRET_KEY;
  if (!stripeSecret) {
    return reply(500, { error: 'Stripe is not configured on the server' });
  }
  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (!session.metadata || session.metadata.type !== 'ride') {
      return reply(404, { error: 'Not a ride session' });
    }

    return reply(200, {
      paid: session.payment_status === 'paid',
      payment_status: session.payment_status,
      ride_type: session.metadata.ride_type || null
    });
  } catch (err) {
    console.error('ride-payment-status error:', err);
    const notFound = err && (err.statusCode === 404 || err.code === 'resource_missing');
    return reply(notFound ? 404 : 500, {
      error: notFound ? 'Session not found' : 'Stripe error'
    });
  }
};
