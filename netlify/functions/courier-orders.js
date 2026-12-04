// netlify/functions/courier-orders.js
//
// Courier page -> "which orders can I deliver?"
// POST { pin }  ->  { courier, orders: [...] }
//
// Environment variables (Netlify -> Site settings -> Environment):
//   APP_SUPABASE_URL                 https://hxxthwgshzicllpwrviv.supabase.co  (the APP's project)
//   APP_SUPABASE_SERVICE_ROLE_KEY    its service role key (server only, never in the app)
//   COURIER_PINS                 "Selena:482913,Dana:771204"   (name:pin pairs)
//                                Use 6+ digit PINs, one per courier.

const crypto = require('crypto');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function reply(statusCode, body) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

// Returns the courier's name for a valid PIN, else null (constant-time compare).
function courierForPin(pin) {
  const entries = String(process.env.COURIER_PINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const given = Buffer.from(String(pin || ''));
  let match = null;
  for (const entry of entries) {
    const idx = entry.indexOf(':');
    if (idx < 1) continue;
    const name = entry.slice(0, idx).trim();
    const expected = Buffer.from(entry.slice(idx + 1).trim());
    if (
      expected.length > 0 &&
      expected.length === given.length &&
      crypto.timingSafeEqual(expected, given)
    ) {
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
    // Small delay slows down PIN guessing.
    await new Promise((r) => setTimeout(r, 800));
    return reply(401, { error: 'Wrong PIN' });
  }

  const statuses = 'orderConfirmed,preparingClothing,readyForPickup,pickedUp,outForDelivery,arrivedAtDestination';
  const url =
    `${SUPABASE_URL}/rest/v1/orders` +
    `?status=in.(${statuses})&payment_status=eq.paid` +
    `&select=order_number,status,service_label,location_label,delivery_address,placed_at,delivery_tier,deliver_by` +
    `&order=placed_at.desc&limit=40`;

  try {
    const res = await fetch(url, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        // New-style sb_secret_ keys go in apikey only; legacy JWT keys also go in Authorization.
    ...(SUPABASE_SERVICE_ROLE_KEY.startsWith('eyJ')
      ? { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }
      : {}),
      },
    });
    if (!res.ok) return reply(502, { error: 'Could not load orders' });
    return reply(200, { courier, orders: await res.json() });
  } catch (e) {
    console.error('courier-orders failed', e);
    return reply(502, { error: 'Could not load orders' });
  }
};
