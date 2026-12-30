// POST /api/download — ThreadGrab Phase 1 + 2 + 3.
// Parses a public Threads post via RapidAPI ("Threads Media Download",
// POST /media/shortcode) and returns direct CDN links for its video/photos.
//
// Upstream shape (verified live 2026-12-01): the provider wraps Threads'
// internal GraphQL thread query. The post object lives at
//   body.data.data.edges[].node.thread_items[].post
// (Instagram-shaped: image_versions2.candidates, video_versions,
// carousel_media, media_type, code, caption.text, taken_at, user.username).
// The requested post is identified by matching post.code to the shortcode
// from the URL (falls back to the first non-reply, then the first post).
//
// Limits (all enforced in KV, fail-closed):
//   - 3 free downloads / IP / day (UTC day). Failed parses of an invalid /
//     deleted / private post count toward the day; our-side failures (upstream
//     429 / 5xx, network) do not.
//   - Shared upstream pool: 100 RapidAPI calls / month, counted across this
//     endpoint AND /api/profile (they share one free tier). When the pool is
//     exhausted, or the circuit breaker trips, the endpoint answers 429
//     (not 5xx) so the JSON error body reaches the client: Cloudflare's edge
//     replaces the body of Worker 5xx responses with its own error page.
//   - Burst: 1 parse / 3s / IP (timestamp in KV; KV expirationTtl minimum
//     is 60s, so a 3s TTL must never be used — kv.put throws below 60s).
//   - Circuit breaker: 2 consecutive upstream 429s -> 15-min pause (429).
// Media is never stored: only the parse-result JSON is cached in KV (6h) and
// CDN links are handed to the browser. Expired CDN links (Meta `oe` param)
// inside a cached entry force a re-parse.
// Daily $5 cost breaker and D1 quota ledger are Phase 2 — see ./_lib/cost.js
// (modeled cost $0.004/parse, breaker at $5/day and $30/month) and the
// parse_calls / daily_usage ledger writes below.
//
// Phase 3 additions (see ./_lib/credits.js and ./_lib/easydown.js):
//   - Paid credits: when the 3 free downloads are used up, a signed-in user
//     with a credit balance spends 1 credit and the parse proceeds. The
//     credit is refunded if the parse then fails on our side (upstream
//     429/5xx, network); a not_found (bad link) keeps the credit, same as
//     the free daily count. Without a session or balance, the daily_limit
//     429 is unchanged.
//   - EasyDown cold fallback: when the primary fails on our side (429 / 5xx /
//     network / unparseable body), or when the monthly pool is exhausted or
//     the circuit breaker is paused, the request is retried against EasyDown
//     — but ONLY when EASYDOWN_API_KEY is set AND the fallback budget allows
//     (today's cost + $0.02 <= daily breaker, month's cost + $0.02 <=
//     monthly cap). Without the key, every branch behaves exactly as Phase 2
//     (the pool-exhausted and breaker-paused early returns are preserved).
//     A fallback parse costs 5 cost units ($0.02) and leaves its own
//     parse_calls row (vendor 'easydown'); it never touches the RapidAPI
//     monthly pool, so the daily cost report can still reconcile the pool
//     exactly (it counts vendor='rapidapi' rows only).
import { getCostConfig, getCostState, recordBreakerTrip, costDayKey, costMonthUnitsKey } from './_lib/cost.js';
import { getSession } from './auth/_lib.js';
import { spendCredit, refundCredit } from './_lib/credits.js';
import { tryEasyDownParse, EASYDOWN_COST_UNITS, EASYDOWN_COST_PER_PARSE_USD } from './_lib/easydown.js';
import { requestSource } from './_lib/source.js';
import { tryDirectParse } from './_lib/direct.js';

const DAILY_LIMIT = 3;
const MONTHLY_LIMIT = 100;
const CACHE_TTL = 6 * 60 * 60; // 6h
const BURST_MS = 3000; // 1 parse per 3s per IP
const BURST_KEY_TTL = 60; // KV expirationTtl minimum is 60s
const CB_PAUSE_TTL = 15 * 60; // 15 min
const CB_MAX_429 = 2; // consecutive upstream 429s before pausing
const UPSTREAM_TIMEOUT_MS = 20000;
const DIRECT_CB_MAX_FAILS = 5; // consecutive our-side direct failures -> pause
const DIRECT_CB_PAUSE_TTL = 30 * 60; // 30 min, then direct retries

function json(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

function optionsResponse() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  });
}

// Extract the Threads shortcode from a post URL.
// Accepts threads.com / threads.net, /@user/post/<code> and /t/<code>.
function extractShortcode(raw) {
  let s = (raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'threads.com' && host !== 'threads.net') return null;
  const m = u.pathname.match(/^\/(?:@[^/]+\/post|t)\/([A-Za-z0-9_-]{5,30})\/?$/);
  return m ? m[1] : null;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function utcDay() { return new Date().toISOString().slice(0, 10); } // YYYY-MM-DD UTC
function utcMonth() { return new Date().toISOString().slice(0, 7); } // YYYY-MM UTC
function nextUtcMidnight() {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d;
}
function nextMonthStart() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}
function secondsUntilMidnight() {
  return Math.max(60, Math.floor((nextUtcMidnight() - Date.now()) / 1000));
}
function secondsUntilNextMonth() {
  return Math.max(60, Math.floor((nextMonthStart() - Date.now()) / 1000));
}

async function kvCount(kv, key) {
  const v = await kv.get(key);
  const n = parseInt(v || '0', 10);
  return Number.isFinite(n) ? n : 0;
}
async function kvIncr(kv, key, ttlSeconds) {
  const n = await kvCount(kv, key);
  await kv.put(key, String(n + 1), { expirationTtl: ttlSeconds });
  return n + 1;
}
async function kvIncrBy(kv, key, amount, ttlSeconds) {
  const n = await kvCount(kv, key);
  await kv.put(key, String(n + amount), { expirationTtl: ttlSeconds });
  return n + amount;
}

// Meta CDN links carry an `oe` (unix hex) expiry. An expired link inside a
// cached entry means the entry is stale and must be re-parsed.
function linkExpired(url) {
  try {
    const oe = new URL(url).searchParams.get('oe');
    if (!oe) return false;
    const exp = parseInt(oe, 16) * 1000;
    return Number.isFinite(exp) && exp < Date.now() + 60_000;
  } catch { return false; }
}

// --- Upstream response normalizer ---------------------------------------
function pickBest(cands) {
  // cands: [{url, width, height}] (or an object of them) -> largest by pixels
  if (cands && !Array.isArray(cands) && typeof cands === 'object') cands = Object.values(cands);
  if (!Array.isArray(cands)) return null;
  let best = null;
  for (const c of cands) {
    if (!c || typeof c.url !== 'string') continue;
    const px = (c.width || 0) * (c.height || 0);
    if (!best || px > best.px) best = { url: c.url, width: c.width || 0, height: c.height || 0, px };
  }
  return best;
}

function qualityLabel(width) {
  if (!width) return 'original';
  if (width >= 1080) return '1080p';
  if (width >= 720) return '720p';
  return width + 'p';
}

function mediaFromNode(node) {
  if (!node || typeof node !== 'object') return [];
  const items = [];
  const vids = node.video_versions || node.videoVersions || [];
  const bestVid = pickBest(vids);
  const directVid = typeof node.video_url === 'string' ? node.video_url : null;
  const imgs = (node.image_versions2 && node.image_versions2.candidates)
    || (node.imageVersions2 && node.imageVersions2.candidates) || [];
  const bestImg = pickBest(imgs);
  const directImg = typeof node.image_url === 'string' ? node.image_url
    : (typeof node.display_url === 'string' ? node.display_url : null);
  const mt = node.media_type; // 1 = image, 2 = video, 8 = carousel
  if (bestVid || (mt === 2 && directVid)) {
    const v = bestVid || { url: directVid, width: 0, height: 0 };
    items.push({ type: 'video', quality: qualityLabel(v.width), width: v.width, height: v.height, url: v.url });
  } else if (bestImg || directImg) {
    const im = bestImg || { url: directImg, width: 0, height: 0 };
    items.push({ type: 'image', quality: 'original', width: im.width, height: im.height, url: im.url });
  } else if (typeof node.url === 'string' && mt !== undefined) {
    items.push({ type: mt === 2 ? 'video' : 'image', quality: 'original', width: 0, height: 0, url: node.url });
  }
  return items;
}

function postFromNode(node) {
  // One media node (single post or one carousel child) -> 0..n items
  if (!node || typeof node !== 'object') return [];
  const media = [];
  const carousel = node.carousel_media || node.carouselMedia || [];
  if (Array.isArray(carousel) && carousel.length) {
    for (const child of carousel) media.push(...mediaFromNode(child));
  } else {
    media.push(...mediaFromNode(node));
  }
  return media;
}

// Collect every post object in the response tree (GraphQL thread shape).
function collectPosts(body) {
  const posts = [];
  const seen = new Set();
  const add = (p) => {
    if (p && typeof p === 'object' && !seen.has(p)) { seen.add(p); posts.push(p); }
  };
  const isPostLike = (o) => o && typeof o === 'object' && (
    o.id !== undefined || o.code !== undefined || o.shortcode !== undefined
    || o.username !== undefined || (o.user && typeof o.user === 'object' && o.user.username !== undefined)
    || o.caption !== undefined || o.text !== undefined || o.media_type !== undefined
    || o.carousel_media !== undefined || o.video_versions !== undefined || o.image_versions2 !== undefined
  );
  // GraphQL thread: body.data.data.edges[].node.thread_items[].post.
  // When the envelope is present this path is authoritative (an empty list
  // means the shortcode matched nothing — it must NOT fall through to
  // treating the envelope object itself as a post).
  const conn = body && body.data && body.data.data;
  if (conn && Array.isArray(conn.edges)) {
    for (const edge of conn.edges) {
      const items = edge && edge.node && edge.node.thread_items;
      if (Array.isArray(items)) {
        for (const it of items) add(it && it.post);
      }
    }
    return posts;
  }
  // Fallbacks for a plain post object / other provider shapes — only if the
  // candidate actually looks like a post, never the envelope itself.
  const dataObj = body && body.data;
  if (isPostLike(dataObj)) { add(dataObj.media || dataObj); return posts; }
  if (dataObj && typeof dataObj === 'object' && isPostLike(dataObj.data)) {
    add(dataObj.data.media || dataObj.data);
    return posts;
  }
  if (body && typeof body === 'object') {
    if (Array.isArray(body)) { for (const p of body) if (isPostLike(p)) add(p); }
    else if (isPostLike(body)) add(body.media || body);
  }
  return posts;
}

function normalizeUpstream(body, shortcode) {
  const posts = collectPosts(body);
  if (!posts.length) {
    // The provider answered with its normal envelope (data/error/extensions
    // keys present) but matched no post: the shortcode is for a deleted,
    // private or nonexistent post. A response without the envelope at all
    // is an unrecognized shape (parse failure), not a missing post.
    if (body && typeof body === 'object' && ('data' in body || 'error' in body || 'extensions' in body)) {
      return { notFound: true };
    }
    return null;
  }
  // The requested post: match by shortcode, else first non-reply, else first.
  let post = posts.find(p => p.code === shortcode)
    || posts.find(p => p.text_post_app_info && p.text_post_app_info.is_reply === false)
    || posts[0];
  if (!post || typeof post !== 'object') return null;
  const recognizable = post.id || post.shortcode || post.code || post.username
    || (post.user && post.user.username) || post.caption || post.text
    || post.media_type !== undefined || post.carousel_media || post.carouselMedia
    || post.video_versions || post.image_versions2;
  if (!recognizable) return null;

  const media = postFromNode(post);
  const seen = new Set();
  const uniq = media.filter(m => { if (seen.has(m.url)) return false; seen.add(m.url); return true; });

  const user = post.user || post.owner || {};
  const username = user.username || post.username || '';
  const captionNode = post.caption;
  const caption = typeof captionNode === 'string' ? captionNode
    : (captionNode && typeof captionNode.text === 'string' ? captionNode.text : (post.text || ''));
  const taken = post.taken_at || post.timestamp || post.published_at || null;
  const published_at = typeof taken === 'number'
    ? new Date(taken * 1000).toISOString()
    : (typeof taken === 'string' ? taken : null);

  return {
    post: {
      shortcode: post.shortcode || post.code || shortcode || '',
      author: username ? '@' + username : '',
      caption: (caption || '').slice(0, 500),
      published_at,
    },
    media: uniq,
    has_media: uniq.length > 0,
  };
}

// Ledger writes for the Phase 2 usage ledger (best-effort: a ledger failure
// must never fail the user's request). Split in Phase 3 so one user request
// leaves exactly one downloads row (the user-facing outcome) while each
// upstream attempt leaves its own parse_calls row:
//   writeOutcome  — downloads (outcome) + daily_usage (per-IP per-day count)
//   writeParseCall — parse_calls (every upstream attempt; the daily report
//                    reconciles the vendor='rapidapi' rows against the KV
//                    pool counter, so every pool-consuming attempt must
//                    leave exactly one rapidapi row)
async function writeOutcome(env, ipHash, shortcode, mediaCount, status, src) {
  try {
    if (!env.DB) return;
    const now = new Date().toISOString();
    const day = now.slice(0, 10);
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO downloads (ip_hash, post_id, shortcode, media_count, status, created_at, referrer_host, ua_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(ipHash, shortcode, shortcode, mediaCount, status, now, (src && src.referrerHost) || null, (src && src.uaClass) || null),
      env.DB.prepare(
        'INSERT INTO daily_usage (ip_hash, date, count) VALUES (?, ?, 1) ON CONFLICT(ip_hash, date) DO UPDATE SET count = count + 1'
      ).bind(ipHash, day),
    ]);
  } catch { /* ledger is best-effort */ }
}

// Compact failure detail for parse_calls.detail (migration 003): supplier
// HTTP status / error code / classified reason, never URLs or secrets.
// Capped so a verbose supplier message cannot bloat the ledger.
function failureDetail(reason, status, code, msg) {
  const d = { reason: reason || 'unknown' };
  if (status) d.status = status;
  if (code) d.code = String(code).slice(0, 80);
  if (msg) d.msg = String(msg).slice(0, 200);
  return JSON.stringify(d).slice(0, 500);
}

async function writeParseCall(env, ipHash, ref, status, vendor, src, detail) {
  if (!env.DB) return;
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      'INSERT INTO parse_calls (source, ip_hash, ref, status, vendor, created_at, referrer_host, ua_class, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind('download', ipHash, ref, status, vendor || 'rapidapi', now, (src && src.referrerHost) || null, (src && src.uaClass) || null, detail || null).run();
  } catch {
    // detail column not migrated yet (or transient D1 error): retry without
    // it so the attempt still leaves its reconciliation row.
    try {
      await env.DB.prepare(
        'INSERT INTO parse_calls (source, ip_hash, ref, status, vendor, created_at, referrer_host, ua_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind('download', ipHash, ref, status, vendor || 'rapidapi', now, (src && src.referrerHost) || null, (src && src.uaClass) || null).run();
    } catch { /* ledger is best-effort */ }
  }
}

// Phase 3: spend 1 credit for a signed-in user. Returns
// { userId, grantId, balance } or null (not signed in / no balance / error).
async function trySpendCredit(env, request) {
  try {
    if (!env.DB) return null;
    const sess = await getSession(env.DB, request);
    if (!sess) return null;
    const spent = await spendCredit(env.DB, sess.user.id);
    if (!spent) return null;
    return { userId: sess.user.id, grantId: spent.grantId, balance: spent.balance };
  } catch { return null; }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return optionsResponse();
  if (request.method !== 'POST') return json({ error: 'Method not allowed. Use POST.', code: 'method_not_allowed' }, 405);

  let body;
  try { body = await request.json(); } catch {
    return json({ error: 'Invalid request body. Send JSON {"url": "https://www.threads.com/@user/post/CODE"}.', code: 'invalid_url' }, 400);
  }

  const shortcode = extractShortcode(body && body.url);
  if (!shortcode) {
    return json({ error: 'Please paste a public Threads post link, e.g. https://www.threads.com/@username/post/ABC123', code: 'invalid_url' }, 400);
  }
  const rawInput = typeof body.url === 'string' ? body.url.trim() : '';
  const postUrl = /^https?:\/\//i.test(rawInput) ? rawInput : 'https://' + rawInput;
  // Privacy-light source for the ledger: referrer host only + UA class
  // (see ./_lib/source.js). body.ref is the frontend's document.referrer.
  const src = requestSource(request, body && body.ref);

  const kv = env.THREADGRAB_KV;
  if (!kv) return json({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);

  // Fail-closed: any KV failure inside this block -> 503, no upstream spend.
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha256Hex('tg-dl:' + ip);
    const day = utcDay();
    const month = utcMonth();
    const dayKey = `dl:day:${ipHash}:${day}`;
    const monthKey = `dl:month:${month}`;
    const cacheKey = `dl:cache:${shortcode}`;
    const burstKey = `dl:burst:${ipHash}`;
    const cbPausedKey = 'dl:cb:paused';
    const cbCountKey = 'dl:cb:count';

    // Burst: 1 parse per 3s per IP (timestamp in KV, 60s TTL — see BURST_KEY_TTL)
    const lastBurst = await kv.get(burstKey);
    if (lastBurst && Date.now() - parseInt(lastBurst, 10) < BURST_MS) {
      return json({ error: 'Too many requests. Please wait a few seconds and try again.', code: 'burst', retry_after: 3 }, 429);
    }
    await kv.put(burstKey, String(Date.now()), { expirationTtl: BURST_KEY_TTL });

    // Circuit breaker: upstream 429 storm -> pause free parsing 15 min.
    // Answered as 429 (not 503) so the JSON error reaches the client.
    // Phase 3: when the EasyDown fallback is configured, a paused breaker
    // routes to the fallback instead of answering 429 here; without the key
    // this branch is byte-identical to Phase 2.
    const pausedUntil = await kv.get(cbPausedKey);
    const cbPaused = !!pausedUntil;
    const cbRetryAfter = cbPaused ? Math.max(1, Math.ceil((parseInt(pausedUntil, 10) - Date.now()) / 1000)) : 0;
    if (cbPaused && !env.EASYDOWN_API_KEY) {
      return json({ error: 'The parse service is busy right now. Please try again in a few minutes.', code: 'busy', retry_after: cbRetryAfter }, 429);
    }

    // Cost breaker (Phase 2): modeled cost = upstream parses x $0.004
    // (the plan's conservative assumption). Trips at $5/day or $30/month;
    // the thresholds are env vars, overridable at runtime via the KV keys
    // cfg:daily_breaker_usd / cfg:monthly_cap_usd (dry-run lever).
    // Checked BEFORE any upstream spend. Answered 429 with a distinct code.
    const costCfg = await getCostConfig(env);
    const costState = await getCostState(kv, day, month, costCfg.perParse);
    if (costState.costTodayUsd >= costCfg.dailyBreakerUsd) {
      await recordBreakerTrip(env, 'daily', costState.costTodayUsd, day);
      return json({ error: 'Free downloads are paused for today because the daily cost limit was reached. Please try again tomorrow.', code: 'cost_breaker', retry_after: secondsUntilMidnight(), reset_at: nextUtcMidnight().toISOString() }, 429);
    }
    if (costState.costMonthUsd >= costCfg.monthlyCapUsd) {
      await recordBreakerTrip(env, 'monthly', costState.costMonthUsd, day);
      return json({ error: "This month's free downloads are paused because the monthly cost limit was reached. Please try again next month.", code: 'monthly_cap', reset_at: nextMonthStart().toISOString() }, 429);
    }

    // Shared upstream pool: 100 calls / month (downloads + profile lookups).
    // Answered as 429 (quota) so the JSON error reaches the client.
    // Phase 3: when the fallback is configured, an exhausted pool routes to
    // the fallback instead of answering 429 here; without the key this
    // branch is byte-identical to Phase 2.
    let poolExhausted = false;
    if ((await kvCount(kv, monthKey)) >= MONTHLY_LIMIT) {
      if (!env.EASYDOWN_API_KEY) {
        return json({ error: "This month's free parse allowance is used up. Please try again next month.", code: 'monthly_limit', remaining: 0, reset_at: nextMonthStart().toISOString() }, 429);
      }
      poolExhausted = true;
    }

    // Daily limit: 3 / IP / day. Phase 3: a signed-in user with a credit
    // balance may spend 1 credit to keep going (the spend happens here, so
    // a cache hit below also consumes the credit — same rule as the free
    // daily count, which cache hits also consume).
    const usedToday = await kvCount(kv, dayKey);
    const resetAt = nextUtcMidnight().toISOString();
    let spentCredit = null;
    if (usedToday >= DAILY_LIMIT) {
      spentCredit = await trySpendCredit(env, request);
      if (!spentCredit) {
        return json({ error: 'You have used your 3 free downloads for today. Try again tomorrow.', code: 'daily_limit', remaining: 0, reset_at: resetAt }, 429);
      }
    }

    // Cache (6h). An entry whose CDN links have expired is re-parsed.
    const cachedRaw = await kv.get(cacheKey);
    if (cachedRaw) {
      try {
        const cached = JSON.parse(cachedRaw);
        if (cached && Array.isArray(cached.media) && !cached.media.some(m => linkExpired(m.url))) {
          await kvIncr(kv, dayKey, secondsUntilMidnight());
          const cachedResult = { ...cached, cached: true, remaining: Math.max(0, DAILY_LIMIT - usedToday - 1), reset_at: resetAt };
          if (spentCredit) { cachedResult.credits_spent = true; cachedResult.credits_remaining = spentCredit.balance; }
          return json(cachedResult);
        }
      } catch { /* fall through to re-parse */ }
    }

    // Upstream credentials live only in Pages env vars — never in code/repo.
    if (!env.RAPIDAPI_HOST || !env.RAPIDAPI_KEY) {
      return json({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);
    }

    // Phase 3: EasyDown fallback attempt. Only when the key is set (checked
    // by the caller) and the fallback budget allows: today's cost + $0.02
    // must stay under the daily breaker, and the month's cost + $0.02 under
    // the monthly cap. The fallback cost is charged up-front in cost units
    // so the breakers see it even if the attempt fails midway. Leaves its
    // own parse_calls row (vendor 'easydown'); never touches the RapidAPI
    // monthly pool. Returns the parsed result or null.
    // Returns { parsed } on success, { failure } when EasyDown answered
    // with a classified failure (reason drives the user-facing message),
    // or null when the fallback never ran (no key / budget).
    const tryFallback = async () => {
      if (!env.EASYDOWN_API_KEY) return null;
      try {
        const cfg = await getCostConfig(env);
        const state = await getCostState(kv, day, month, cfg.perParse);
        if (state.costTodayUsd + EASYDOWN_COST_PER_PARSE_USD > cfg.dailyBreakerUsd) return null;
        if (state.costMonthUsd + EASYDOWN_COST_PER_PARSE_USD > cfg.monthlyCapUsd) return null;
      } catch { return null; }
      try {
        await kvIncrBy(kv, costDayKey(day), EASYDOWN_COST_UNITS, secondsUntilMidnight());
        await kvIncrBy(kv, costMonthUnitsKey(month), EASYDOWN_COST_UNITS, secondsUntilNextMonth());
      } catch { /* cost accounting is best-effort; the parse still proceeds */ }
      const fb = await tryEasyDownParse(env, postUrl, shortcode);
      if (fb && fb.ok) {
        await writeParseCall(env, ipHash, shortcode, 'ok', 'easydown', src);
        return { parsed: fb.parsed };
      }
      if (fb) {
        await writeParseCall(env, ipHash, shortcode, 'parse_failed', 'easydown', src,
          failureDetail(fb.reason, fb.status, fb.code, fb.msg));
        return { failure: fb };
      }
      return null;
    };

    // Dual-route (2026-12-30): direct anonymous GraphQL first (free,
    // ~0.6s median in pilot), existing RapidAPI -> EasyDown chain as
    // fallback on any direct failure. Direct has its own breaker: 5
    // consecutive our-side failures (http/graphql/timeout/network — the
    // doc_id-drift signature) pause direct for 30 min, all traffic then
    // goes through the paid chain; post-side answers (not_found /
    // no_media) never trip it. Kill switch: env DIRECT_DISABLED=1 or KV
    // dl:direct:paused. Free limit unchanged (3/day/IP).
    let directParsed = null;
    if (!env.DIRECT_DISABLED && !(await kv.get('dl:direct:paused'))) {
      const dr = await tryDirectParse(kv, shortcode);
      if (dr.ok) {
        directParsed = dr.parsed;
        try { await kv.delete('dl:direct:failcount'); } catch { /* best-effort */ }
        await writeParseCall(env, ipHash, shortcode, 'ok', 'direct', src,
          failureDetail('via_' + dr.via, 200, '', dr.ms + 'ms'));
      } else {
        const postSide = dr.reason === 'not_found' || dr.reason === 'no_media';
        await writeParseCall(env, ipHash, shortcode,
          postSide ? dr.reason : 'parse_failed', 'direct', src,
          failureDetail(dr.reason, 0, '', (dr.detail || '') + ' ' + dr.ms + 'ms'));
        if (!postSide) {
          const n = await kvIncr(kv, 'dl:direct:failcount', DIRECT_CB_PAUSE_TTL);
          if (n >= DIRECT_CB_MAX_FAILS) {
            await kv.put('dl:direct:paused', String(Date.now() + DIRECT_CB_PAUSE_TTL * 1000),
              { expirationTtl: DIRECT_CB_PAUSE_TTL });
            try { await kv.delete('dl:direct:failcount'); } catch { /* best-effort */ }
          }
        }
      }
    }

    // Reserve one monthly pool slot + cost counters, then call upstream.
    // Both counters count attempts (the ledger records the same attempt),
    // so the daily report can reconcile KV against D1 exactly. Skipped when
    // no primary attempt will happen (pool exhausted / breaker paused).
    if (!directParsed && !poolExhausted && !cbPaused) {
      await kvIncr(kv, monthKey, secondsUntilNextMonth());
      await kvIncr(kv, costDayKey(day), secondsUntilMidnight());
      await kvIncr(kv, costMonthUnitsKey(month), secondsUntilNextMonth());
    }

    let parsed = directParsed;
    let viaDirect = !!directParsed;
    let viaFallback = false;
    let failResp = null; // { status, body } — returned if no fallback succeeds
    let primaryStatus = null; // parse_calls status for the primary attempt
    let primaryDetail = null; // parse_calls.detail JSON for the primary attempt

    if (!parsed && !poolExhausted && !cbPaused) {
      // --- Primary attempt (RapidAPI) ---
      let upstream = null;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
        try {
          upstream = await fetch(`https://${env.RAPIDAPI_HOST}/media/shortcode`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-rapidapi-host': env.RAPIDAPI_HOST,
              'x-rapidapi-key': env.RAPIDAPI_KEY,
            },
            body: JSON.stringify({ shortcode }),
            signal: ctrl.signal,
          });
        } finally { clearTimeout(timer); }
      } catch (e) {
        failResp = { status: 502, body: { error: 'Failed to parse this post. Please try again later.', code: 'parse_failed' } };
        primaryStatus = 'parse_failed';
        primaryDetail = failureDetail('network', 0, '', e && e.name === 'AbortError' ? 'timeout' : '');
      }

      if (!failResp && upstream) {
        if (upstream.status === 429) {
          // Circuit breaker: 2 consecutive upstream 429s -> pause 15 min
          const n = await kvIncr(kv, cbCountKey, CB_PAUSE_TTL);
          if (n >= CB_MAX_429) {
            await kv.put(cbPausedKey, String(Date.now() + CB_PAUSE_TTL * 1000), { expirationTtl: CB_PAUSE_TTL });
          }
          failResp = { status: 429, body: { error: 'The parse service is busy right now. Please try again in a few minutes.', code: 'busy', retry_after: 60 } };
          primaryStatus = 'upstream_busy';
          primaryDetail = failureDetail('upstream_busy', 429, '', '');
        } else if (upstream.status === 404) {
          // A missing post is not a fallback case: EasyDown would fail too.
          // No credit refund (bad link counts, same as the free daily count).
          await kvIncr(kv, dayKey, secondsUntilMidnight());
          await writeOutcome(env, ipHash, shortcode, 0, 'not_found', src);
          await writeParseCall(env, ipHash, shortcode, 'not_found', 'rapidapi', src);
          return json({ error: 'Post not found. It may have been deleted or set to private.', code: 'not_found' }, 404);
        } else if (!upstream.ok) {
          failResp = { status: 502, body: { error: 'Failed to parse this post. Please try again later.', code: 'parse_failed' } };
          primaryStatus = 'parse_failed';
          primaryDetail = failureDetail('upstream_error', upstream.status, '', '');
        } else {
          let upBody;
          try { upBody = await upstream.json(); } catch {
            failResp = { status: 502, body: { error: 'Failed to parse this post. Please try again later.', code: 'parse_failed' } };
            primaryStatus = 'parse_failed';
            primaryDetail = failureDetail('invalid_json', upstream.status, '', '');
          }
          if (!failResp) {
            if (upBody && (upBody.error || upBody.status === 'error')) {
              const msg = String((upBody.error && upBody.error.message) || upBody.message || upBody.error || '');
              if (/not found|private|unavailable|does not exist/i.test(msg)) {
                await kvIncr(kv, dayKey, secondsUntilMidnight());
                await writeOutcome(env, ipHash, shortcode, 0, 'not_found', src);
                await writeParseCall(env, ipHash, shortcode, 'not_found', 'rapidapi', src);
                return json({ error: 'Post not found. It may have been deleted or set to private.', code: 'not_found' }, 404);
              }
              failResp = { status: 502, body: { error: 'Failed to parse this post. Please try again later.', code: 'parse_failed' } };
              primaryStatus = 'parse_failed';
              primaryDetail = failureDetail('upstream_error', upstream.status, '', msg);
            } else {
              const p = normalizeUpstream(upBody, shortcode);
              if (!p) {
                failResp = { status: 502, body: { error: 'Failed to parse this post. Please try again later.', code: 'parse_failed' } };
                primaryStatus = 'parse_failed';
                primaryDetail = failureDetail('unrecognized_shape', upstream.status, '', '');
              } else if (p.notFound) {
                await kvIncr(kv, dayKey, secondsUntilMidnight());
                await writeOutcome(env, ipHash, shortcode, 0, 'not_found', src);
                await writeParseCall(env, ipHash, shortcode, 'not_found', 'rapidapi', src);
                return json({ error: 'Post not found. It may have been deleted or set to private.', code: 'not_found' }, 404);
              } else {
                parsed = p;
              }
            }
          }
        }
      }
    } else if (!parsed) {
      // No primary attempt (pool exhausted or breaker paused): the fallback
      // is the only way to serve this request.
      failResp = cbPaused
        ? { status: 429, body: { error: 'The parse service is busy right now. Please try again in a few minutes.', code: 'busy', retry_after: cbRetryAfter } }
        : { status: 429, body: { error: "This month's free parse allowance is used up. Please try again next month.", code: 'monthly_limit', remaining: 0, reset_at: nextMonthStart().toISOString() } };
      primaryStatus = null;
    }

    // EasyDown fallback on any our-side primary failure (or when no primary
    // attempt happened). A primary 404/not_found never reaches here.
    let fbFailure = null;
    if (!parsed && failResp) {
      const fb = await tryFallback();
      if (fb && fb.parsed) { parsed = fb.parsed; viaFallback = true; }
      else if (fb && fb.failure) fbFailure = fb.failure;
    }

    // Text-only post via the primary: parsed fine but carries no media.
    // Answer with the clear no-media message instead of an empty success.
    if (parsed && !parsed.has_media) {
      await writeOutcome(env, ipHash, shortcode, 0, 'no_media', src);
      if (primaryStatus) {
        await writeParseCall(env, ipHash, shortcode, primaryStatus, 'rapidapi', src, primaryDetail);
      } else if (!viaFallback) {
        await writeParseCall(env, ipHash, shortcode, 'ok', 'rapidapi', src,
          failureDetail('no_media', 200, '', ''));
      }
      if (spentCredit) await refundCredit(env.DB, spentCredit.userId, spentCredit.grantId);
      return json({ error: 'This post has no video or photos to download — it looks like a text-only post.', code: 'no_media' }, 422);
    }

    if (!parsed) {
      // Final failure: ledger for the primary attempt (if one happened) and
      // refund a spent credit — a failure must never eat a paid credit or
      // the free daily count. (Primary 404s return earlier and keep both,
      // same as before; fallback-classified failures refund like outages.)
      // When EasyDown classified the post itself (deleted/private or
      // text-only), say so instead of the generic parse/busy message.
      let outcomeStatus = primaryStatus;
      if (fbFailure && fbFailure.reason === 'not_found') {
        failResp = { status: 404, body: { error: 'Post not found. It may have been deleted or set to private.', code: 'not_found' } };
        outcomeStatus = 'not_found';
      } else if (fbFailure && fbFailure.reason === 'no_media') {
        failResp = { status: 422, body: { error: 'This post has no video or photos to download — it looks like a text-only post.', code: 'no_media' } };
        outcomeStatus = 'no_media';
      }
      if (primaryStatus) {
        await writeOutcome(env, ipHash, shortcode, 0, outcomeStatus, src);
        await writeParseCall(env, ipHash, shortcode, primaryStatus, 'rapidapi', src, primaryDetail);
      } else if (outcomeStatus) {
        await writeOutcome(env, ipHash, shortcode, 0, outcomeStatus, src);
      }
      if (spentCredit) await refundCredit(env.DB, spentCredit.userId, spentCredit.grantId);
      return json(failResp.body, failResp.status);
    }

    // Success: count toward the day, cache 6h, reset the breaker, ledger.
    await kvIncr(kv, dayKey, secondsUntilMidnight());
    if (!viaFallback && !viaDirect) {
      try { await kv.delete(cbCountKey); } catch { /* best-effort */ }
    }
    const result = {
      post: parsed.post,
      media: parsed.media,
      has_media: parsed.has_media,
      cached: false,
      remaining: Math.max(0, DAILY_LIMIT - usedToday - 1),
      reset_at: resetAt,
    };
    if (viaFallback) result.via_fallback = true;
    if (viaDirect) result.via_direct = true;
    if (spentCredit) { result.credits_spent = true; result.credits_remaining = spentCredit.balance; }
    try {
      await kv.put(cacheKey, JSON.stringify({ post: parsed.post, media: parsed.media, has_media: parsed.has_media }), { expirationTtl: CACHE_TTL });
    } catch { /* cache is best-effort */ }
    await writeOutcome(env, ipHash, shortcode, parsed.media.length, 'ok', src);
    if (primaryStatus) {
      await writeParseCall(env, ipHash, shortcode, primaryStatus, 'rapidapi', src, primaryDetail);
    } else if (!viaFallback && !viaDirect) {
      await writeParseCall(env, ipHash, shortcode, 'ok', 'rapidapi', src);
    }
    // The fallback attempt's own parse_calls row ('ok', vendor easydown) was
    // already written inside tryFallback.
    return json(result);
  } catch (e) {
    // Fail-closed: any unexpected error (incl. KV failure) -> 503.
    // Logged so wrangler tail can show the cause (message only, no secrets).
    try { console.error('[download] fail-closed:', e && e.message); } catch { /* ignore */ }
    return json({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);
  }
}
