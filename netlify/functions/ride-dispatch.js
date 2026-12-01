// Runs every minute (see netlify.toml): when a driver ignores an offer, move the ride to the
// next closest driver. (Driver apps also nudge this along each time they refresh.)
const { dbConfigured } = require('./lib/ride-common');
const dispatch = require('./lib/dispatch');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const moved = await dispatch.advanceExpired();
    return { statusCode: 200, body: JSON.stringify({ moved }) };
  } catch (e) {
    console.error('ride-dispatch failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
