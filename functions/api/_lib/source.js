// Privacy-light source logging for the D1 usage ledger (2026-12-14).
//
// Records only WHERE a parse/download request came from, coarsely:
//   referrerHost — hostname only (e.g. "google.com"), never the full URL,
//                  path, or query string. Null for direct visits and for
//                  internal navigation (our own hosts), so the daily
//                  report can show external sources vs direct/internal.
//   uaClass      — "browser" | "mobile" | "bot" | "other". The raw
//                  User-Agent string is never stored.
//
// The API request's own Referer header only names the ThreadGrab page the
// fetch came from, so the frontend also sends document.referrer (the page
// that linked to us) — as `ref` in the /api/download JSON body and as the
// X-TG-Ref header on /api/profile. That value is client-supplied and thus
// spoofable; it is analytics-only, host-sanitised below, and never used
// for auth, quota, or billing decisions.

const BOT_RE = /bot|crawl|spider|slurp|headless|curl|wget|python|scrapy|httpclient|okhttp|go-http|libwww|phantom|puppeteer|playwright|semrush|ahrefs|mj12|dotbot|bingpreview|facebookexternalhit|twitterbot|discordbot|telegrambot/;
const MOBILE_RE = /mobile|android|iphone|ipod|ipad|tablet|windows phone/;
const BROWSER_RE = /mozilla|applewebkit|chrome|safari|firefox|edg\/|opera/;

export function referrerHost(value) {
  if (!value || typeof value !== 'string') return null;
  let host;
  try {
    host = new URL(value.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  if (!host || host.length > 100 || !/^[a-z0-9.-]+$/.test(host)) return null;
  // Internal navigation is not an acquisition source.
  if (host === 'threadgrab.com' || host.endsWith('.threadgrab.com') || host.endsWith('.pages.dev')) return null;
  return host;
}

export function uaClass(ua) {
  const s = (ua || '').toLowerCase();
  if (!s) return 'other';
  if (BOT_RE.test(s)) return 'bot';
  if (MOBILE_RE.test(s)) return 'mobile';
  if (BROWSER_RE.test(s)) return 'browser';
  return 'other';
}

// clientReferrer: document.referrer as sent by the frontend (may be '').
// Falls back to the request Referer header (direct API callers).
export function requestSource(request, clientReferrer) {
  const host = referrerHost(clientReferrer)
    || referrerHost(request.headers.get('x-tg-ref'))
    || referrerHost(request.headers.get('referer'));
  return { referrerHost: host, uaClass: uaClass(request.headers.get('user-agent')) };
}
