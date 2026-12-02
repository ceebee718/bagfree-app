// Hotel photo for the picker. GET ?name=places/<id>/photos/<ref>&w=400  (sign-in required)
// The Google key stays here; the app only ever sees the image.
const { preflight, dbConfigured, userFromRequest } = require('./lib/ride-common');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  const key = process.env.APP_GOOGLE_PLACES_KEY;
  const bad = (c) => ({ statusCode: c, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
  if (event.httpMethod !== 'GET' || !dbConfigured() || !key) return bad(404);
  if (!(await userFromRequest(event))) return bad(401);
  const qs = event.queryStringParameters || {};
  const name = String(qs.name || '');
  if (!/^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(name)) return bad(400);
  const w = Math.min(800, Math.max(100, parseInt(qs.w, 10) || 400));
  try {
    const r = await fetch(`https://places.googleapis.com/v1/${name}/media?maxWidthPx=${w}&key=${key}`, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) return bad(404);
    const buf = Buffer.from(await r.arrayBuffer());
    return {
      statusCode: 200, isBase64Encoded: true, body: buf.toString('base64'),
      headers: { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'private, max-age=604800', 'Access-Control-Allow-Origin': '*' },
    };
  } catch { return bad(502); }
};
