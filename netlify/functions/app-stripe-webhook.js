// Stripe -> BagFree app webhook (separate from the website's stripe-webhook.js).
// Creates the ride as soon as Stripe confirms payment, even if the rider has
// closed the app. Optional: the app also creates the ride when it checks status.
//
// Stripe Dashboard (test mode) -> Developers -> Webhooks -> Add endpoint:
//   URL:    https://bagfree.app/.netlify/functions/app-stripe-webhook
//   Events: checkout.session.completed, checkout.session.async_payment_succeeded,
//           payment_intent.succeeded   (the last one is for in-app payments)
// Then put its signing secret (whsec_...) in Netlify as APP_STRIPE_WEBHOOK_SECRET.

const Stripe = require('stripe');
const { env, dbConfigured, ensureRideFromSession, ensureRideFromPaymentIntent } = require('./lib/ride-common');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const { stripe: stripeSecret } = env();
  const webhookSecret = process.env.APP_STRIPE_WEBHOOK_SECRET;
  if (!stripeSecret || !webhookSecret || !dbConfigured()) return { statusCode: 500, body: 'Server not configured' };

  const sig = event.headers['stripe-signature'] || event.headers['Stripe-Signature'];
  if (!sig) return { statusCode: 400, body: 'Missing signature' };

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;

  let stripeEvent;
  try {
    stripeEvent = stripe.webhooks.constructEvent(raw, sig, webhookSecret);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(stripeEvent.type)) {
    const session = stripeEvent.data.object;
    if (session.metadata && session.metadata.type === 'ride') {
      try {
        await ensureRideFromSession(session);
      } catch (e) {
        console.error('app-stripe-webhook could not create ride', e);
        return { statusCode: 500, body: 'Could not create ride' };   // Stripe will retry
      }
    }
  }

  // In-app payments: a PaymentIntent that succeeded and carries our ride metadata.
  // (Hosted-page payments also fire this event, but their intent has no user_id,
  // so ensureRideFromPaymentIntent skips them.)
  if (stripeEvent.type === 'payment_intent.succeeded') {
    const pi = stripeEvent.data.object;
    if (pi.metadata && pi.metadata.type === 'ride') {
      try {
        await ensureRideFromPaymentIntent(pi);
      } catch (e) {
        console.error('app-stripe-webhook could not create ride from payment intent', e);
        return { statusCode: 500, body: 'Could not create ride' };
      }
    }
  }
  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
