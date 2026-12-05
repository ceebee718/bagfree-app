// Review & approval for the BAG Rewards / token program. Header: Authorization: Bearer <sign-in token>
// Who can use it: an admin (app_admins) or a reviewer listed in compliance_reviewers (legal or accounting staff).
// POST {action:'overview'}                          -> role, gates, approvals, audit log, live settings, build status
// POST {action:'decide', gate, decision, note}      -> record approved | rejected | comment
//      legal/accounting reviewers decide their own gate; an admin decides 'management'
// POST {action:'add_reviewer'|'remove_reviewer', email, name, role}   (admin only)
// POST {action:'set_flag', key, value}              (admin only; the database refuses token_link_enabled=true until all three approve)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const GATES = ['legal', 'accounting', 'management'];
const J = { 'Content-Type': 'application/json' };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);

// Plain statement of what exists today, shown to reviewers so nobody approves something that is not there.
const BUILD_STATUS = [
  { item: 'Points ledger: earn on rides and orders, redeem for credit, every change recorded', state: 'live' },
  { item: 'Rewards store: points for physical items, staff fulfils and ships', state: 'live' },
  { item: 'Disclosure that points are promotional and have no cash value', state: 'live' },
  { item: 'Holding points until a ride/order is final, and reversing them on refund', state: 'not built' },
  { item: 'Linking points to a token (conversion, wallet, transfers)', state: 'not built - switched off, blocked until all three approvals' },
  { item: 'Wallet sending page (internal tool, devnet default)', state: 'built - not for customer use before approval' },
  { item: 'Customer identity / sanctions checks for token distribution', state: 'not built' },
];

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };

  const email = String(user.email || '').toLowerCase();
  const isAdmin = (await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length > 0;
  const rev = email ? await get(`compliance_reviewers?email=eq.${encodeURIComponent(email)}&select=email,name,role&limit=1`) : [];
  const reviewer = rev[0] || null;
  if (!isAdmin && !reviewer) return reply(403, { error: 'This account does not have review access.' });
  const role = isAdmin ? 'admin' : reviewer.role;
  const actor = email || user.id;

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const audit = (action, detail) => fetch(`${url}/rest/v1/rewards_audit_log`, { method: 'POST', headers: serviceHeaders(J), body: JSON.stringify({ actor, action, detail }) });

  const liveConfig = async () => {
    const [rules, referral, flags] = await Promise.all([get('points_rules?select=*'), get('referral_settings?select=*'), get('rewards_flags?select=*')]);
    return { points_rules: rules, referral_settings: referral, rewards_flags: flags };
  };

  if (!body.action || body.action === 'overview') {
    const [gateRows, approvals, log, config, reviewers, stats] = await Promise.all([
      fetch(`${url}/rest/v1/rpc/compliance_gate_status`, { method: 'POST', headers: serviceHeaders(J), body: '{}' }).then((r) => (r.ok ? r.json() : [])),
      get('rewards_approvals?select=id,gate,decision,reviewer_email,note,created_at&order=created_at.desc&limit=100'),
      get('rewards_audit_log?select=at,actor,action,detail&order=at.desc&limit=50'),
      liveConfig(),
      isAdmin ? get('compliance_reviewers?select=email,name,role&order=added_at.asc') : Promise.resolve([]),
      get('profiles?select=rewards_points'),
    ]);
    const outstanding = stats.reduce((a, p) => a + (Number(p.rewards_points) || 0), 0);
    return reply(200, {
      role, email, can_decide: isAdmin ? ['management'] : [role], gates: gateRows, approvals, audit: log, config, reviewers,
      totals: { members_with_points: stats.filter((p) => Number(p.rewards_points) > 0).length, outstanding_points: outstanding },
      build_status: BUILD_STATUS,
    });
  }

  if (body.action === 'decide') {
    const gate = String(body.gate || '');
    const decision = String(body.decision || '');
    if (!GATES.includes(gate)) return reply(400, { error: 'Unknown gate.' });
    if (!['approved', 'rejected', 'comment'].includes(decision)) return reply(400, { error: 'Unknown decision.' });
    const allowed = gate === 'management' ? isAdmin : (!isAdmin && reviewer && reviewer.role === gate);
    if (!allowed) return reply(403, { error: gate === 'management' ? 'Only the company admin can sign off for management.' : `Only ${gate} reviewers can sign off for ${gate}.` });
    const note = clean(body.note, 2000);
    if (decision !== 'approved' && !note) return reply(400, { error: 'Please add a note.' });
    const snapshot = await liveConfig();
    const r = await fetch(`${url}/rest/v1/rewards_approvals`, { method: 'POST', headers: serviceHeaders({ ...J, Prefer: 'return=minimal' }),
      body: JSON.stringify({ gate, decision, reviewer_email: actor, note, config_snapshot: snapshot }) });
    if (!r.ok) return reply(500, { error: 'Could not save.' });
    await audit('decision', { gate, decision });
    return reply(200, { ok: true });
  }

  if (!isAdmin) return reply(403, { error: 'Admin only.' });

  if (body.action === 'add_reviewer') {
    const em = clean(body.email, 200).toLowerCase();
    const rl = String(body.role || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em) || !['legal', 'accounting'].includes(rl)) return reply(400, { error: 'Enter an email and a role (legal or accounting).' });
    const r = await fetch(`${url}/rest/v1/compliance_reviewers?on_conflict=email`, { method: 'POST', headers: serviceHeaders({ ...J, Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ email: em, name: clean(body.name, 120), role: rl }) });
    if (!r.ok) return reply(500, { error: 'Could not add.' });
    await audit('reviewer_added', { email: em, role: rl });
    return reply(200, { ok: true });
  }
  if (body.action === 'remove_reviewer') {
    const em = clean(body.email, 200).toLowerCase();
    const r = await fetch(`${url}/rest/v1/compliance_reviewers?email=eq.${encodeURIComponent(em)}`, { method: 'DELETE', headers: serviceHeaders() });
    if (!r.ok) return reply(500, { error: 'Could not remove.' });
    await audit('reviewer_removed', { email: em });
    return reply(200, { ok: true });
  }
  if (body.action === 'set_flag') {
    const key = String(body.key || '');
    if (!['token_link_enabled', 'catalog_enabled'].includes(key) || typeof body.value !== 'boolean') return reply(400, { error: 'Bad flag.' });
    const r = await fetch(`${url}/rest/v1/rewards_flags?key=eq.${key}`, { method: 'PATCH', headers: serviceHeaders({ ...J, Prefer: 'return=representation' }), body: JSON.stringify({ value: body.value }) });
    if (!r.ok) {
      let m = ''; try { m = (await r.json()).message || ''; } catch {}
      return reply(409, { error: /Cannot enable/.test(m) ? m : 'Could not change that setting.' });
    }
    return reply(200, { ok: true });
  }
  return reply(400, { error: 'Unknown action.' });
};
