// Customer: pre-plan rides and food for a trip. Header: Authorization: Bearer <app sign-in token>
// POST { action: 'list', trip_id? }                                  -> { items: [...] }
// POST { action: 'add_ride', preview?, trip_id?, scheduled_for, ride_type, pickup:{label,lat,lng}, dropoff:{label,lat,lng}, stops?, women_only? }
// POST { action: 'add_food', preview?, trip_id?, scheduled_for, restaurant_id, items:[{id,qty}], delivery:{label,lat,lng,hotel:true}, note? }
//      preview:true -> { quote_cents, ... } only, nothing saved.   otherwise -> { item }
// POST { action: 'cancel', id }                                      -> { ok, fee_cents, refunded_cents }
// Nothing is charged when planning (a saved card is required). See lib/trip-plan.js for the release and cancel rules.
const { reply, preflight, dbConfigured, userFromRequest, point, quote, memberPerks, parseStops, serviceHeaders, env } = require('./lib/ride-common');
const { customerFor } = require('./lib/membership-stripe');
const food = require('./lib/food');
const plan = require('./lib/trip-plan');

const UUID = /^[0-9a-f-]{36}$/;
const RIDE_TYPES = ['economy', 'comfort', 'xl'];
const PUBLIC = 'id,trip_id,kind,title,scheduled_for,release_at,quote_cents,status,fee_cents,fail_reason,ref,payload,ticket_id,created_at';
const SERVICES = { restaurant: 'Restaurant reservation', spa: 'Spa or massage', grooming: 'Haircut or grooming', other: 'Custom request' };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, ' ').trim().slice(0, n);

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }
  const action = String(body.action || 'list');
  const { url } = env();
  const tripId = body.trip_id ? String(body.trip_id).slice(0, 64) : null;

  try {
    if (action === 'list') {
      const filter = tripId ? `&trip_id=eq.${encodeURIComponent(tripId)}` : '';
      const items = await plan.get(`trip_plan_items?user_id=eq.${user.id}${filter}&status=neq.cancelled&select=${PUBLIC}&order=scheduled_for.asc&limit=200`);
      return reply(200, { items, free_cancel_minutes: plan.FREE_CANCEL_MIN, late_ride_fee_cents: plan.lateRideFee(), concierge_fee_cents: plan.conciergeFee(), concierge_premium_fee_cents: plan.conciergeFee('premium'), concierge_plus_fee_cents: plan.conciergeFee('plus') });
    }

    if (action === 'cancel') {
      const id = String(body.id || '');
      if (!UUID.test(id)) return reply(400, { error: 'Bad id' });
      const item = (await plan.get(`trip_plan_items?id=eq.${id}&user_id=eq.${user.id}&select=*&limit=1`))[0];
      if (!item) return reply(404, { error: 'Not found.' });
      const out = await plan.cancel(item);
      return out.ok ? reply(200, out) : reply(409, { error: out.error });
    }

    if (action === 'add_concierge') {
      const tier = plan.CONCIERGE_TIERS.includes(body.tier) ? body.tier : 'standard';
      const service = tier === 'standard' ? 'restaurant' : String(body.service || 'restaurant');
      if (!SERVICES[service]) return reply(400, { error: 'Pick a service.' });
      // Premium Plus includes a phone call: we need a number to ring.
      const phone = tier === 'plus' ? String(body.phone || '').replace(/[^0-9+]/g, '') : '';
      if (tier === 'plus' && !/^\+?[0-9]{7,15}$/.test(phone)) return reply(400, { error: 'Enter the phone number your concierge should call.' });
      const w = plan.parseConciergeWhen(body.scheduled_for);
      if (w.error) return reply(400, { error: w.error });
      const what = clean(body.what, 120);
      if (what.length < 2) return reply(400, { error: service === 'restaurant' ? 'Tell us which restaurant, or the kind of food you want.' : 'Tell us what you would like arranged.' });
      const party = Math.round(Number(body.party_size) || 1);
      if (!(party >= 1 && party <= 20)) return reply(400, { error: 'Party size is 1 to 20.' });
      const notes = clean(body.notes, 500);
      const fee = plan.conciergeFee(tier);
      if (body.preview === true) return reply(200, { quote_cents: fee, title: SERVICES[service] });

      const open = await plan.get(`trip_plan_items?user_id=eq.${user.id}&kind=eq.concierge&status=eq.requested&select=id&limit=11`);
      if (open.length >= 10) return reply(409, { error: 'You have several requests waiting. Your concierge will be in touch soon.' });
      const stripe = plan.stripeClient();
      if (!stripe) return reply(500, { error: 'Payments are not configured on the server' });
      // Create the item first (so a retry cannot double-charge), then charge the planning fee.
      const payload = { tier, service, what, party_size: party, notes, ...(phone ? { call_phone: phone } : {}) };
      const TIER_NAME = { standard: 'Concierge', premium: 'Premium concierge', plus: 'Premium Plus concierge' }[tier];
      const title = `${SERVICES[service]}: ${what}`.slice(0, 120);
      const ins = await fetch(`${url}/rest/v1/trip_plan_items`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify({ user_id: user.id, trip_id: tripId, kind: 'concierge', title, scheduled_for: w.date.toISOString(), release_at: new Date().toISOString(), payload, quote_cents: fee, status: 'failed', fail_reason: 'unpaid' }) });
      if (!ins.ok) throw new Error('insert ' + ins.status + ' ' + (await ins.text()));
      const item = (await ins.json())[0];
      let pi;
      try {
        pi = await plan.charge(stripe, user, fee, `Valet by Nuor ${TIER_NAME.toLowerCase()} fee: ${title}`, { type: 'concierge_fee', user_id: user.id, plan_item_id: item.id }, `concierge-fee-${item.id}`, 'BAGFREE CONCIERGE');
        if (pi.status !== 'succeeded') throw Object.assign(new Error('payment ' + pi.status), { code: 'card_failed' });
      } catch (e) {
        await plan.patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'cancelled' });
        if (e.code === 'no_card') return reply(409, { error: 'Add a card first. The concierge fee is charged when you send the request.', code: 'no_card' });
        return reply(402, { error: 'We could not charge your card. Please check it and try again.' });
      }
      // Open a support chat so the concierge and the traveler can talk about it.
      const when = plan.when(w.date.toISOString());
      const perks = tier === 'standard' ? '' : '\n' + [
        `*** ${TIER_NAME.toUpperCase()} (paid ${(fee / 100).toFixed(0)} USD) ***`,
        'Priority: reply within 1 hour.',
        'Come back with 2-3 vetted options, not just one.',
        'Check in the day before and handle any changes.',
        ...(tier === 'plus' ? [`PHONE CALL INCLUDED: call the guest on ${phone} to talk it through.`] : []),
      ].join('\n');
      const first = `${tier === 'standard' ? 'Inclusive+ concierge request' : TIER_NAME + ' request'}: ${SERVICES[service]}\n${what}\nFor ${party} · ${when}${notes ? '\nNotes: ' + notes : ''}${perks}`;
      const prof = (await plan.get(`profiles?id=eq.${user.id}&select=name&limit=1`))[0];
      const tr = await fetch(`${url}/rest/v1/support_tickets`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }),
        body: JSON.stringify({ user_id: user.id, user_name: (prof && prof.name) || null, user_email: user.email || null, category: 'other', ref: 'INC-' + item.id.slice(0, 6).toUpperCase(), subject: `${tier === 'standard' ? 'Inclusive+' : tier === 'plus' ? 'PREMIUM PLUS' : 'PREMIUM'} ${title}`.slice(0, 80) }) });
      const ticket = tr.ok ? (await tr.json())[0] : null;
      if (ticket) {
        await fetch(`${url}/rest/v1/support_messages`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify({ ticket_id: ticket.id, sender: 'user', body: first }) });
        await require('./lib/support-notify').notifyAdmins(ticket, first, true);
      }
      const row = (await plan.patchRows('trip_plan_items', `id=eq.${item.id}`, { status: 'requested', fail_reason: null, fee_pi: pi.id, ref: ticket ? ticket.ticket_number : null, ticket_id: ticket ? ticket.id : null }))[0];
      return reply(200, { item: Object.fromEntries(PUBLIC.split(',').map((k) => [k, row[k]])) });
    }

    if (action !== 'add_ride' && action !== 'add_food') return reply(400, { error: 'Unknown action' });
    const w = plan.parseWhen(body.scheduled_for);
    if (w.error) return reply(400, { error: w.error });
    const preview = body.preview === true;

    // A saved card is needed to hold the plan (it is charged when the plan is released).
    if (!preview) {
      const stripe = plan.stripeClient();
      if (!stripe) return reply(500, { error: 'Payments are not configured on the server' });
      const customer = await customerFor(stripe, user);
      if (!(await plan.cardFor(stripe, customer))) return reply(409, { error: 'Add a card first. It is only charged when your plan is booked.', code: 'no_card' });
    }

    let title, payload, cents;
    if (action === 'add_ride') {
      const rideType = String(body.ride_type || '').toLowerCase();
      if (!RIDE_TYPES.includes(rideType)) return reply(400, { error: 'Invalid ride type' });
      const from = point(body.pickup), to = point(body.dropoff);
      const pl = String((body.pickup && body.pickup.label) || '').trim().slice(0, 200);
      const dl = String((body.dropoff && body.dropoff.label) || '').trim().slice(0, 200);
      if (!from || !to || !pl || !dl) return reply(400, { error: 'Pick a pickup and a destination from the suggestions.' });
      const stops = parseStops(body.stops);
      if (!stops) return reply(400, { error: 'Up to 3 stops, each picked from the suggestions.' });
      let womenOnly = false;
      if (body.women_only === true) {
        const pr = await plan.get(`profiles?id=eq.${user.id}&select=gender&limit=1`);
        if (!pr[0] || pr[0].gender !== 'woman') return reply(403, { error: 'Women-only rides are available to riders who have confirmed it in Account > Ride preferences.' });
        womenOnly = true;
      }
      let q;
      try { q = await quote(from, to, stops, (await memberPerks(user.id)).discount_pct); }
      catch (e) {
        if (['NO_ROUTE', 'TOO_LONG'].includes(e.code)) return reply(422, { error: e.message });
        return reply(502, { error: 'Could not price this trip right now.' });
      }
      cents = q.fares[rideType];
      if (!Number.isInteger(cents) || cents < 50) return reply(500, { error: 'Pricing is not set up for this ride type' });
      title = `Ride to ${dl.split(',')[0]}`;
      payload = { ride_type: rideType, pickup: { label: pl, lat: from.lat, lng: from.lng }, dropoff: { label: dl, lat: to.lat, lng: to.lng }, stops, women_only: womenOnly };
    } else {
      const rid = String(body.restaurant_id || '').replace(/^bf_/, '');
      if (!UUID.test(rid)) return reply(400, { error: 'Pick a restaurant.' });
      const d = body.delivery || {};
      const dest = { lat: Number(d.lat), lng: Number(d.lng) };
      const label = ('Hotel: ' + String(d.label || '').trim()).slice(0, 200);
      if (d.hotel !== true) return reply(422, { error: 'Valet by Nuor delivers to hotels only. Choose your hotel and room.' });
      if (!Number.isFinite(dest.lat) || !Number.isFinite(dest.lng) || label === 'Hotel: ') return reply(400, { error: 'Enter where to deliver.' });
      const atHotel = await require('./lib/hotel-check').isNearHotel(dest.lat, dest.lng);
      if (atHotel === false) return reply(422, { error: 'That location is not a hotel. Valet by Nuor delivers to hotels only.' });
      if (atHotel === null) return reply(503, { error: 'We could not confirm the hotel right now. Please try again in a moment.' });
      const want = new Map();
      for (const l of (Array.isArray(body.items) ? body.items.slice(0, 40) : [])) {
        const id = String(l && l.id || ''); const q = Math.round(Number(l && l.qty));
        if (!UUID.test(id) || !(q >= 1 && q <= 20)) return reply(400, { error: 'Something in your cart is not valid.' });
        want.set(id, (want.get(id) || 0) + q);
      }
      if (!want.size) return reply(400, { error: 'Your cart is empty.' });
      const [s, rest, menu] = await Promise.all([
        food.settings(),
        plan.get(`restaurants?id=eq.${rid}&select=id,name,status,lat,lng,delivery_radius_km,owner_user_id&limit=1`),
        plan.get(`menu_items?restaurant_id=eq.${rid}&id=in.(${[...want.keys()].join(',')})&select=id,name,price_cents,available`),
      ]);
      const r = rest[0];
      if (!r || r.status !== 'approved') return reply(404, { error: 'That restaurant is not available.' });
      if (r.owner_user_id === user.id) return reply(409, { error: 'You cannot order from your own restaurant.' });
      const dist = food.km({ lat: r.lat, lng: r.lng }, dest) * 1.3;
      if (dist > Number(r.delivery_radius_km)) return reply(422, { error: `${r.name} does not deliver that far.` });
      const byId = new Map(menu.map((i) => [i.id, i]));
      let subtotal = 0; const lines = [];
      for (const [id, qty] of want) {
        const it = byId.get(id);
        if (!it || !it.available) return reply(409, { error: 'An item in your cart is no longer available. Please update your cart.' });
        subtotal += it.price_cents * qty; lines.push({ id, qty, name: it.name });
      }
      if (subtotal < s.min_order_cents) return reply(422, { error: `The minimum order is $${(s.min_order_cents / 100).toFixed(2)}.` });
      const p = food.price(s, subtotal, dist, (await memberPerks(user.id)).discount_pct, true);
      cents = p.total_cents;
      title = `${r.name} delivery`;
      payload = { restaurant_id: rid, restaurant_name: r.name, items: lines, delivery: { label, lat: dest.lat, lng: dest.lng }, note: String(body.note || '').trim().slice(0, 200) };
    }

    if (preview) return reply(200, { quote_cents: cents, title, late_fee_cents: action === 'add_ride' ? Math.min(plan.lateRideFee(), cents) : null });

    const kind = action === 'add_ride' ? 'ride' : 'food';
    const open = await plan.get(`trip_plan_items?user_id=eq.${user.id}&status=in.(planned,released)&select=id&limit=60`);
    if (open.length >= 50) return reply(409, { error: 'You have a lot of plans going. Cancel or finish some before adding more.' });
    const row = {
      user_id: user.id, trip_id: tripId, kind, title, scheduled_for: w.date.toISOString(), release_at: plan.releaseAt(kind, w.date).toISOString(),
      payload, quote_cents: cents,
    };
    const res = await fetch(`${url}/rest/v1/trip_plan_items`, { method: 'POST', headers: serviceHeaders({ 'Content-Type': 'application/json', Prefer: 'return=representation' }), body: JSON.stringify(row) });
    if (!res.ok) throw new Error('insert ' + res.status + ' ' + (await res.text()));
    const item = (await res.json())[0];
    return reply(200, { item: Object.fromEntries(PUBLIC.split(',').map((k) => [k, item[k]])) });
  } catch (e) {
    console.error('trip-plan failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
