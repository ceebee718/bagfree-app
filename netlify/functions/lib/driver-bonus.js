// Monthly driver bonus. Paid for the previous calendar month as a percentage of the fares
// the driver completed, so it can never cost more than BagFree's commission on those rides.
const { env, serviceHeaders } = require('./ride-common');

const JSON_H = { 'Content-Type': 'application/json' };
// Best tier first.
const TIERS = [
  { id: 'gold',   label: 'Gold',   min_rating: 4.9, min_rated: 10, min_rides: 40, min_accept_pct: 80, max_releases: 1, pct: 2 },
  { id: 'silver', label: 'Silver', min_rating: 4.8, min_rated: 10, min_rides: 20, min_accept_pct: 70, max_releases: 2, pct: 1 },
];
const MAX_BONUS_CENTS = 20000;   // $200 a month per driver
const MIN_OFFERS_FOR_ACCEPTANCE = 5;

function acceptPct(s) { return s.offered >= MIN_OFFERS_FOR_ACCEPTANCE ? Math.round((s.accepted / s.offered) * 100) : null; }

function meets(t, s) {
  const ap = acceptPct(s);
  return Number(s.avg_rating) >= t.min_rating && s.rated >= t.min_rated && s.rides >= t.min_rides
    && (ap === null || ap >= t.min_accept_pct) && s.releases <= t.max_releases;
}

// -> { tier: 'gold'|'silver'|null, bonus_cents }
function evaluate(s) {
  const t = TIERS.find((x) => meets(x, s)) || null;
  if (!t) return { tier: null, bonus_cents: 0 };
  return { tier: t.id, bonus_cents: Math.min(MAX_BONUS_CENTS, Math.round(Number(s.fares_cents) * t.pct / 100)) };
}

async function monthStats(driverUid, fromIso, toIso) {
  const { url } = env();
  const r = await fetch(`${url}/rest/v1/rpc/driver_month_stats`, { method: 'POST', headers: serviceHeaders(JSON_H),
    body: JSON.stringify({ p_user: driverUid, p_from: fromIso, p_to: toIso }) });
  if (!r.ok) throw new Error('driver_month_stats failed ' + r.status + ' ' + (await r.text()));
  const rows = await r.json();
  const s = Array.isArray(rows) ? rows[0] : rows;
  return { rides: s.rides || 0, fares_cents: Number(s.fares_cents) || 0, rated: s.rated || 0, avg_rating: s.avg_rating == null ? 0 : Number(s.avg_rating),
    offered: s.offered || 0, accepted: s.accepted || 0, releases: s.releases || 0 };
}

// [start, end) of a calendar month in UTC; offset 0 = this month, -1 = last month.
function monthRange(offset, now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 1));
  const label = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start: start.toISOString(), end: end.toISOString(), label };
}

module.exports = { TIERS, MAX_BONUS_CENTS, acceptPct, evaluate, monthStats, monthRange, meets };
