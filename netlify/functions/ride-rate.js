// Rider: rate the driver after a ride, and optionally tip.
// POST { action: 'status', ride_number }                    -> { can_rate, rated, stars, tip_cents }
// POST { action: 'rate', ride_number, stars, comment? }     -> { ok }
// POST { action: 'tip', ride_number, tip_cents }            -> { client_secret, publishable_key, customer_id?, ephemeral_key? }  (open Stripe's payment sheet with it)
// Tips go 100% to the driver. Header: Authorization: Bearer <app sign-in token>
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');

const WINDOW_DAYS = 7;
const MIN_TIP = 100, MAX_TIP = 10000;

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const { url } = env();
  const json = { 'Content-Type': 'application/json' };

  const rn = String(body.ride_number || '').slice(0, 40);
  if (!rn) return reply(400, { error: 'Missing ride' });
  const rr = await fetch(`${url}/rest/v1/rides?ride_number=eq.${encodeURIComponent(rn)}&user_id=eq.${user.id}&select=id,status,driver_name,updated_at&limit=1`, { headers: serviceHeaders() });
  const ride = rr.ok ? (await rr.json())[0] : null;
  if (!ride) return reply(404, { error: 'Ride not found.' });
  const recent = Date.now() - new Date(ride.updated_at).getTime() < WINDOW_DAYS * 86400000;
  const eligible = ride.status === 'completed' && !!ride.driver_name && recent;

  const existing = async () => {
    const r = await fetch(`${url}/rest/v1/ride_ratings?ride_id=eq.${ride.id}&select=stars&limit=1`, { headers: serviceHeaders() });
    return r.ok ? (await r.json())[0] || null : null;
  };
  const tipped = async () => {
    const r = await fetch(`${url}/rest/v1/driver_extra_payouts?ride_id=eq.${ride.id}&kind=eq.tip&select=amount_cents&limit=1`, { headers: serviceHeaders() });
    return r.ok ? ((await r.json())[0] || {}).amount_cents || 0 : 0;
  };
  const driverUid = async () => {
    const r = await fetch(`${url}/rest/v1/drivers?name=eq.${encodeURIComponent(ride.driver_name)}&user_id=not.is.null&select=user_id&limit=1`, { headers: serviceHeaders() });
    return r.ok ? ((await r.json())[0] || {}).user_id || null : null;
  };

  if (body.action === 'status') {
    const [ex, tip] = await Promise.all([existing(), tipped()]);
    return reply(200, { can_rate: eligible && !ex, rated: !!ex, stars: ex ? ex.stars : null, tip_cents: tip, can_tip: eligible && tip === 0 });
  }
  if (!eligible) return reply(409, { error: 'This ride can no longer be rated.' });

  if (body.action === 'rate') {
    const stars = Math.round(Number(body.stars));
    if (!(stars >= 1 && stars <= 5)) return reply(400, { error: 'Pick 1 to 5 stars.' });
    const comment = String(body.comment || '').trim().slice(0, 500) || null;
    const uid = await driverUid();
    const ins = await fetch(`${url}/rest/v1/ride_ratings?on_conflict=ride_id`, {
      method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'resolution=ignore-duplicates,return=representation' }),
      body: JSON.stringify({ ride_id: ride.id, user_id: user.id, driver_name: ride.driver_name, driver_user_id: uid, stars, comment }) });
    if (!ins.ok) return reply(502, { error: 'Could not save your rating.' });
    if (!(await ins.json())[0]) return reply(409, { error: 'You already rated this ride.' });
    return reply(200, { ok: true });
  }

  if (body.action === 'tip') {
    const cents = Math.round(Number(body.tip_cents));
    if (!(cents >= MIN_TIP && cents <= MAX_TIP)) return reply(400, { error: 'Tips are $1 to $100.' });
    if (await tipped()) return reply(409, { error: 'You already tipped this driver.' });
    const uid = await driverUid();
    const { stripe: key } = env();
    const publishable = process.env.APP_STRIPE_PUBLISHABLE_KEY;
    if (!uid || !key || !publishable) return reply(500, { error: 'Tips are not available right now.' });
    const stripe = new Stripe(key, { apiVersion: '2024-06-20' });
    let customer = null, ephemeral = null;
    try {
      customer = await customerFor(stripe, user);
      ephemeral = (await stripe.ephemeralKeys.create({ customer }, { apiVersion: '2024-06-20' })).secret;
    } catch (e) { customer = null; ephemeral = null; }
    try {
      const pi = await stripe.paymentIntents.create({
        amount: cents, currency: 'usd', ...(customer ? { customer } : {}), automatic_payment_methods: { enabled: true },
        description: `BagFree tip for ride ${rn}`, statement_descriptor_suffix: 'BAGFREE TIP',
        metadata: { type: 'ride_tip', ride_id: ride.id, ride_number: rn, user_id: user.id, driver_user_id: uid },
      }, { idempotencyKey: `tip-${ride.id}-${cents}-${Math.floor(Date.now() / 600000)}` });
      return reply(200, { client_secret: pi.client_secret, publishable_key: publishable, ...(customer && ephemeral ? { customer_id: customer, ephemeral_key: ephemeral } : {}) });
    } catch (e) {
      console.error('ride-rate tip failed', e.message);
      return reply(502, { error: 'Could not start the tip payment.' });
    }
  }
  return reply(400, { error: 'Unknown action' });
};
