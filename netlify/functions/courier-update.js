// netlify/functions/courier-update.js
//
// Courier page -> "here is my GPS position" and/or "move this order forward".
// POST { pin, order_number, latitude?, longitude?, heading?, speed?, status? }
//
// Same environment variables as courier-orders.js.

const crypto = require('crypto');

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const reply = (statusCode, body) => ({ statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) });

// What a courier is allowed to set, with the text shown in the customer's timeline.
const COURIER_STATUSES = {
  pickedUp: 'Picked up by courier',
  outForDelivery: 'Out for delivery',
  arrivedAtDestination: 'Courier has arrived',
  delivered: 'Delivered',
};

function courierForPin(pin) {
  const entries = String(process.env.COURIER_PINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const given = Buffer.from(String(pin || ''));
  let match = null;
  for (const entry of entries) {
    const idx = entry.indexOf(':');
    if (idx < 1) continue;
    const name = entry.slice(0, idx).trim();
    const expected = Buffer.from(entry.slice(idx + 1).trim());
    if (expected.length > 0 && expected.length === given.length && crypto.timingSafeEqual(expected, given)) {
      match = name;
    }
  }
  return match;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });

  // Own variable names on purpose: the website already uses SUPABASE_URL for its
  // own (different) Supabase project. These point at the APP's project.
  const {
    APP_SUPABASE_URL: SUPABASE_URL,
    APP_SUPABASE_SERVICE_ROLE_KEY: SUPABASE_SERVICE_ROLE_KEY,
  } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !process.env.COURIER_PINS) {
    return reply(500, { error: 'Courier tools are not configured on the server.' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'Bad request' }); }

  const courier = courierForPin(body.pin);
  if (!courier) {
    await new Promise((r) => setTimeout(r, 800));
    return reply(401, { error: 'Wrong PIN' });
  }

  const orderNumber = String(body.order_number || '').trim();
  if (!/^BF-[A-Za-z0-9]+$/.test(orderNumber)) return reply(400, { error: 'Bad order number' });

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    // New-style sb_secret_ keys go in apikey only; legacy JWT keys also go in Authorization.
    ...(SUPABASE_SERVICE_ROLE_KEY.startsWith('eyJ')
      ? { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
      : {}),
    'Content-Type': 'application/json',
  };

  try {
    // 1) Status change (also writes the customer's timeline entry).
    const status = body.status;
    if (status !== undefined) {
      if (!COURIER_STATUSES[status]) return reply(400, { error: 'Status not allowed' });
      const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/add_order_event`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          p_order_number: orderNumber,
          p_status: status,
          p_description: COURIER_STATUSES[status],
          p_courier: courier,
        }),
      });
      if (!res.ok) {
        console.error('add_order_event failed', await res.text());
        return reply(502, { error: 'Could not update the order' });
      }
    }

    // 2) Location ping (skipped once delivered — the database also clears it).
    const lat = Number(body.latitude);
    const lng = Number(body.longitude);
    const hasPosition =
      body.latitude !== undefined && Number.isFinite(lat) && Number.isFinite(lng) &&
      Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

    if (hasPosition && status !== 'delivered') {
      const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
      const res = await fetch(`${SUPABASE_URL}/rest/v1/courier_locations?on_conflict=order_number`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          order_number: orderNumber,
          courier_name: courier,
          latitude: lat,
          longitude: lng,
          heading: num(body.heading),
          speed_mps: num(body.speed),
          updated_at: new Date().toISOString(),
        }),
      });
      if (!res.ok) {
        console.error('courier_locations upsert failed', await res.text());
        return reply(502, { error: 'Could not save location' });
      }
    }

    return reply(200, { ok: true, courier });
  } catch (e) {
    console.error('courier-update failed', e);
    return reply(502, { error: 'Update failed' });
  }
};
