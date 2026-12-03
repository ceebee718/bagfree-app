// Starts an IN-APP payment for ONE ride (Stripe payment sheet in the app).
//
// Same rules as create-ride-checkout.js: the app sends only places and a ride
// type, the price is worked out HERE, and the ride is created only after Stripe
// confirms the money (ride-payment-status.js or app-stripe-webhook.js).
//
// POST { ride_type, pickup: {label,lat,lng}, dropoff: {label,lat,lng} }
// Header: Authorization: Bearer <app sign-in token>
// -> { customer_id?, ephemeral_key? (saved cards), client_secret, payment_intent_id, publishable_key, fare_cents, distance_m, duration_s }
//
// Env: APP_STRIPE_SECRET_KEY, APP_STRIPE_PUBLISHABLE_KEY (pk_live_... / pk_test_...)

const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest, point, quote, memberPerks, parseStops, encodeStops, parseSchedule } = require('./lib/ride-common');

// The rider's Stripe customer (so the payment sheet can remember their cards).
// Best-effort: if anything fails the ride can still be paid with a new card.
async function customerFor(stripe, user) {
  const { url } = env();
  const read = async () => {
    const r = await fetch(`${url}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=customer_id`, { headers: serviceHeaders() });
    const rows = r.ok ? await r.json() : [];
    return rows[0] ? rows[0].customer_id : null;
  };
  let id = await read();
  if (id) return id;
  const c = await stripe.customers.create({ ...(user.email ? { email: user.email } : {}), metadata: { user_id: user.id } });
  // Two taps at once: the first row wins, everyone uses that one.
  await fetch(`${url}/rest/v1/stripe_customers?on_conflict=user_id`, {
    method: 'POST',
    headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
    body: JSON.stringify({ user_id: user.id, customer_id: c.id }),
  });
  return (await read()) || c.id;
}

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
    console.error('create-ride-payment-intent quote failed', e);
    return reply(502, { error: 'Could not price this trip right now.' });
  }
  const fare = q.fares[rideType];
  if (!Number.isInteger(fare) || fare < 50) return reply(500, { error: 'Pricing is not set up for this ride type' });

  const stripe = new Stripe(stripeSecret, { apiVersion: '2024-06-20' });
  let customer = null, ephemeralKey = null;
  try {
    customer = await customerFor(stripe, user);
    const key = await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' });
    ephemeralKey = key.secret;
  } catch (e) {
    // Saved cards are a nicety; never block a booking over them.
    console.error('saved-card setup skipped:', e.message);
    customer = null; ephemeralKey = null;
  }
  try {
    const pi = await stripe.paymentIntents.create({
      amount: fare,
      ...(customer ? { customer } : {}),
      currency: 'usd',
      automatic_payment_methods: { enabled: true },
      ...(user.email ? { receipt_email: user.email } : {}),
      description: `Valet by Nuor ride (${rideType}): ${pickupLabel} -> ${dropoffLabel}${stops.length ? ` (+${stops.length} stop${stops.length > 1 ? 's' : ''})` : ''}`.slice(0, 300),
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
        ...(stops.length ? { stops: encodeStops(stops) } : {}),
        ...(sched.date ? { scheduled_for: sched.date.toISOString() } : {}),
        ...(womenOnly ? { women_only: '1' } : {}),
        source: 'mobile_app_sheet',
      },
    });
    return reply(200, {
      client_secret: pi.client_secret,
      payment_intent_id: pi.id,
      publishable_key: publishable,
      ...(customer && ephemeralKey ? { customer_id: customer, ephemeral_key: ephemeralKey } : {}),
      fare_cents: fare, distance_m: q.distance_m, duration_s: q.duration_s,
    });
  } catch (err) {
    console.error('create-ride-payment-intent failed:', err);
    return reply(500, { error: 'Failed to start the payment', detail: err.message || String(err) });
  }
};
