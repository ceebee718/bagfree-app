// BAG token sending from the treasury wallet. NOT linked from anywhere in the site or app.
// Header: Authorization: Bearer <sign-in token>
//
// Admin test actions (devnet only, no points are touched, no approvals needed because no real token moves):
//   {action:'status'}                         -> network, treasury address, mint, SOL balance, token balance
//   {action:'devnet_setup'}                   -> airdrops devnet SOL, creates a TEST token and mints 1,000,000 to the treasury. Returns the mint to set as APP_TOKEN_MINT
//   {action:'test_send', wallet, amount}      -> sends `amount` whole tokens to `wallet`
// Member actions (real points -> tokens; each claim needs an emailed code for that wallet and amount: request_confirm, then claim with `code`; refuses unless the database flag token_link_enabled is on, which needs legal + accounting + management approval):
//   {action:'claim', wallet, points}
//
// Settings (Netlify env vars; the secret key must be set by you in Netlify and never pasted anywhere else):
//   APP_TREASURY_SECRET_KEY  secret  JSON array of 64 numbers, or base58 string. Use a dedicated wallet holding only what you intend to distribute.
//   APP_SOLANA_NETWORK       devnet (default) | mainnet-beta
//   APP_SOLANA_RPC_URL       optional, secret (a paid RPC is recommended on mainnet)
//   APP_TOKEN_MINT           the token's mint address
//   APP_TOKEN_POINTS_PER_TOKEN   how many points equal 1 token (member claims are refused until this is set)
//   APP_TOKEN_DAILY_CAP_POINTS   per-member limit per 24h (default 5000)
const { reply, preflight, env, dbConfigured, serviceHeaders, userFromRequest } = require('./lib/ride-common');
const web3 = require('@solana/web3.js');
const spl = require('@solana/spl-token');
const bs58 = require('bs58');

const crypto = require('crypto');
const J = { 'Content-Type': 'application/json' };
const codeHash = (uid, code) => crypto.createHash('sha256').update(`${uid}:${String(code).trim()}`).digest('hex');

function network() { return process.env.APP_SOLANA_NETWORK === 'mainnet-beta' ? 'mainnet-beta' : 'devnet'; }
function connection() { return new web3.Connection(process.env.APP_SOLANA_RPC_URL || web3.clusterApiUrl(network()), 'confirmed'); }
function treasury() {
  const raw = (process.env.APP_TREASURY_SECRET_KEY || '').trim();
  if (!raw) return null;
  try {
    const bytes = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw);
    return web3.Keypair.fromSecretKey(bytes);
  } catch { return null; }
}
function validAddress(s) { try { return new web3.PublicKey(String(s)).toBase58() === String(s).trim(); } catch { return false; } }

async function mintInfo(conn, mintKey) {
  const acct = await conn.getAccountInfo(mintKey);
  if (!acct) throw new Error('Token mint not found on ' + network());
  const programId = acct.owner;
  const mint = await spl.getMint(conn, mintKey, 'confirmed', programId);
  return { programId, decimals: mint.decimals };
}

// Sends `units` (smallest units) from the treasury to `wallet`. Returns the transaction signature.
async function sendTokens(conn, payer, mintKey, wallet, units) {
  const { programId, decimals } = await mintInfo(conn, mintKey);
  const owner = new web3.PublicKey(wallet);
  const from = await spl.getAssociatedTokenAddress(mintKey, payer.publicKey, false, programId);
  const dest = await spl.getOrCreateAssociatedTokenAccount(conn, payer, mintKey, owner, true, 'confirmed', undefined, programId);
  return spl.transferChecked(conn, payer, from, mintKey, dest.address, payer, BigInt(units), decimals, [], undefined, programId);
}

exports.handler = async (event) => {
  const pre = preflight(event);
  if (pre) return pre;
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
  if (!dbConfigured()) return reply(500, { error: 'Not configured' });
  const user = await userFromRequest(event);
  if (!user) return reply(401, { error: 'Please sign in.' });
  const { url } = env();
  const get = async (q) => { const r = await fetch(`${url}/rest/v1/${q}`, { headers: serviceHeaders() }); return r.ok ? r.json() : []; };
  const rpc = (fn, args) => fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: serviceHeaders(J), body: JSON.stringify(args) });
  const isAdmin = (await get(`app_admins?user_id=eq.${user.id}&select=user_id&limit=1`)).length > 0;
  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch {}
  const audit = (action, detail) => fetch(`${url}/rest/v1/rewards_audit_log`, { method: 'POST', headers: serviceHeaders(J), body: JSON.stringify({ actor: user.email || user.id, action, detail }) });

  // ---- Member status: what the claim page needs. Reveals nothing unless the switch is on. ----
  if (body.action === 'member_status') {
    const flag = await get('rewards_flags?key=eq.token_link_enabled&select=value');
    const on = !!(flag[0] && flag[0].value === true);
    const ppt = Number(process.env.APP_TOKEN_POINTS_PER_TOKEN);
    const ready = on && network() === 'mainnet-beta' && ppt > 0 && !!process.env.APP_TOKEN_MINT && !!treasury();
    if (!ready) return reply(200, { available: false });
    const prof = await get(`profiles?id=eq.${user.id}&select=rewards_points&limit=1`);
    const recent = await get(`token_claims?user_id=eq.${user.id}&test=eq.false&select=points,status,signature,created_at&order=created_at.desc&limit=5`);
    return reply(200, { available: true, balance: Number((prof[0] || {}).rewards_points) || 0, points_per_token: ppt, min_points: 500, daily_cap: Number(process.env.APP_TOKEN_DAILY_CAP_POINTS) || 5000, recent });
  }

  // ---- Member: email a 6-digit confirmation code for this exact wallet and amount ----
  if (body.action === 'request_confirm') {
    const flag = await get('rewards_flags?key=eq.token_link_enabled&select=value');
    if (!(flag[0] && flag[0].value === true) || network() !== 'mainnet-beta') return reply(403, { error: 'Token claims are not available.' });
    const wallet = String(body.wallet || '').trim();
    const points = Math.floor(Number(body.points));
    if (!validAddress(wallet)) return reply(400, { error: 'That wallet address is not valid.' });
    if (!(points >= 500)) return reply(400, { error: 'Minimum is 500 points.' });
    if (!user.email || !process.env.RESEND_API_KEY) return reply(503, { error: 'Confirmation email is not set up.' });
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const ok = await rpc('request_claim_confirmation', { p_user: user.id, p_hash: codeHash(user.id, code), p_wallet: wallet, p_points: points }).then((r) => (r.ok ? r.json() : false));
    if (!ok) return reply(429, { error: 'Please wait a minute before asking for another code.' });
    const html = `<div style="font-family:Arial,sans-serif;max-width:480px"><h2 style="margin:0 0 12px">Confirm your exchange</h2>
      <p>Your confirmation code is:</p><p style="font-size:30px;letter-spacing:6px;font-weight:bold;margin:8px 0">${code}</p>
      <p>It exchanges <b>${points} points</b> for tokens sent to wallet:<br><code style="word-break:break-all">${wallet}</code></p>
      <p style="color:#777;font-size:13px">The code works once and expires in 10 minutes. If you did not ask for this, do not share the code. Your points have not been touched.</p></div>`;
    try {
      const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.CONCIERGE_FROM_EMAIL || 'concierge@bagfree.app', to: [user.email], subject: 'Your BagFree confirmation code', html }) });
      if (!r.ok) return reply(502, { error: 'Could not send the email.' });
    } catch { return reply(502, { error: 'Could not send the email.' }); }
    return reply(200, { ok: true });
  }

  // ---- Member claim (real) ----
  if (body.action === 'claim') {
    const flag = await get('rewards_flags?key=eq.token_link_enabled&select=value');
    if (!(flag[0] && flag[0].value === true)) return reply(403, { error: 'Token claims are not available.' });
    const ppt = Number(process.env.APP_TOKEN_POINTS_PER_TOKEN);
    const payer = treasury();
    if (network() !== 'mainnet-beta') return reply(503, { error: 'Token claims are not set up.' });
    if (!(ppt > 0) || !payer || !process.env.APP_TOKEN_MINT) return reply(503, { error: 'Token claims are not set up.' });
    const wallet = String(body.wallet || '').trim();
    const points = Math.floor(Number(body.points));
    if (!validAddress(wallet)) return reply(400, { error: 'That wallet address is not valid.' });
    if (!(points >= 500)) return reply(400, { error: 'Minimum is 500 points.' });
    const good = await rpc('consume_claim_confirmation', { p_user: user.id, p_hash: codeHash(user.id, body.code || ''), p_wallet: wallet, p_points: points }).then((r) => (r.ok ? r.json() : false));
    if (!good) return reply(403, { error: 'That code is wrong or expired. Request a new one.' });
    try {
      const conn = connection();
      const mintKey = new web3.PublicKey(process.env.APP_TOKEN_MINT);
      const { decimals } = await mintInfo(conn, mintKey);
      const units = (BigInt(points) * (10n ** BigInt(decimals)) * 1000n) / BigInt(Math.round(ppt * 1000));
      if (units <= 0n) return reply(400, { error: 'Amount too small.' });
      const cap = Number(process.env.APP_TOKEN_DAILY_CAP_POINTS) || 5000;
      const b = await rpc('begin_token_claim', { p_user: user.id, p_wallet: wallet, p_points: points, p_units: units.toString(), p_network: network(), p_test: false, p_daily_cap: cap });
      if (!b.ok) { let m = ''; try { m = (await b.json()).message || ''; } catch {} return reply(409, { error: /Not enough|Daily|Minimum|not enabled/.test(m) ? m : 'Could not start the claim.' }); }
      const id = await b.json();
      try {
        const sig = await sendTokens(conn, payer, mintKey, wallet, units);
        await rpc('finish_token_claim', { p_id: id, p_ok: true, p_signature: sig, p_error: null });
        await audit('token_claim_sent', { id, points, units: units.toString(), network: network() });
        return reply(200, { ok: true, signature: sig });
      } catch (e) {
        await rpc('finish_token_claim', { p_id: id, p_ok: false, p_signature: null, p_error: String(e.message || e) });
        await audit('token_claim_failed', { id, error: String(e.message || e).slice(0, 200) });
        return reply(502, { error: 'The transfer failed and your points were returned.' });
      }
    } catch (e) { return reply(502, { error: 'The transfer could not be started.' }); }
  }

  // ---- Everything below: admin, devnet testing ----
  if (!isAdmin) return reply(403, { error: 'Admin only.' });
  const payer = treasury();
  if (!payer) return reply(503, { error: 'Set APP_TREASURY_SECRET_KEY in Netlify (a dedicated test wallet).' });
  const conn = connection();

  try {
    if (!body.action || body.action === 'status') {
      const out = { network: network(), treasury: payer.publicKey.toBase58(), mint: process.env.APP_TOKEN_MINT || null, sol: null, tokens: null, ready_for_members: false };
      out.sol = (await conn.getBalance(payer.publicKey)) / web3.LAMPORTS_PER_SOL;
      if (out.mint) {
        const mintKey = new web3.PublicKey(out.mint);
        const { programId, decimals } = await mintInfo(conn, mintKey);
        out.decimals = decimals;
        try { const ata = await spl.getAssociatedTokenAddress(mintKey, payer.publicKey, false, programId); const a = await spl.getAccount(conn, ata, 'confirmed', programId); out.tokens = Number(a.amount) / 10 ** decimals; } catch { out.tokens = 0; }
      }
      out.ready_for_members = !!(out.mint && Number(process.env.APP_TOKEN_POINTS_PER_TOKEN) > 0 && network() === 'mainnet-beta');
      return reply(200, out);
    }
    if (network() !== 'devnet') return reply(403, { error: 'Test actions only run on devnet. Set APP_SOLANA_NETWORK to devnet.' });

    if (body.action === 'devnet_setup') {
      let sol = (await conn.getBalance(payer.publicKey)) / web3.LAMPORTS_PER_SOL;
      if (sol < 0.2) {
        try { const s = await conn.requestAirdrop(payer.publicKey, web3.LAMPORTS_PER_SOL); await conn.confirmTransaction(s, 'confirmed'); }
        catch { return reply(502, { error: 'The devnet faucet is rate limited. Send test SOL to ' + payer.publicKey.toBase58() + ' at faucet.solana.com, then try again.' }); }
      }
      const mint = await spl.createMint(conn, payer, payer.publicKey, null, 6);
      const ata = await spl.getOrCreateAssociatedTokenAccount(conn, payer, mint, payer.publicKey);
      await spl.mintTo(conn, payer, mint, ata.address, payer, 1000000n * 10n ** 6n);
      await audit('devnet_test_token_created', { mint: mint.toBase58() });
      return reply(200, { ok: true, mint: mint.toBase58(), note: 'Set APP_TOKEN_MINT to this value in Netlify and redeploy to use it.' });
    }

    if (body.action === 'test_send') {
      const wallet = String(body.wallet || '').trim();
      const amount = Number(body.amount);
      if (!validAddress(wallet)) return reply(400, { error: 'That wallet address is not valid.' });
      if (!(amount > 0 && amount <= 1000)) return reply(400, { error: 'Amount: more than 0, up to 1000 test tokens.' });
      if (!process.env.APP_TOKEN_MINT) return reply(400, { error: 'Run the devnet setup first, then set APP_TOKEN_MINT.' });
      const mintKey = new web3.PublicKey(process.env.APP_TOKEN_MINT);
      const { decimals } = await mintInfo(conn, mintKey);
      const units = BigInt(Math.round(amount * 10 ** decimals));
      const b = await rpc('begin_token_claim', { p_user: user.id, p_wallet: wallet, p_points: 0, p_units: units.toString(), p_network: 'devnet', p_test: true, p_daily_cap: 0 });
      if (!b.ok) return reply(500, { error: 'Could not record the test.' });
      const id = await b.json();
      try {
        const sig = await sendTokens(conn, payer, mintKey, wallet, units);
        await rpc('finish_token_claim', { p_id: id, p_ok: true, p_signature: sig, p_error: null });
        return reply(200, { ok: true, signature: sig, explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet` });
      } catch (e) {
        await rpc('finish_token_claim', { p_id: id, p_ok: false, p_signature: null, p_error: String(e.message || e) });
        return reply(502, { error: 'Transfer failed: ' + String(e.message || e).slice(0, 200) });
      }
    }
  } catch (e) { return reply(502, { error: String(e.message || e).slice(0, 200) }); }
  return reply(400, { error: 'Unknown action.' });
};
