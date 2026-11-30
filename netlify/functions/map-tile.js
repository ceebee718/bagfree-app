// Map tile proxy: GET ?z=&x=&y= -> a Mapbox dark-style raster tile.
// The Mapbox token stays on the server, and Netlify's CDN caches each tile so
// repeat views cost nothing. Used by every map in the app.

exports.handler = async (event) => {
  const token = process.env.APP_MAPBOX_TOKEN || process.env.MAPBOX_TOKEN;
  if (!token) return { statusCode: 500, body: 'Maps are not configured' };
  const q = event.queryStringParameters || {};
  const z = Number(q.z), x = Number(q.x), y = Number(q.y);
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 20 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) {
    return { statusCode: 400, body: 'Bad tile' };
  }
  const url = `https://api.mapbox.com/styles/v1/mapbox/dark-v11/tiles/256/${z}/${x}/${y}@2x?access_token=${encodeURIComponent(token)}`;
  try {
    const res = await fetch(url);
    if (!res.ok) return { statusCode: res.status === 404 ? 404 : 502, body: 'Tile error' };
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      statusCode: 200,
      headers: {
        'Content-Type': res.headers.get('content-type') || 'image/png',
        'Cache-Control': 'public, max-age=604800',
        'Netlify-CDN-Cache-Control': 'public, max-age=604800, durable',
        'Access-Control-Allow-Origin': '*',
      },
      body: buf.toString('base64'),
      isBase64Encoded: true,
    };
  } catch (e) {
    return { statusCode: 502, body: 'Tile fetch failed' };
  }
};
