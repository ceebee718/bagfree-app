// Checkr background checks (https://docs.checkr.com). Netlify env vars:
//   APP_CHECKR_API_KEY  - secret API key (staging key while testing, live key later)
//   APP_CHECKR_ENV      - "staging" while testing; leave unset (or "live") for real checks
//   APP_CHECKR_PACKAGE  - slug of the screening package in your Checkr account (default driver_pro)
// Auth is HTTP Basic: the API key is the username, the password is empty.
const crypto = require('crypto');

const key = () => process.env.APP_CHECKR_API_KEY || '';
const configured = () => !!key();
const base = () => (process.env.APP_CHECKR_ENV === 'staging' ? 'https://api.checkr-staging.com/v1' : 'https://api.checkr.com/v1');
const pkg = () => process.env.APP_CHECKR_PACKAGE || 'driver_pro';

async function call(method, path, body) {
  const res = await fetch(`${base()}${path}`, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${key()}:`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const e = new Error((json && (json.error || json.message)) || `Checkr error ${res.status}`);
    e.status = res.status; e.detail = text.slice(0, 300);
    throw e;
  }
  return json;
}

// Checkr signs the compact JSON body with HMAC-SHA256 using the account's oldest secret API key.
function validSignature(rawBody, header) {
  if (!key() || !header) return false;
  const hex = crypto.createHmac('sha256', key()).update(rawBody).digest('hex');
  const b64 = crypto.createHmac('sha256', key()).update(rawBody).digest('base64');
  const h = String(header).trim();
  const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  return eq(h.toLowerCase(), hex) || eq(h, b64);
}

// Checkr report -> our bg_status
function statusFromReport(r) {
  if (!r) return null;
  if (r.status === 'canceled') return 'canceled';
  if (r.status === 'suspended') return 'suspended';
  if (r.status === 'complete') return r.result === 'clear' ? 'clear' : 'consider';
  return 'pending'; // pending / dispute: still being worked on
}

module.exports = { configured, call, pkg, validSignature, statusFromReport };
