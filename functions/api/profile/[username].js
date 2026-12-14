/**
 * ThreadGrab Profile API - Pages Function
 * GET /api/profile/{username}
 *
 * 替代原 CF Worker 部署，统一用 GitHub → Pages 部署
 *
 * Rate Limiting (2026-07-02): KV-backed, works across Pages Functions multi-instance
 *  - Replaces in-memory Map (was ineffective — every request could hit a different instance)
 *  - Uses KV with TTL=60s auto-expiry, no manual cleanup needed
 *  - Free tier: 100k reads/day + 10k writes/day — more than enough
 */

const RATE_LIMIT = 10;          // 每 IP 窗口内最多 10 次
const RATE_WINDOW_SECONDS = 60; // 60 秒窗口

// Phase 2: daily $5 cost breaker + D1 usage ledger (see ./_lib/cost.js).
import { getCostConfig, getCostState, recordBreakerTrip, costDayKey, costMonthUnitsKey } from '../_lib/cost.js';
import { requestSource } from '../_lib/source.js';

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function secondsUntilMidnight() {
  const now = new Date();
  return Math.max(60, Math.floor((new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)) - now) / 1000));
}

// Best-effort D1 ledger row for the Phase 2 usage ledger (one batch):
// parse_calls (every upstream attempt, for the daily cost report) +
// daily_usage (per-IP per-day counts). Never fails the request.
async function writeLedger(env, ipHash, username, status, src) {
  try {
    if (!env.DB) return;
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO parse_calls (source, ip_hash, ref, status, created_at, referrer_host, ua_class) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).bind('profile', ipHash, username, status, now, (src && src.referrerHost) || null, (src && src.uaClass) || null),
      env.DB.prepare(
        'INSERT INTO daily_usage (ip_hash, date, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, date) DO UPDATE SET count = count + 1'
      ).bind(ipHash, now.slice(0, 10)),
    ]);
  } catch { /* ledger is best-effort */ }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-TG-Ref',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

/**
 * Rate limiting via KV (2026-07-02: replaced in-memory Map).
 * Strategy: store a per-IP counter with TTL = window length.
 *  - Read counter from KV
 *  - If count >= limit → reject 429
 *  - Else increment + write back with TTL
 *
 * Fail-closed (2026-11-30): if the KV binding is missing or any KV op
 * fails, the request is blocked with 503. A broken limiter must never
 * silently allow unlimited upstream calls.
 */
async function checkRateLimit(env, clientIp) {
  if (!env.THREADGRAB_KV) {
    return { success: false, failClosed: true };
  }
  const key = `rl:${clientIp}`;
  const limit = RATE_LIMIT;
  const ttl = RATE_WINDOW_SECONDS;

  let current = 0;
  try {
    const stored = await env.THREADGRAB_KV.get(key);
    current = stored ? parseInt(stored, 10) : 0;
    if (Number.isNaN(current)) current = 0;
  } catch (err) {
    // KV read failure — fail-closed
    return { success: false, failClosed: true };
  }

  if (current >= limit) {
    // Compute reset time from metadata.expiration if available, else now + ttl
    let resetAt = Date.now() + ttl * 1000;
    try {
      const meta = await env.THREADGRAB_KV.getWithMetadata(key);
      if (meta?.metadata?.resetAt) resetAt = meta.metadata.resetAt;
    } catch (_) { /* ignore */ }
    return { success: false, remaining: 0, resetAt };
  }

  // Increment + write back with TTL
  const next = current + 1;
  const resetAt = Date.now() + ttl * 1000;
  try {
    await env.THREADGRAB_KV.put(key, String(next), {
      expirationTtl: ttl,
      metadata: { resetAt },
    });
  } catch (err) {
    // KV write failure — fail-closed
    return { success: false, failClosed: true };
  }

  return {
    success: true,
    remaining: Math.max(0, limit - next),
    resetAt,
  };
}

export const onRequestGet = async (context) => {
  const { request, env, params } = context;

  // 1. Rate Limiting (KV-backed, multi-instance safe)
  const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
  // Privacy-light source for the ledger (see ../_lib/source.js);
  // X-TG-Ref carries the frontend's document.referrer.
  const src = requestSource(request, request.headers.get('x-tg-ref'));
  const rl = await checkRateLimit(env, clientIp);
  if (rl.failClosed) {
    return jsonResponse(
      { error: 'Service temporarily unavailable. Please try again later.' },
      503,
      { 'Retry-After': '60' }
    );
  }
  if (!rl.success) {
    const retryAfter = Math.ceil((rl.resetAt - Date.now()) / 1000);
    return jsonResponse(
      {
        error: 'Rate limit exceeded. Max 10 requests per minute per IP.',
        retry_after: retryAfter,
      },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }

  // 2. Parameter validation — return JSON 400 (was: leaked through to HTML redirect)
  const username = params.username;
  if (!username || !/^[a-zA-Z0-9._]{1,30}$/.test(username)) {
    return jsonResponse({ error: 'Invalid username' }, 400);
  }

  // Shared upstream pool: 100 RapidAPI calls / month, counted across
  // /api/download and /api/profile (they share one free tier). Fail-closed:
  // a KV failure here returns 503 instead of spending quota blind.
  try {
    const monthKey = `dl:month:${new Date().toISOString().slice(0, 7)}`;
    const used = parseInt((await env.THREADGRAB_KV.get(monthKey)) || '0', 10);
    if (used >= 100) {
      return jsonResponse({ error: "This month's free parse allowance is used up. Please try again next month." }, 503);
    }
  } catch (e) {
    return jsonResponse({ error: 'Service temporarily unavailable. Please try again later.' }, 503);
  }

  // Cost breaker (Phase 2): modeled cost = upstream parses x $0.004.
  // Trips at $5/day or $30/month; thresholds are env vars, overridable at
  // runtime via the KV keys cfg:daily_breaker_usd / cfg:monthly_cap_usd.
  // Checked BEFORE any upstream spend. Answered 429 with a distinct code.
  const ipHash = await sha256Hex('tg-dl:' + clientIp);
  try {
    const kv = env.THREADGRAB_KV;
    const day = new Date().toISOString().slice(0, 10);
    const month = new Date().toISOString().slice(0, 7);
    const costCfg = await getCostConfig(env);
    const costState = await getCostState(kv, day, month, costCfg.perParse);
    if (costState.costTodayUsd >= costCfg.dailyBreakerUsd) {
      await recordBreakerTrip(env, 'daily', costState.costTodayUsd, day);
      return jsonResponse({ error: 'Free downloads are paused for today because the daily cost limit was reached. Please try again tomorrow.', code: 'cost_breaker' }, 429);
    }
    if (costState.costMonthUsd >= costCfg.monthlyCapUsd) {
      await recordBreakerTrip(env, 'monthly', costState.costMonthUsd, day);
      return jsonResponse({ error: "This month's free downloads are paused because the monthly cost limit was reached. Please try again next month.", code: 'monthly_cap' }, 429);
    }
  } catch (e) {
    return jsonResponse({ error: 'Service temporarily unavailable. Please try again later.' }, 503);
  }

  // 3. Call RapidAPI
  try {
    const upstream = await fetch(`https://${env.RAPIDAPI_HOST}/user/infobyusername`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rapidapi-host': env.RAPIDAPI_HOST,
        'x-rapidapi-key': env.RAPIDAPI_KEY,
      },
      body: JSON.stringify({ username }),
    });
    // Count this upstream call against the shared monthly pool and the
    // daily cost counter (best-effort).
    try {
      const now = new Date();
      const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      const monthKey = `dl:month:${now.toISOString().slice(0, 7)}`;
      const ttl = Math.max(60, Math.floor((nextMonth - now) / 1000));
      const cur = parseInt((await env.THREADGRAB_KV.get(monthKey)) || '0', 10);
      await env.THREADGRAB_KV.put(monthKey, String((Number.isFinite(cur) ? cur : 0) + 1), { expirationTtl: ttl });
      const dayKey = costDayKey(now.toISOString().slice(0, 10));
      const curDay = parseInt((await env.THREADGRAB_KV.get(dayKey)) || '0', 10);
      await env.THREADGRAB_KV.put(dayKey, String((Number.isFinite(curDay) ? curDay : 0) + 1), { expirationTtl: secondsUntilMidnight() });
      // Phase 3: keep the monthly cost-units counter in sync (used by the
      // monthly cap so fallback parses count toward it; see cost.js).
      const monthUnitsKey = costMonthUnitsKey(now.toISOString().slice(0, 7));
      const curUnits = parseInt((await env.THREADGRAB_KV.get(monthUnitsKey)) || '0', 10);
      await env.THREADGRAB_KV.put(monthUnitsKey, String((Number.isFinite(curUnits) ? curUnits : 0) + 1), { expirationTtl: ttl });
    } catch { /* monthly accounting is best-effort */ }

    if (!upstream.ok) {
      await writeLedger(env, ipHash, username, 'parse_failed', src);
      return jsonResponse(
        { error: 'Upstream error', status: upstream.status },
        upstream.status
      );
    }

    const data = await upstream.json();

    // 4. Response handling
    //    - User found → 200 with user object
    //    - Explicit error → 404 with message  (NEW: was previously leaking raw upstream)
    //    - Empty/null user → 404 (NEW: was previously 200 + empty, indistinguishable from success)
    if (data?.data?.user) {
      await writeLedger(env, ipHash, username, 'ok', src);
      return jsonResponse(data.data.user, 200);
    } else if (data?.data?.user === null) {
      // RapidAPI returns data.user=null when not found
      await writeLedger(env, ipHash, username, 'not_found', src);
      return jsonResponse({ error: 'User not found' }, 404);
    } else if (data?.error) {
      await writeLedger(env, ipHash, username, 'not_found', src);
      return jsonResponse(
        { error: data.error.message || 'User not found' },
        404
      );
    } else {
      // Unknown shape — pass through but normalize content-type
      await writeLedger(env, ipHash, username, 'ok', src);
      return jsonResponse(data, 200);
    }
  } catch (err) {
    await writeLedger(env, ipHash, username, 'parse_failed', src);
    return jsonResponse(
      { error: 'Internal server error', detail: err.message },
      500
    );
  }
};

export const onRequestOptions = async () => {
  return new Response(null, {
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-TG-Ref',
      'Access-Control-Max-Age': '86400',
    },
  });
};