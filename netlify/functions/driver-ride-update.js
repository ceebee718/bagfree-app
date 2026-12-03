// Driver page: accept a ride, move it along, and report the driver's position.
// POST { pin | Bearer sign-in, ride_number, action?, latitude?, longitude?, heading?, speed? }
//   action: accept | arriving | pickedUp | inProgress | stopDone | completed | release
// Only the driver who accepted a ride can change it. Each status change
// notifies the customer (database trigger) and updates their tracking screen.

const { reply, preflight, env, dbConfigured, serviceHeaders, driverFromRequest, rideAllowsDriver } = require('./lib/ride-common');
const { notifyRide } = require('./lib/push');

// action -> the statuses it may start from
const FROM = {
  arriving: ['driverAssigned'],
  pickedUp: ['arriving'],
  inProgress: ['arriving', 'pickedUp'],
  completed: ['inProgress'],
};
const ACTIVE = '(driverAssigned,arriving,pickedUp,inProgress)';

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Driver tools are not configured on the server.' });

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const driver = await driverFromRequest(event, body);
  if (!driver) {
    await new Promise((r) => setTimeout(r, 800));
    return reply(401, { error: body.pin ? 'Wrong PIN' : 'This account is not set up as a driver.' });
  }

  const rideNumber = String(body.ride_number || '').trim();
  if (!/^RD-[A-Za-z0-9]+$/.test(rideNumber)) return reply(400, { error: 'Bad ride number' });

  const { url } = env();
  const json = { 'Content-Type': 'application/json' };
  const rn = encodeURIComponent(rideNumber);
  const me = encodeURIComponent(driver);

  try {
    const action = body.action;

    if (action === 'accept') {
      // Vehicle details from the drivers table (optional).
      let d = {};
      const dr = await fetch(`${url}/rest/v1/drivers?name=ilike.${encodeURIComponent(driver)}&active=eq.true&select=vehicle,plate,phone,gender,women_riders_only&limit=1`,
        { headers: serviceHeaders() });
      if (dr.ok) { const rows = await dr.json(); d = rows[0] || {}; }

      // Women-only rules are enforced here too, so a ride can't be taken by calling the server directly.
      const rr = await fetch(`${url}/rest/v1/rides?ride_number=eq.${rn}&select=women_only,rider_is_woman&limit=1`, { headers: serviceHeaders() });
      const ride0 = rr.ok ? (await rr.json())[0] : null;
      if (ride0 && !rideAllowsDriver(ride0, d)) return reply(403, { error: 'This ride is not available to your account.' });

      // Only succeeds while nobody else has taken it.
      const res = await fetch(`${url}/rest/v1/rides?ride_number=eq.${rn}&status=eq.requested&or=(offer_all.eq.true,offered_to.eq.${me},offered_to.is.null)`, {
        method: 'PATCH',
        headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
        body: JSON.stringify({
          status: 'driverAssigned',
          offered_to: null, offer_expires_at: null,
          driver_name: driver,
          driver_vehicle: d.vehicle || null,
          driver_plate: d.plate || null,
          driver_phone: d.phone || null,
        }),
      });
      if (!res.ok) { console.error('accept failed', await res.text()); return reply(502, { error: 'Could not accept the ride' }); }
      const rows = await res.json();
      if (!rows.length) return reply(409, { error: 'That ride was already taken or cancelled.' });
      await notifyRide(rows[0], 'driverAssigned');
      return reply(200, { ok: true, status: 'driverAssigned' });
    }

    if (action === 'decline') {
      // Passing on an offer: it moves straight to the next driver.
      const res = await fetch(`${url}/rest/v1/rides?ride_number=eq.${rn}&status=eq.requested&offered_to=eq.${me}`, {
        method: 'PATCH', headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
        body: JSON.stringify({ offered_to: null, offer_expires_at: null }) });
      const rows = res.ok ? await res.json() : [];
      if (rows[0]) await require('./lib/dispatch').offerNext(rows[0]);
      return reply(200, { ok: true });
    }

    if (action === 'release') {
      // The driver can't make it: put the ride back in the queue for others.
      const res = await fetch(
        `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=in.(driverAssigned,arriving)`, {
          method: 'PATCH',
          headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
          body: JSON.stringify({ status: 'requested', driver_name: null, driver_vehicle: null, driver_plate: null, driver_phone: null, offered_to: null, offer_expires_at: null, offer_all: false }),
        });
      if (!res.ok) { console.error('release failed', await res.text()); return reply(502, { error: 'Could not release the ride' }); }
      const rows = await res.json();
      if (!rows.length) return reply(409, { error: 'You can only release a ride before pickup.' });
      await fetch(`${url}/rest/v1/driver_ride_events`, { method: 'POST', headers: serviceHeaders({ ...json, Prefer: 'return=minimal' }), body: JSON.stringify({ driver_name: driver, ride_id: rows[0].id, kind: 'release' }) }).catch(() => {});
      await fetch(`${url}/rest/v1/courier_locations?order_number=eq.${rn}`, { method: 'DELETE', headers: serviceHeaders() });
      await notifyRide({ ...rows[0] }, 'requested');
      await require('./lib/dispatch').offerNext(rows[0]);   // next closest driver (not this one again)
      return reply(200, { ok: true, status: 'requested' });
    }

    if (action === 'stopDone') {
      // Marks the next stop as done (only while the trip is under way).
      const cur = await fetch(
        `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=eq.inProgress&select=stops,stop_index`,
        { headers: serviceHeaders() });
      const rows = cur.ok ? await cur.json() : [];
      const r0 = rows[0];
      if (!r0 || r0.stop_index >= (r0.stops || []).length) return reply(409, { error: 'There is no stop left to complete.' });
      // Matching on the old stop_index makes a double tap harmless.
      const res = await fetch(
        `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=eq.inProgress&stop_index=eq.${r0.stop_index}`, {
          method: 'PATCH',
          headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
          body: JSON.stringify({ stop_index: r0.stop_index + 1 }),
        });
      if (!res.ok) { console.error('stopDone failed', await res.text()); return reply(502, { error: 'Could not update the ride' }); }
      const upd = await res.json();
      if (!upd.length) return reply(409, { error: 'Already marked. Refresh and try again.' });
      await notifyRide(upd[0], 'stopDone');
      return reply(200, { ok: true, status: 'inProgress', stop_index: r0.stop_index + 1 });
    }

    if (action !== undefined) {
      if (action === 'completed') {
        const cur = await fetch(
          `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=eq.inProgress&select=stops,stop_index`,
          { headers: serviceHeaders() });
        const rows = cur.ok ? await cur.json() : [];
        if (rows[0] && rows[0].stop_index < (rows[0].stops || []).length) {
          return reply(409, { error: 'Finish every stop before completing the ride.' });
        }
      }
      if (!FROM[action]) return reply(400, { error: 'Action not allowed' });
      // At pickup, if the driver has a camera link, the ride gets its OWN random camera token.
      // Riders and their family only ever get a BagFree link containing that token (it works
      // only while this ride is under way); the driver's real link is never given to the rider.
      const change = { status: action };
      if (action === 'pickedUp' || action === 'inProgress') {
        const dr = await fetch(`${url}/rest/v1/drivers?name=eq.${me}&select=camera_url&limit=1`, { headers: serviceHeaders() });
        const cam = dr.ok ? ((await dr.json())[0] || {}).camera_url : null;
        if (cam) {
          const cr = await fetch(`${url}/rest/v1/rides?ride_number=eq.${rn}&select=cam_token&limit=1`, { headers: serviceHeaders() });
          const have = cr.ok ? ((await cr.json())[0] || {}).cam_token : null;
          // Keep the same token from pickup to the end, so a link already sent to family keeps working.
          change.cam_token = have || require('crypto').randomBytes(18).toString('base64url');
        }
      }
      const res = await fetch(
        `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=in.(${FROM[action].join(',')})`, {
          method: 'PATCH',
          headers: serviceHeaders({ ...json, Prefer: 'return=representation' }),
          body: JSON.stringify(change),
        });
      if (!res.ok) { console.error('status change failed', await res.text()); return reply(502, { error: 'Could not update the ride' }); }
      const rows = await res.json();
      if (!rows.length) return reply(409, { error: 'The ride is not in the right step for that. Refresh and try again.' });
      await notifyRide(rows[0], action);
      if (action === 'completed') {
        await require('./lib/points').awardRidePoints(rows[0]);
        await require('./lib/bg-check').maybeRefundFee(rows[0]);
        await require('./lib/payouts').onRideCompleted(rows[0]);
      }
    }

    // Position ping (only for this driver's active ride).
    const lat = Number(body.latitude), lng = Number(body.longitude);
    if (body.latitude !== undefined && Number.isFinite(lat) && Number.isFinite(lng) &&
        Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && action !== 'completed') {
      const chk = await fetch(
        `${url}/rest/v1/rides?ride_number=eq.${rn}&driver_name=eq.${me}&status=in.${ACTIVE}&select=id`,
        { headers: serviceHeaders() });
      const mine = chk.ok ? await chk.json() : [];
      if (!mine.length) return reply(409, { error: 'This is not your active ride.' });
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      const res = await fetch(`${url}/rest/v1/courier_locations?on_conflict=order_number`, {
        method: 'POST',
        headers: serviceHeaders({ ...json, Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({
          order_number: rideNumber, courier_name: driver, latitude: lat, longitude: lng,
          heading: num(body.heading), speed_mps: num(body.speed), updated_at: new Date().toISOString(),
        }),
      });
      if (!res.ok) { console.error('location upsert failed', await res.text()); return reply(502, { error: 'Could not save location' }); }
    }

    return reply(200, { ok: true, status: action || null });
  } catch (e) {
    console.error('driver-ride-update failed', e);
    return reply(502, { error: 'Update failed' });
  }
};
