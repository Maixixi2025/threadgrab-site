// EasyDown cold-fallback client (ThreadGrab Phase 3).
//
// EasyDown is the backup parser, used ONLY when the primary RapidAPI
// supplier fails on our side (429 / 5xx / network error / unparseable body)
// and the fallback budget allows it. It is never the default: without an
// EASYDOWN_API_KEY Pages variable the fallback stays off and download
// behaviour is byte-identical to Phase 2.
//
// API (verified against the official OpenAPI spec, api.easydown.org,
// 2026-12-02):
//   POST https://api.easydown.org/api/v1/platforms/threads/parse
//   Authorization: Bearer <EASYDOWN_API_KEY>
//   Body: {"url": "<public Threads post URL>"}
//   200: {status: 200, msg: "success",
//         data: {media: {images: [{url,width,height}],
//                        videos: [{url,quality,mimeType,width,height,hasAudio,source,headers?}],
//                        audios: [...]},
//                platformData: {id, code, text, user: {username}, ...},
//                platformDataVersion: "1"}}
//   4XX/5XX: {status, data: null, msg, code} — no credit is charged.
//   Threads costs 2 credits per successful parse (0 on failure).
//
// Cost: the cheapest realistic plan is ~$0.01/parse (monthly Pro), the
// one-time Starter is $0.036/parse. We budget the fallback at $0.02/parse
// (Starter monthly rate) — conservative for the monthly plans, and the
// daily/monthly breakers still cap total spend. In $0.004 model-cost units
// (see ./cost.js) one fallback parse = 5 units.

export const EASYDOWN_COST_PER_PARSE_USD = 0.02;
export const EASYDOWN_COST_UNITS = 5; // 0.02 / 0.004
export const EASYDOWN_TIMEOUT_MS = 20000;

function qualityLabel(width) {
  if (!width) return 'original';
  if (width >= 1080) return '1080p';
  if (width >= 720) return '720p';
  return width + 'p';
}

// Normalise an EasyDown platform response into the same shape
// /api/download returns for the primary supplier:
//   { post: {shortcode, author, caption, published_at}, media: [...], has_media }
// Returns null when the response carries no usable media (or is for a
// different post than requested — the shortcode must match when present).
// Note: EasyDown documents no publication timestamp for Threads posts, so
// published_at is null and the homepage hides the date line.
export function normalizeEasyDown(data, shortcode) {
  if (!data || typeof data !== 'object') return null;
  const pd = data.platformData || {};
  if (pd.code && shortcode && pd.code !== shortcode) return null;
  const media = data.media || {};
  const items = [];
  const seen = new Set();
  for (const im of Array.isArray(media.images) ? media.images : []) {
    if (!im || typeof im.url !== 'string' || seen.has(im.url)) continue;
    seen.add(im.url);
    items.push({ type: 'image', quality: 'original', width: im.width || 0, height: im.height || 0, url: im.url });
  }
  for (const v of Array.isArray(media.videos) ? media.videos : []) {
    if (!v || typeof v.url !== 'string' || seen.has(v.url)) continue;
    seen.add(v.url);
    items.push({ type: 'video', quality: v.quality || qualityLabel(v.width), width: v.width || 0, height: v.height || 0, url: v.url });
  }
  if (!items.length) return null;
  const user = pd.user || {};
  const username = user.username || '';
  return {
    post: {
      shortcode: pd.code || shortcode || '',
      author: username ? '@' + username : '',
      caption: typeof pd.text === 'string' ? pd.text.slice(0, 500) : '',
      published_at: null,
    },
    media: items,
    has_media: items.length > 0,
  };
}

// One fallback attempt. Returns:
//   null                       — fallback not configured (no key)
//   { ok: true, parsed }       — EasyDown parsed the post
//   { ok: false, status, code }— EasyDown answered an error (no charge per docs)
//   { ok: false, status: 0 }   — network/timeout (no charge)
//   { ok: false, empty: true } — 200 but no usable media (may have been
//                                charged; the caller still counts the cost)
export async function tryEasyDownParse(env, url, shortcode) {
  if (!env.EASYDOWN_API_KEY) return null;
  let res;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), EASYDOWN_TIMEOUT_MS);
    try {
      res = await fetch('https://api.easydown.org/api/v1/platforms/threads/parse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.EASYDOWN_API_KEY}`,
        },
        body: JSON.stringify({ url }),
        signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
  } catch {
    return { ok: false, status: 0 };
  }
  if (!res.ok) {
    let code = '';
    try { const b = await res.json(); code = (b && b.code) || ''; } catch { /* ignore */ }
    return { ok: false, status: res.status, code };
  }
  let body;
  try { body = await res.json(); } catch { return { ok: false, status: res.status }; }
  if (!body || body.status !== 200 || !body.data) return { ok: false, status: res.status };
  const parsed = normalizeEasyDown(body.data, shortcode);
  if (!parsed) return { ok: false, status: res.status, empty: true };
  return { ok: true, parsed };
}
