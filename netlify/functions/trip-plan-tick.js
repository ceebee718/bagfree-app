// Runs every minute (see netlify.toml): books planned rides/food when their time comes, and sends the 1-hour reminders.
const { dbConfigured } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const plan = require('./lib/trip-plan');

exports.handler = async () => {
  if (!dbConfigured()) return { statusCode: 500, body: 'not configured' };
  try {
    const now = new Date();
    const iso = encodeURIComponent(now.toISOString());
    // 1) Release what is due (and retry card failures every 10 minutes).
    const due = await plan.get(`trip_plan_items?status=eq.planned&release_at=lte.${iso}&or=(next_attempt_at.is.null,next_attempt_at.lte.${iso})&select=*&order=release_at.asc&limit=25`);
    const out = { released: 0, failed: 0, retry: 0 };
    for (const it of due) {
      const r = await plan.release(it);
      if (r === 'released') out.released++; else if (r === 'failed') out.failed++; else if (r === 'retry') out.retry++;
    }
    // 2) Reminders: 1 hour before (only for plans that are still on).
    const soon = encodeURIComponent(new Date(now.getTime() + 60 * 60000).toISOString());
    const rem = await plan.get(`trip_plan_items?status=in.(planned,released,confirmed)&reminded_at=is.null&scheduled_for=lte.${soon}&scheduled_for=gt.${iso}&select=id,user_id,kind,title,scheduled_for,status&limit=100`);
    let reminded = 0;
    for (const it of rem) {
      const claimed = await plan.patchRows('trip_plan_items', `id=eq.${it.id}&reminded_at=is.null`, { reminded_at: now.toISOString() });
      if (!claimed.length) continue;
      const t = new Date(it.scheduled_for).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
      const body = it.kind === 'concierge'
        ? `Your arrangement is at ${t}. Message your concierge if anything changes.`
        : it.kind === 'ride'
        ? `Your Valet by Nuor pickup is at ${t}. Free cancel ends 30 minutes before.`
        : `Your food delivery is set for ${t}. Free cancel ends 30 minutes before.`;
      await sendPush(it.user_id, { title: 'Inclusive+ · coming up in 1 hour', body: `${it.title}. ${body}`, data: { type: 'trip_plan', item_id: it.id } }).catch(() => {});
      reminded++;
    }
    return { statusCode: 200, body: JSON.stringify({ ...out, reminded }) };
  } catch (e) {
    console.error('trip-plan-tick failed', e);
    return { statusCode: 500, body: 'failed' };
  }
};
