// Runs once a day (see netlify.toml). Expires old offers and, the first time it runs in a new
// calendar month, randomly picks that month's gift winners (the database refuses a second draw in
// the same month). Winners get an in-app alert, a push and an email.
const { dbConfigured } = require('./lib/ride-common');
const { runDraw } = require('./lib/gift-draw');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    return { statusCode: 200, body: JSON.stringify(await runDraw()) };
  } catch (e) {
    console.error('gift draw failed', e.message);
    return { statusCode: 500, body: 'failed' };
  }
};
