// GET /api/quota — ThreadGrab Phase 2.
// Read-only: returns this caller's daily + monthly remaining and the cost
// breaker state. Consumes no quota and writes nothing (no KV/D1 writes).
// The monthly figure counts the shared upstream pool (downloads + profile
// lookups), same key both endpoints increment.

import { getCostConfig, getCostState, breakerTrippedToday } from './_lib/cost.js';

const DAILY_LIMIT = 3;
const MONTHLY_LIMIT = 100;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function utcDay() { return new Date().toISOString().slice(0, 10); }
function utcMonth() { return new Date().toISOString().slice(0, 7); }
function nextUtcMidnight() {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d;
}
function nextMonthStart() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export const onRequestGet = async (context) => {
  const { request, env } = context;
  const kv = env.THREADGRAB_KV;
  if (!kv) {
    return json({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);
  }
  try {
    // Same IP hash salt as /api/download ('tg-dl:').
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha256Hex('tg-dl:' + ip);
    const day = utcDay();
    const month = utcMonth();
    const usedToday = parseInt((await kv.get(`dl:day:${ipHash}:${day}`)) || '0', 10) || 0;
    const usedMonth = parseInt((await kv.get(`dl:month:${month}`)) || '0', 10) || 0;
    const cfg = await getCostConfig(env);
    const cost = await getCostState(kv, day, month, cfg.perParse);
    const flags = await breakerTrippedToday(kv, day);
    const dailyTripped = cost.costTodayUsd >= cfg.dailyBreakerUsd;
    const monthlyTripped = cost.costMonthUsd >= cfg.monthlyCapUsd;
    const reason = dailyTripped ? 'daily' : (monthlyTripped ? 'monthly' : null);
    return json({
      daily: {
        limit: DAILY_LIMIT,
        used: usedToday,
        remaining: Math.max(0, DAILY_LIMIT - usedToday),
        reset_at: nextUtcMidnight().toISOString(),
      },
      monthly: {
        limit: MONTHLY_LIMIT,
        used: usedMonth,
        remaining: Math.max(0, MONTHLY_LIMIT - usedMonth),
        reset_at: nextMonthStart().toISOString(),
      },
      cost: {
        per_parse_usd: cfg.perParse,
        parses_today: cost.parsesToday,
        parses_month: cost.parsesMonth,
        today_usd: cost.costTodayUsd,
        month_usd: cost.costMonthUsd,
        daily_breaker_usd: cfg.dailyBreakerUsd,
        monthly_cap_usd: cfg.monthlyCapUsd,
        // Phase 3: whether the EasyDown cold fallback is armed (key set).
        // No secret value is exposed, only the on/off state.
        fallback_configured: !!env.EASYDOWN_API_KEY,
      },
      breaker: { active: dailyTripped || monthlyTripped, reason, flagged_today: flags },
      // Plan's top-level fields (2.3): { remaining, reset_at }.
      remaining: Math.max(0, DAILY_LIMIT - usedToday),
      reset_at: nextUtcMidnight().toISOString(),
    });
  } catch (e) {
    // Fail-closed: an unreadable quota must not be reported as available.
    try { console.error('[quota] fail-closed:', e && e.message); } catch { /* ignore */ }
    return json({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);
  }
};

export const onRequestOptions = async () => {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  });
};
