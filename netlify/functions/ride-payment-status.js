// Tells the app whether a ride's payment went through — and, once it has,
// creates the ride (exactly once) and returns its id.
//
// GET ?session_id=cs_xxx  (or ?payment_intent_id=pi_xxx for in-app payments)
//          Header: Authorization: Bearer <app sign-in token>
// -> { paid: false } or { paid: true, ride_id, ride_number }
//
// Only the person who started the payment can ask about it.

const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, userFromRequest, ensureRideFromSession, ensureRideFromPaymentIntent } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'GET') return reply(405, { error: 'Method not allowed' });

  const { stripe: stripeSecret } = env();
  if (!stripeSecret || !dbConfigured()) return reply(500, { error: 'Ride payments are not configured on the server' });

  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });

  const qs = event.queryStringParameters || {};
  const piId = qs.payment_intent_id || '';
  const sessionId = qs.session_id || '';
  const isPi = !!piId;
  if (isPi ? !/^pi_[a-zA-Z0-9_]+$/.test(piId) : !/^cs_[a-zA-Z0-9_]+$/.test(sessionId)) {
    return reply(400, { error: 'Invalid or missing payment id' });
  }

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  try {
    if (isPi) {
      const pi = await stripe.paymentIntents.retrieve(piId);
      const md = pi.metadata || {};
      if (md.type !== 'ride' || md.user_id !== user.id) return reply(404, { error: 'Payment not found' });
      if (pi.status !== 'succeeded') return reply(200, { paid: false, payment_status: pi.status });
      const ride = await ensureRideFromPaymentIntent(pi);
      if (!ride) return reply(200, { paid: false });
      return reply(200, { paid: true, ride_id: ride.id, ride_number: ride.ride_number });
    }
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const md = session.metadata || {};
    if (md.type !== 'ride' || md.user_id !== user.id) return reply(404, { error: 'Session not found' });

    if (session.payment_status !== 'paid') return reply(200, { paid: false, payment_status: session.payment_status });

    const ride = await ensureRideFromSession(session);
    if (!ride) return reply(200, { paid: false });
    return reply(200, { paid: true, ride_id: ride.id, ride_number: ride.ride_number });
  } catch (err) {
    console.error('ride-payment-status error:', err);
    const notFound = err && (err.statusCode === 404 || err.code === 'resource_missing');
    return reply(notFound ? 404 : 500, { error: notFound ? 'Session not found' : 'Could not check the payment' });
  }
};
