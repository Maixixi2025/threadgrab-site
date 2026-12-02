// Cost accounting + circuit breaker (ThreadGrab Phase 2).
//
// Cost basis (plan 2026-11-30): conservative $0.004 per upstream parse.
// The free tier costs $0 out of pocket and Pro is a flat $9/month, but the
// breaker is priced on the plan's conservative assumption so it trips early
// rather than late. Thresholds are env vars with code defaults; a KV key
// (cfg:daily_breaker_usd / cfg:monthly_cap_usd) overrides them at runtime
// so ops can dry-run the breaker without a redeploy.
//
// Counters (KV, same keys as Phase 1 where they exist):
//   dl:month:YYYY-MM      upstream parse attempts this month (shared pool,
//                         downloads + profile; incremented at reservation)
//   dl:cost:day:YYYY-MM-DD upstream parse attempts today
//   dl:breaker:<type>:YYYY-MM-DD  flag set on the first trip of the day
// Files starting with _ are ignored by the Pages Functions router.

export const DEFAULT_COST_PER_PARSE_USD = 0.004;
export const DEFAULT_DAILY_BREAKER_USD = 5;
export const DEFAULT_MONTHLY_CAP_USD = 30;

export const costDayKey = (day) => `dl:cost:day:${day}`;
export const costMonthKey = (month) => `dl:month:${month}`;
// Phase 3: cost units this month. The primary supplier increments this +1
// per attempt (same as dl:month); a fallback parse adds EASYDOWN_COST_UNITS
// (5 = $0.02 in $0.004 units). The monthly cap reads max(dl:month,
// dl:cost:month) so the cap sees fallback spend while staying exact for
// primary-only traffic (the two counters are equal there, and the max also
// covers the days before this key existed).
export const costMonthUnitsKey = (month) => `dl:cost:month:${month}`;

function parseUsd(v, fallback) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Thresholds: KV override wins, then env var, then the code default.
// The KV read is fail-open (an unreadable override must not break requests);
// the breaker state reads themselves stay inside the caller's fail-closed
// try block, as in Phase 1.
export async function getCostConfig(env) {
  let daily = parseUsd(env.DAILY_BREAKER_USD, DEFAULT_DAILY_BREAKER_USD);
  let monthly = parseUsd(env.MONTHLY_CAP_USD, DEFAULT_MONTHLY_CAP_USD);
  try {
    if (env.THREADGRAB_KV) {
      const d = await env.THREADGRAB_KV.get('cfg:daily_breaker_usd');
      if (d !== null && d !== '') daily = parseUsd(d, daily);
      const m = await env.THREADGRAB_KV.get('cfg:monthly_cap_usd');
      if (m !== null && m !== '') monthly = parseUsd(m, monthly);
    }
  } catch { /* override read failure must not break the request path */ }
  return {
    perParse: parseUsd(env.COST_PER_PARSE_USD, DEFAULT_COST_PER_PARSE_USD),
    dailyBreakerUsd: daily,
    monthlyCapUsd: monthly,
  };
}

// Read-only cost state for one UTC day / month.
// { parsesToday, parsesMonth, costTodayUsd, costMonthUsd }
// parsesMonth is the shared-pool count (dl:month, as before); costMonthUsd
// is priced on max(pool, cost units) so fallback parses ($0.02 each = 5
// units) count toward the monthly cap. For primary-only traffic the two
// counters are equal, so this is byte-identical to Phase 2.
export async function getCostState(kv, day, month, perParse) {
  const today = parseInt((await kv.get(costDayKey(day))) || '0', 10) || 0;
  const m = parseInt((await kv.get(costMonthKey(month))) || '0', 10) || 0;
  const costMonthUnits = parseInt((await kv.get(costMonthUnitsKey(month))) || '0', 10) || 0;
  const monthUnits = Math.max(m, costMonthUnits);
  return {
    parsesToday: today,
    parsesMonth: m,
    costTodayUsd: +(today * perParse).toFixed(4),
    costMonthUsd: +(monthUnits * perParse).toFixed(4),
  };
}

// Record a breaker trip: one KV flag + one D1 row per (day, type).
// Returns true when this call recorded the first trip of the day.
// Best-effort: never throws.
export async function recordBreakerTrip(env, type, costUsd, day) {
  try {
    const kv = env.THREADGRAB_KV;
    const flagKey = `dl:breaker:${type}:${day}`;
    if (kv) {
      const already = await kv.get(flagKey);
      if (already) return false;
      const now = new Date();
      const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
      const ttl = Math.max(60, Math.floor((midnight - now) / 1000));
      await kv.put(flagKey, '1', { expirationTtl: ttl });
    }
    if (env.DB) {
      await env.DB.prepare(
        'INSERT INTO breaker_events (date, type, cost_usd, created_at) VALUES (?, ?, ?, ?)'
      ).bind(day, type, costUsd, new Date().toISOString()).run();
    }
    return true;
  } catch { return false; }
}

// Has the breaker already been flagged as tripped today? Read-only; for
// /api/quota. { daily: bool, monthly: bool }
export async function breakerTrippedToday(kv, day) {
  try {
    if (!kv) return { daily: false, monthly: false };
    const [d, m] = await Promise.all([
      kv.get(`dl:breaker:daily:${day}`),
      kv.get(`dl:breaker:monthly:${day}`),
    ]);
    return { daily: !!d, monthly: !!m };
  } catch { return { daily: false, monthly: false }; }
}
