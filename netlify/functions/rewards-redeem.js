// BAG Rewards: turn points into a single-use discount code for the Valet by Nuor store (Shopify).
// POST {}              -> { enabled, balance, options:[{points,cents}], history:[...], store_url }
// POST { points: 500 } -> { ok, code, cents, expires_at, balance }
// Header: Authorization: Bearer <app sign-in token>
// Needs (Netlify env): APP_SHOPIFY_STORE_DOMAIN (xxxx.myshopify.com), APP_SHOPIFY_ADMIN_TOKEN (write_discounts scope).
// Optional: APP_SHOPIFY_STORE_URL (public store address, default https://valetbynuor.com).
const crypto = require('crypto');
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');

const OPTIONS = [500, 1000, 2500, 5000].map((p) => ({ points: p, cents: p })); // 1 point = 1 cent
const CODE_DAYS = 30;
const MAX_PER_DAY = 3;
const API_VERSION = '2025-01';
const JSON_H = { 'Content-Type': 'application/json' };

const shopify = () => ({ domain: process.env.APP_SHOPIFY_STORE_DOMAIN, token: process.env.APP_SHOPIFY_ADMIN_TOKEN });
const storeUrl = () => process.env.APP_SHOPIFY_STORE_URL || 'https://valetbynuor.com';

function newCode() {
  const a = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const part = () => Array.from(crypto.randomBytes(4), (b) => a[b % a.length]).join('');
  return `BAG-${part()}-${part()}`;
}

async function createShopifyCode(code, cents, endsAt) {
  const { domain, token } = shopify();
  const query = `mutation($d: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message } } }`;
  const variables = { d: {
    title: `BAG Rewards ${code}`, code, startsAt: new Date().toISOString(), endsAt,
    usageLimit: 1, appliesOncePerCustomer: true,
    customerSelection: { all: true },
    customerGets: { value: { discountAmount: { amount: (cents / 100).toFixed(2), appliesOnEachItem: false } }, items: { all: true } },
  } };
  const r = await fetch(`https://${domain}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST', headers: { ...JSON_H, 'X-Shopify-Access-Token': token }, body: JSON.stringify({ query, variables }) });
  const j = r.ok ? await r.json() : null;
  const out = j && j.data && j.data.discountCodeBasicCreate;
  if (!out || (out.userErrors && out.userErrors.length) || !out.codeDiscountNode) {
    throw new Error('shopify: ' + String(j ? JSON.stringify(j.errors || (out && out.userErrors) || j) : r.status).slice(0, 300));
  }
  return out.codeDiscountNode.id;
}

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}

  const rule = await fetch(`${url}/rest/v1/points_rules?key=eq.shop_redeem_enabled&select=value&limit=1`, { headers: serviceHeaders() });
  const switchedOn = rule.ok ? Number(((await rule.json())[0] || {}).value) > 0 : false;
  const sh = shopify();
  const enabled = switchedOn && !!(sh.domain && sh.token);

  const balOf = async () => {
    const p = await fetch(`${url}/rest/v1/profiles?id=eq.${user.id}&select=rewards_points`, { headers: serviceHeaders() });
    return p.ok ? Number(((await p.json())[0] || {}).rewards_points) || 0 : 0;
  };

  if (body.points === undefined) {
    const h = await fetch(`${url}/rest/v1/reward_redemptions?user_id=eq.${user.id}&status=eq.issued&select=code,value_cents,expires_at,created_at&order=created_at.desc&limit=10`, { headers: serviceHeaders() });
    return reply(200, { enabled, balance: await balOf(), options: OPTIONS, history: h.ok ? await h.json() : [], store_url: storeUrl() });
  }

  if (!enabled) return reply(503, { error: 'Store redemption is opening soon.' });
  const opt = OPTIONS.find((o) => o.points === Number(body.points));
  if (!opt) return reply(400, { error: 'Pick one of the listed amounts.' });

  const since = encodeURIComponent(new Date(Date.now() - 86400000).toISOString());
  const recent = await fetch(`${url}/rest/v1/reward_redemptions?user_id=eq.${user.id}&status=in.(pending,issued)&created_at=gte.${since}&select=id`, { headers: serviceHeaders() });
  if (recent.ok && (await recent.json()).length >= MAX_PER_DAY) return reply(429, { error: `You can redeem up to ${MAX_PER_DAY} codes a day. Try again tomorrow.` });

  const expires = new Date(Date.now() + CODE_DAYS * 86400000).toISOString();
  const code = newCode();
  const ins = await fetch(`${url}/rest/v1/reward_redemptions`, { method: 'POST', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=representation' }),
    body: JSON.stringify({ user_id: user.id, points: opt.points, value_cents: opt.cents, code, status: 'pending', expires_at: expires }) });
  const row = ins.ok ? (await ins.json())[0] : null;
  if (!row) return reply(502, { error: 'Could not start the redemption. Please try again.' });
  const patch = (o) => fetch(`${url}/rest/v1/reward_redemptions?id=eq.${row.id}`, { method: 'PATCH', headers: serviceHeaders({ ...JSON_H, Prefer: 'return=minimal' }), body: JSON.stringify(o) });

  // 1) take the points (refuses if the balance is too low)
  const sp = await fetch(`${url}/rest/v1/rpc/redeem_points`, { method: 'POST', headers: serviceHeaders(JSON_H),
    body: JSON.stringify({ p_user: user.id, p_points: opt.points, p_key: `shopredeem:${row.id}`, p_ref: code }) });
  if (!sp.ok) {
    await patch({ status: 'failed' });
    const t = await sp.text();
    return reply(400, { error: /not enough/i.test(t) ? 'You do not have enough points for that.' : 'Could not redeem. Please try again.' });
  }
  // 2) make the code in Shopify; if that fails, give the points straight back
  try {
    const id = await createShopifyCode(code, opt.cents, expires);
    await patch({ status: 'issued', shopify_id: id });
  } catch (e) {
    console.error('rewards-redeem shopify failed', e.message);
    await fetch(`${url}/rest/v1/rpc/award_points`, { method: 'POST', headers: serviceHeaders(JSON_H),
      body: JSON.stringify({ p_user_id: user.id, p_amount: opt.points, p_reason: 'adjustment', p_source_ref: code, p_idempotency_key: `shopredeem:${row.id}:refund`, p_metadata: { note: 'store code could not be created' } }) });
    await patch({ status: 'refunded' });
    return reply(502, { error: 'The store could not make your code. Your points were returned. Please try again later.' });
  }
  return reply(200, { ok: true, code, cents: opt.cents, expires_at: expires, balance: await balOf(), store_url: storeUrl() });
};
