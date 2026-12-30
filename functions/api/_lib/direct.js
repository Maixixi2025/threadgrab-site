// Direct anonymous GraphQL parser (ThreadGrab dual-route, 2026-12-30).
//
// Reads a single user-submitted public Threads post via the web client's
// own BarcelonaPostPageDirectQuery with an anonymous csrftoken. No login,
// no crawler-UA impersonation, no batch fetching. Shadow pilot 2026-12-30:
// 88/90 posts resolved from the Worker egress, 0 wrong-media (exact
// shortcode match only — never falls back to another post in the thread).
//
// Media extraction order per node: carousel > video > image >
// linked_inline_media (IG Reel/photo embedded in a text post) >
// share_info quoted_attachment_post / quoted_post / reposted_post
// (quote/repost: the media lives on the quoted post; verified
// 2026-12-30 on DhOkh5VkhuY, whose quoted_attachment_post carries the
// video). Recursion depth-capped; carousel children extracted in order.
//
// doc_id / relay providers drift with Threads frontend releases. The
// doc_id can be hot-overridden via KV key cfg:direct_doc_id without a
// deploy; graphql_errors failures feed the caller's circuit breaker, so
// drift pauses direct and traffic falls back to EasyDown automatically.

export const DIRECT_TIMEOUT_MS = 4000; // whole attempt: csrf mint + query
const DEFAULT_DOC_ID = '27419285281047858'; // BarcelonaPostPageDirectQuery
const X_IG_APP_ID = '238260118697367';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROVIDERS = [
  'BarcelonaHasPermalinkIndentation', 'BarcelonaIsLoggedIn', 'BarcelonaHasPostAuthorNotifControls',
  'BarcelonaShouldShowFediverseM1Features', 'BarcelonaHasPermalinkPodcastCard', 'BarcelonaHasDearAlgoConsumption',
  'BarcelonaHasEventBadge', 'BarcelonaGenAIRepliesEnabled', 'BarcelonaIsSearchDiscoveryEnabled',
  'BarcelonaHasCommunities', 'BarcelonaHasGameScoreShare', 'BarcelonaHasPublicViewCountCard',
  'BarcelonaHasCommunityEntityCard', 'BarcelonaHasScorecardCommunity', 'BarcelonaHasSportTeamAllegianceCard',
  'BarcelonaHasMusic', 'BarcelonaHasNewspaperLinkStyle', 'BarcelonaHasMessaging', 'BarcelonaHasPodcastTextFragments',
  'BarcelonaShouldFulfillLightboxQuery', 'BarcelonaHasViewerReplied', 'BarcelonaHasPrivateRepliesDeprecation',
  'BarcelonaHasGhostPostEmojiActivation', 'BarcelonaOptionalCookiesEnabled', 'BarcelonaHasDearAlgoWebProduction',
  'BarcelonaHasWebFavicons', 'BarcelonaIsCrawler', 'BarcelonaHasCommunityTopContributors',
  'BarcelonaCanSeeSponsoredContent', 'BarcelonaShouldShowFediverseM075Features', 'BarcelonaIsInternalUser',
];

function shortcodeToPk(code) {
  let pk = 0n;
  for (const ch of code) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    pk = pk * 64n + BigInt(i);
  }
  return pk.toString();
}

function qualityLabel(width) {
  if (!width) return 'original';
  if (width >= 1080) return '1080p';
  if (width >= 720) return '720p';
  return width + 'p';
}

// video_versions entries carry no width/height, only a rendition `type`
// (101/102/103...). Prefer explicit width, else highest type; label from
// the node's original dimensions.
function bestVideo(node) {
  const versions = Array.isArray(node.video_versions) ? node.video_versions.filter(v => v && typeof v.url === 'string') : [];
  if (!versions.length) return null;
  const best = [...versions].sort((a, b) =>
    ((b.width || 0) - (a.width || 0)) || ((b.type || 0) - (a.type || 0)))[0];
  const width = best.width || node.original_width || 0;
  const height = best.height || node.original_height || 0;
  return { type: 'video', quality: qualityLabel(Math.min(width, height) || width), width, height, url: best.url };
}

function bestImage(node) {
  const cands = (node.image_versions2 && Array.isArray(node.image_versions2.candidates))
    ? node.image_versions2.candidates.filter(c => c && typeof c.url === 'string') : [];
  if (!cands.length) return null;
  const best = [...cands].sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
  return { type: 'image', quality: 'original', width: best.width || 0, height: best.height || 0, url: best.url };
}

// Extract media from one post node. Returns { media, via }.
export function extractDirectMedia(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 2) return { media: [], via: 'none' };
  const carousel = Array.isArray(node.carousel_media) ? node.carousel_media : [];
  if (carousel.length) {
    const media = [];
    for (const child of carousel) {
      const v = bestVideo(child);
      const item = v || bestImage(child);
      if (item) media.push(item);
    }
    if (media.length) return { media, via: 'carousel' };
  }
  const video = bestVideo(node);
  if (video) return { media: [video], via: 'video' };
  // Text posts (media_type 19) carry a placeholder image_versions2; only
  // trust the node's own image for image/carousel media types.
  if (node.media_type === 1 || node.media_type === 8) {
    const image = bestImage(node);
    if (image) return { media: [image], via: 'image' };
  }
  const tpai = node.text_post_app_info || {};
  if (tpai.linked_inline_media) {
    const sub = extractDirectMedia(tpai.linked_inline_media, depth + 1);
    if (sub.media.length) return { media: sub.media, via: 'linked_inline_' + sub.via };
  }
  const share = tpai.share_info || {};
  for (const [key, label] of [
    ['quoted_attachment_post', 'quoted'],
    ['quoted_post', 'quoted'],
    ['reposted_post', 'reposted'],
  ]) {
    const inner = share[key];
    if (inner && typeof inner === 'object') {
      const sub = extractDirectMedia(inner, depth + 1);
      if (sub.media.length) return { media: sub.media, via: label + '_' + sub.via };
    }
  }
  return { media: [], via: 'none' };
}

// One direct attempt. Returns:
//   { ok: true, parsed, via, ms }
//   { ok: false, reason, ms, detail? }
// reason: 'not_found' | 'no_media'  — post-side answers (not breaker food)
//         'http_error' | 'graphql_errors' | 'non_json' | 'timeout' |
//         'network' | 'csrf_failed' — our-side failures (breaker food)
export async function tryDirectParse(kv, shortcode) {
  const t0 = Date.now();
  const pk = shortcodeToPk(shortcode);
  if (!pk) return { ok: false, reason: 'not_found', ms: 0 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DIRECT_TIMEOUT_MS);
  const fail = (reason, detail) => ({ ok: false, reason, ms: Date.now() - t0, detail: detail || '' });
  try {
    // Mint anonymous csrftoken.
    let csrf = '';
    let cookieHeader = '';
    try {
      const home = await fetch('https://www.threads.com/', {
        headers: { 'User-Agent': UA }, redirect: 'follow', signal: ctrl.signal,
      });
      const jar = [];
      const setCookies = home.headers.getSetCookie ? home.headers.getSetCookie() : [];
      for (const sc of setCookies) {
        const pair = sc.split(';')[0];
        jar.push(pair);
        if (pair.startsWith('csrftoken=')) csrf = pair.slice('csrftoken='.length);
      }
      cookieHeader = jar.join('; ');
      await home.text();
    } catch (e) {
      return fail(e && e.name === 'AbortError' ? 'timeout' : 'csrf_failed');
    }

    let docId = DEFAULT_DOC_ID;
    try {
      const override = kv && await kv.get('cfg:direct_doc_id');
      if (override && /^[0-9]{5,30}$/.test(override.trim())) docId = override.trim();
    } catch { /* override is best-effort */ }

    const variables = { postID: pk };
    for (const p of PROVIDERS) variables[`__relay_internal__pv__${p}relayprovider`] = false;
    const form = new URLSearchParams({
      variables: JSON.stringify(variables),
      doc_id: docId,
      server_timestamps: 'true',
    });
    let resp, text;
    try {
      resp = await fetch('https://www.threads.com/graphql/query', {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Referer': 'https://www.threads.com/',
          'X-IG-App-ID': X_IG_APP_ID,
          'Accept': '*/*',
          ...(csrf ? { 'x-csrftoken': csrf } : {}),
          ...(cookieHeader ? { 'Cookie': cookieHeader } : {}),
        },
        body: form.toString(),
        signal: ctrl.signal,
      });
      text = await resp.text();
    } catch (e) {
      return fail(e && e.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (resp.status !== 200) return fail('http_error', 'http ' + resp.status);
    let payload;
    try { payload = JSON.parse(text); } catch { return fail('non_json'); }
    if (payload.errors) {
      // Likely doc_id/provider drift — detail feeds drift monitoring.
      return fail('graphql_errors', JSON.stringify(payload.errors).slice(0, 200));
    }
    const edges = (((payload.data || {}).data || {}).edges) || [];
    let exact = null;
    for (const edge of edges) {
      for (const item of ((edge.node || {}).thread_items) || []) {
        if (item.post && item.post.code === shortcode) exact = item.post;
      }
    }
    if (!exact) return fail('not_found');
    const { media, via } = extractDirectMedia(exact);
    if (!media.length) return { ok: false, reason: 'no_media', ms: Date.now() - t0, detail: via };
    const seen = new Set();
    const uniq = media.filter(m => { if (seen.has(m.url)) return false; seen.add(m.url); return true; });
    const username = (exact.user && exact.user.username) || '';
    const caption = exact.caption && typeof exact.caption.text === 'string' ? exact.caption.text : '';
    return {
      ok: true,
      via,
      ms: Date.now() - t0,
      parsed: {
        post: {
          shortcode,
          author: username ? '@' + username : '',
          caption: caption.slice(0, 500),
          published_at: typeof exact.taken_at === 'number'
            ? new Date(exact.taken_at * 1000).toISOString() : null,
        },
        media: uniq,
        has_media: true,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
