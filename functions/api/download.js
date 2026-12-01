// POST /api/download — ThreadGrab Phase 1.
// Parses a public Threads post via RapidAPI ("Threads Media Download",
// POST /media/shortcode) and returns direct CDN links for its video/photos.
//
// Limits (all enforced in KV, fail-closed):
//   - 3 free downloads / IP / day (UTC day). Failed parses of an invalid /
//     deleted / private post count toward the day; our-side failures (upstream
//     429 / 5xx, network) do not.
//   - Shared upstream pool: 100 RapidAPI calls / month, counted across this
//     endpoint AND /api/profile (they share one free tier). 429 from upstream
//     twice in a row pauses free parsing for 15 minutes (circuit breaker).
//   - Burst: 1 parse / 3s / IP.
// Media is never stored: only the parse-result JSON is cached in KV (6h) and
// CDN links are handed to the browser. Expired CDN links (Meta `oe` param)
// inside a cached entry force a re-parse.
// Daily $5 cost breaker and D1 quota ledger are Phase 2 — not implemented
// here (only a best-effort `downloads` row is written for the future ledger).

const DAILY_LIMIT = 3;
const MONTHLY_LIMIT = 100;
const CACHE_TTL = 6 * 60 * 60; // 6h
const BURST_MS = 3000; // 1 parse per 3s per IP
const BURST_KEY_TTL = 60; // KV expirationTtl minimum is 60s, so the burst
// key stores the last-request timestamp (checked against BURST_MS) instead
// of relying on a 3s TTL — a sub-60s expirationTtl makes kv.put throw.
const CB_PAUSE_TTL = 15 * 60; // 15 min
const CB_MAX_429 = 2; // consecutive upstream 429s before pausing
const UPSTREAM_TIMEOUT_MS = 20000;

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
function secondsUntilMidnight() {
  return Math.max(60, Math.floor((nextUtcMidnight() - Date.now()) / 1000));
}
function secondsUntilNextMonth() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return Math.max(60, Math.floor((next - now) / 1000));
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
// The provider returns a post object with Instagram-shaped media fields.
// Several shapes are accepted so a minor provider change doesn't break us.
function pickBest(cands) {
  let best = null;
  for (const c of cands || []) {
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

function normalizeUpstream(body) {
  const root = body && typeof body === 'object' ? (body.data ?? body) : null;
  if (!root || typeof root !== 'object') return null;
  const post = Array.isArray(root) ? root[0] : (root.media || root);
  if (!post || typeof post !== 'object') return null;
  // A recognizable post must carry at least one of these; anything else is
  // an unrecognized shape (caller returns 502 with the top-level keys).
  const recognizable = post.id || post.shortcode || post.code || post.username
    || (post.user && post.user.username) || post.caption || post.text
    || post.media_type !== undefined || post.carousel_media || post.carouselMedia
    || post.video_versions || post.image_versions2;
  if (!recognizable) return null;

  const media = [];
  const carousel = post.carousel_media || post.carouselMedia || [];
  if (Array.isArray(carousel) && carousel.length) {
    for (const child of carousel) media.push(...mediaFromNode(child));
  } else {
    media.push(...mediaFromNode(post));
  }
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
      shortcode: post.shortcode || post.code || '',
      author: username ? '@' + username : '',
      caption: (caption || '').slice(0, 500),
      published_at,
    },
    media: uniq,
    has_media: uniq.length > 0,
  };
}

// Best-effort ledger row for the Phase 2 usage ledger. Never fails the request.
async function writeLedger(env, ipHash, shortcode, mediaCount, status) {
  try {
    if (!env.DB) return;
    await env.DB.prepare(
      'INSERT INTO downloads (ip_hash, post_id, shortcode, media_count, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(ipHash, shortcode, shortcode, mediaCount, status, new Date().toISOString()).run();
  } catch { /* ledger is best-effort */ }
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return optionsResponse();
  if (request.method !== 'POST') return json({ error: 'Method not allowed. Use POST.' }, 405);

  // TEMP DIAGNOSTIC: ?diag502=1 returns a 502 JSON without touching KV/upstream
  if (new URL(request.url).searchParams.get('diag502') === '1') {
    return json({ error: 'diag 502 test', upstream_keys: ['a', 'b'] }, 502);
  }

  let body;
  try { body = await request.json(); } catch {
    return json({ error: 'Invalid request body. Send JSON {"url": "https://www.threads.com/@user/post/CODE"}.' }, 400);
  }

  const shortcode = extractShortcode(body && body.url);
  if (!shortcode) {
    return json({ error: 'Please paste a public Threads post link, e.g. https://www.threads.com/@username/post/ABC123' }, 400);
  }

  const kv = env.THREADGRAB_KV;
  if (!kv) return json({ error: 'Service temporarily unavailable. Please try again later.' }, 503);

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
      return json({ error: 'Too many requests. Please wait a few seconds and try again.', retry_after: 3 }, 429);
    }
    await kv.put(burstKey, String(Date.now()), { expirationTtl: BURST_KEY_TTL });

    // Circuit breaker: upstream 429 storm -> pause free parsing 15 min
    const pausedUntil = await kv.get(cbPausedKey);
    if (pausedUntil) {
      const retry = Math.max(1, Math.ceil((parseInt(pausedUntil, 10) - Date.now()) / 1000));
      return json({ error: 'The parse service is busy right now. Please try again in a few minutes.', retry_after: retry }, 503);
    }

    // Shared upstream pool: 100 calls / month (downloads + profile lookups)
    if ((await kvCount(kv, monthKey)) >= MONTHLY_LIMIT) {
      return json({ error: "This month's free parse allowance is used up. Please try again next month." }, 503);
    }

    // Daily limit: 3 / IP / day
    const usedToday = await kvCount(kv, dayKey);
    const resetAt = nextUtcMidnight().toISOString();
    if (usedToday >= DAILY_LIMIT) {
      return json({ error: 'You have used your 3 free downloads for today. Try again tomorrow.', remaining: 0, reset_at: resetAt }, 429);
    }

    // Cache (6h). An entry whose CDN links have expired is re-parsed.
    const cachedRaw = await kv.get(cacheKey);
    if (cachedRaw) {
      try {
        const cached = JSON.parse(cachedRaw);
        if (cached && Array.isArray(cached.media) && !cached.media.some(m => linkExpired(m.url))) {
          await kvIncr(kv, dayKey, secondsUntilMidnight());
          return json({ ...cached, cached: true, remaining: Math.max(0, DAILY_LIMIT - usedToday - 1), reset_at: resetAt });
        }
      } catch { /* fall through to re-parse */ }
    }

    // Upstream credentials live only in Pages env vars — never in code/repo.
    if (!env.RAPIDAPI_HOST || !env.RAPIDAPI_KEY) {
      return json({ error: 'Service temporarily unavailable. Please try again later.' }, 503);
    }

    // Reserve one monthly pool slot, then call upstream.
    await kvIncr(kv, monthKey, secondsUntilNextMonth());

    let upstream;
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
      console.log('[dl] fetch threw:', e && e.message);
      return json({ error: 'Failed to parse this post. Please try again later.' }, 502);
    }
    console.log('[dl] upstream status:', upstream.status, 'ct:', upstream.headers.get('content-type'));

    if (upstream.status === 429) {
      // Circuit breaker: 2 consecutive upstream 429s -> pause 15 min
      const n = await kvIncr(kv, cbCountKey, CB_PAUSE_TTL);
      if (n >= CB_MAX_429) {
        await kv.put(cbPausedKey, String(Date.now() + CB_PAUSE_TTL * 1000), { expirationTtl: CB_PAUSE_TTL });
      }
      return json({ error: 'The parse service is busy right now. Please try again in a few minutes.' }, 503);
    }
    if (upstream.status === 404) {
      await kvIncr(kv, dayKey, secondsUntilMidnight());
      await writeLedger(env, ipHash, shortcode, 0, 'not_found');
      return json({ error: 'Post not found. It may have been deleted or set to private.' }, 404);
    }
    if (!upstream.ok) {
      console.log('[dl] branch not-ok status', upstream.status);
      return json({ error: 'Failed to parse this post. Please try again later.' }, 502);
    }

    let upBody;
    try { upBody = await upstream.json(); } catch {
      console.log('[dl] branch bad-json');
      return json({ error: 'Failed to parse this post. Please try again later.' }, 502);
    }
    console.log('[dl] upstream body keys:', Object.keys(upBody || {}).join(','), 'len:', JSON.stringify(upBody || {}).length);
    const keysDeep = (v, depth) => {
      if (depth <= 0 || v === null || typeof v !== 'object') return Array.isArray(v) ? ('[array:' + v.length + ']') : typeof v;
      if (Array.isArray(v)) return v.slice(0, 3).map(x => keysDeep(x, depth - 1));
      const out = {};
      for (const k of Object.keys(v).slice(0, 25)) out[k] = keysDeep(v[k], depth - 1);
      return out;
    };
    console.log('[dl] data-shape:', JSON.stringify(keysDeep(upBody.data, 5)));
    if (upBody.data && Array.isArray(upBody.data.edges)) {
      const keysDeep2 = (v, depth) => {
        if (depth <= 0 || v === null || typeof v !== 'object') return Array.isArray(v) ? ('[array:' + v.length + ']') : typeof v;
        if (Array.isArray(v)) return v.slice(0, 2).map(x => keysDeep2(x, depth - 1));
        const out = {};
        for (const k of Object.keys(v).slice(0, 30)) out[k] = keysDeep2(v[k], depth - 1);
        return out;
      };
      upBody.data.edges.forEach((e, i) => {
        const n = e && e.node;
        console.log('[dl] edge', i, 'typename:', n && n.__typename, 'items:', n && n.thread_items && n.thread_items.length);
        if (n && n.thread_items && n.thread_items[0]) {
          console.log('[dl] edge', i, 'item0-shape:', JSON.stringify(keysDeep2(n.thread_items[0], 4)));
        }
      });
    }
    console.log('[dl] error-field:', JSON.stringify(upBody.error));

    // TEMP DIAGNOSTIC: ?diagshape=1 returns the upstream structure (keys only) as 200 JSON
    if (new URL(request.url).searchParams.get('diagshape') === '1') {
      const kd = (v, depth) => {
        if (depth <= 0 || v === null || typeof v !== 'object') return Array.isArray(v) ? ('[array:' + v.length + ']') : typeof v;
        if (Array.isArray(v)) return v.slice(0, 3).map(x => kd(x, depth - 1));
        const out = {};
        for (const k of Object.keys(v).slice(0, 40)) out[k] = kd(v[k], depth - 1);
        return out;
      };
      return json({ shape: kd(upBody && upBody.data && upBody.data.data, 8) });
    }

    // Provider-level error inside a 200 body
    if (upBody && (upBody.error || upBody.status === 'error')) {
      const msg = String((upBody.error && upBody.error.message) || upBody.message || upBody.error || '');
      if (/not found|private|unavailable|does not exist/i.test(msg)) {
        await kvIncr(kv, dayKey, secondsUntilMidnight());
        await writeLedger(env, ipHash, shortcode, 0, 'not_found');
        return json({ error: 'Post not found. It may have been deleted or set to private.' }, 404);
      }
      return json({ error: 'Failed to parse this post. Please try again later.' }, 502);
    }

    const parsed = normalizeUpstream(upBody);
    console.log('[dl] normalized:', parsed ? ('media=' + parsed.media.length) : 'null');
    if (!parsed) {
      // Unrecognized upstream shape — surface only the top-level keys so the
      // normalizer can be fixed without exposing upstream content.
      return json({ error: 'Failed to parse this post. Please try again later.', upstream_keys: Object.keys(upBody || {}) }, 502);
    }
    parsed.post.shortcode = parsed.post.shortcode || shortcode;

    // Success: count toward the day, cache 6h, reset the breaker, ledger.
    await kvIncr(kv, dayKey, secondsUntilMidnight());
    try { await kv.delete(cbCountKey); } catch { /* best-effort */ }
    const result = {
      post: parsed.post,
      media: parsed.media,
      has_media: parsed.has_media,
      cached: false,
      remaining: Math.max(0, DAILY_LIMIT - usedToday - 1),
      reset_at: resetAt,
    };
    try {
      await kv.put(cacheKey, JSON.stringify({ post: parsed.post, media: parsed.media, has_media: parsed.has_media }), { expirationTtl: CACHE_TTL });
    } catch { /* cache is best-effort */ }
    await writeLedger(env, ipHash, shortcode, parsed.media.length, 'ok');
    return json(result);
  } catch (e) {
    // Fail-closed: any unexpected error (incl. KV failure) -> 503.
    // Logged so wrangler tail can show the cause (message only, no secrets).
    try { console.error('[download] fail-closed:', e && e.message); } catch { /* ignore */ }
    return json({ error: 'Service temporarily unavailable. Please try again later.' }, 503);
  }
}
