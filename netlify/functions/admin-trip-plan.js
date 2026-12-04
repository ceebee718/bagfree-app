// Admin: Inclusive+ concierge requests (restaurant reservations etc.). Header: Authorization: Bearer <app sign-in token>
// POST {}                              -> { is_admin, items: [...] }   (open requests first, then confirmed upcoming)
// POST { id, decision: 'confirm', note? }   -> { ok }   tells the traveler it is arranged
// POST { id, decision: 'decline', note? }   -> { ok }   refunds the planning fee and tells the traveler
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const { sendPush } = require('./lib/push');
const plan = require('./lib/trip-plan');

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const a = await fetch(`${url}/rest/v1/app_admins?user_id=eq.${user.id}&select=user_id&limit=1`, { headers: serviceHeaders() });
  if (!(a.ok && (await a.json()).length > 0)) return reply(200, { is_admin: false, items: [] });
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  try {
    if (!body.decision) {
      const since = encodeURIComponent(new Date(Date.now() - 6 * 3600 * 1000).toISOString());
      const rows = await plan.get(`trip_plan_items?kind=eq.concierge&or=(status.eq.requested,and(status.eq.confirmed,scheduled_for.gte.${since}))&select=id,user_id,title,scheduled_for,status,quote_cents,ref,ticket_id,payload,created_at&order=status.desc,scheduled_for.asc&limit=100`);
      const ids = [...new Set(rows.map((r) => r.user_id))];
      const profs = ids.length ? await plan.get(`profiles?id=in.(${ids.join(',')})&select=id,name`) : [];
      const names = new Map(profs.map((p) => [p.id, p.name]));
      return reply(200, { is_admin: true, items: rows.map((r) => ({ ...r, user_id: undefined, traveler: names.get(r.user_id) || null })) });
    }
    const id = String(body.id || '');
    if (!/^[0-9a-f-]{36}$/.test(id)) return reply(400, { error: 'Bad id' });
    const item = (await plan.get(`trip_plan_items?id=eq.${id}&kind=eq.concierge&select=*&limit=1`))[0];
    if (!item) return reply(404, { error: 'Not found.' });
    const note = String(body.note || '').replace(/[<>]/g, ' ').trim().slice(0, 300);
    if (body.decision === 'confirm') {
      const row = (await plan.patchRows('trip_plan_items', `id=eq.${id}&status=eq.requested`, { status: 'confirmed', updated_at: new Date().toISOString() }))[0];
      if (!row) return reply(409, { error: 'This request is no longer waiting.' });
      await sendPush(item.user_id, { title: 'Inclusive+ · confirmed', body: `${item.title} · ${plan.when(item.scheduled_for)}${note ? '. ' + note : ''}`, data: { type: 'trip_plan', item_id: id } }).catch(() => {});
      return reply(200, { ok: true });
    }
    if (body.decision === 'decline') {
      const row = (await plan.patchRows('trip_plan_items', `id=eq.${id}&status=eq.requested`, { status: 'declined', updated_at: new Date().toISOString() }))[0];
      if (!row) return reply(409, { error: 'This request is no longer waiting.' });
      const rf = await plan.refundFee(item);
      await sendPush(item.user_id, { title: 'Inclusive+ · could not arrange', body: `${item.title}: we could not arrange this${note ? ' (' + note + ')' : ''}. Your fee has been refunded.`, data: { type: 'trip_plan', item_id: id } }).catch(() => {});
      return reply(200, { ok: true, refunded: rf.ok });
    }
    return reply(400, { error: 'Unknown decision' });
  } catch (e) {
    console.error('admin-trip-plan failed', e.message);
    return reply(502, { error: 'Something went wrong. Please try again.' });
  }
};
