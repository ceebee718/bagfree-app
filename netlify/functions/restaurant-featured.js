// A partner restaurant buys (or manages) a Featured slot. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'status' }     -> { price_cents, city, slots_left, active, featured_until }
// POST { action: 'subscribe' }  -> { url }   Stripe checkout page for the monthly Featured subscription
// POST { action: 'manage' }     -> { url }   Stripe portal (card, invoices, cancel)
// The Featured flag itself is set only by app-stripe-webhook once Stripe confirms payment.
const Stripe = require('stripe');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');
const featured = require('./lib/featured');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  const { url, stripe: key } = env();
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const r = await fetch(`${url}/rest/v1/restaurants?owner_user_id=eq.${user.id}&select=id,name,status,lat,lng,address,featured_until,featured_city&limit=1`, { headers: serviceHeaders() });
  const mine = r.ok ? (await r.json())[0] : null;
  if (!mine) return reply(404, { error: 'Register your restaurant first.' });
  const active = !!mine.featured_until && new Date(mine.featured_until) > new Date();
  const city = active && mine.featured_city ? mine.featured_city : featured.cityFor(mine);

  try {
    if (body.action === 'status' || !body.action) {
      const [st, left] = await Promise.all([featured.settings(), featured.slotsLeft(city)]);
      return reply(200, { price_cents: st.priceCents, city, slots_left: left, slots_total: st.slots, active, featured_until: mine.featured_until, approved: mine.status === 'approved' });
    }

    if (!key) return reply(500, { error: 'Payments are not configured yet.' });
    const stripe = new Stripe(key, { apiVersion: '2024-06-20' });

    if (body.action === 'manage') {
      const cr = await fetch(`${url}/rest/v1/stripe_customers?user_id=eq.${user.id}&select=customer_id&limit=1`, { headers: serviceHeaders() });
      const row = cr.ok ? (await cr.json())[0] : null;
      if (!row) return reply(404, { error: 'No subscription found.' });
      const s = await stripe.billingPortal.sessions.create({ customer: row.customer_id, return_url: `${process.env.APP_SITE_URL || 'https://bagfree.app'}/dashboard.html` });
      return reply(200, { url: s.url });
    }

    if (body.action === 'subscribe') {
      if (mine.status !== 'approved') return reply(409, { error: 'You can get featured once your restaurant is approved.' });
      if (active) return reply(409, { error: 'You are already featured. Use Manage to change or cancel it.' });
      const [st, left] = await Promise.all([featured.settings(), featured.slotsLeft(city)]);
      if (left < 1) return reply(409, { error: `All featured spots in ${city} are taken right now.` });
      const customer = await customerFor(stripe, user);
      const md = { type: 'restaurant_featured', user_id: user.id, restaurant_id: mine.id, city };
      const site = process.env.APP_SITE_URL || 'https://bagfree.app';
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription', customer,
        line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: st.priceCents, recurring: { interval: 'month' },
          product_data: { name: `BagFree Featured restaurant: ${mine.name}`, description: `Top placement in ${city} on BagFree Food.` } } }],
        metadata: md, subscription_data: { metadata: md },
        success_url: `${site}/dashboard.html?featured=success`, cancel_url: `${site}/restaurants.html?canceled=true`,
      });
      return reply(200, { url: session.url });
    }
    return reply(400, { error: 'Unknown action' });
  } catch (e) {
    console.error('restaurant-featured failed', e);
    const why = String((e && (e.code || e.type || e.name)) || '').replace(/[^A-Za-z0-9_ .-]/g, '').slice(0, 60);
    return reply(502, { error: 'Could not start that right now.' + (why ? ` (${why})` : '') });
  }
};
