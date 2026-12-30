// POST /api/shadow-direct — SHADOW PILOT ONLY (2026-12-30, Tan approved).
// Tests direct anonymous GraphQL parsing of a public Threads post from the
// Cloudflare Worker egress. Results are diagnostics only: this endpoint is
// token-gated, unlinked, and never serves user downloads. The production
// /api/download chain (RapidAPI -> EasyDown) is untouched.
// Remove this file when the pilot concludes.
const TOKEN_SHA256 = '407a86eedb0e30be6a5071a5c1fa2655cf275476cfae115620ccbb74d24824b5';
const DOC_ID = '27419285281047858'; // BarcelonaPostPageDirectQuery
const X_IG_APP_ID = '238260118697367';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROVIDERS = [
  'BarcelonaHasPermalinkIndentation','BarcelonaIsLoggedIn','BarcelonaHasPostAuthorNotifControls',
  'BarcelonaShouldShowFediverseM1Features','BarcelonaHasPermalinkPodcastCard','BarcelonaHasDearAlgoConsumption',
  'BarcelonaHasEventBadge','BarcelonaGenAIRepliesEnabled','BarcelonaIsSearchDiscoveryEnabled',
  'BarcelonaHasCommunities','BarcelonaHasGameScoreShare','BarcelonaHasPublicViewCountCard',
  'BarcelonaHasCommunityEntityCard','BarcelonaHasScorecardCommunity','BarcelonaHasSportTeamAllegianceCard',
  'BarcelonaHasMusic','BarcelonaHasNewspaperLinkStyle','BarcelonaHasMessaging','BarcelonaHasPodcastTextFragments',
  'BarcelonaShouldFulfillLightboxQuery','BarcelonaHasViewerReplied','BarcelonaHasPrivateRepliesDeprecation',
  'BarcelonaHasGhostPostEmojiActivation','BarcelonaOptionalCookiesEnabled','BarcelonaHasDearAlgoWebProduction',
  'BarcelonaHasWebFavicons','BarcelonaIsCrawler','BarcelonaHasCommunityTopContributors',
  'BarcelonaCanSeeSponsoredContent','BarcelonaShouldShowFediverseM075Features','BarcelonaIsInternalUser',
];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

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

function shortcodeToPk(code) {
  let pk = 0n;
  for (const ch of code) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    pk = pk * 64n + BigInt(i);
  }
  return pk.toString();
}

function mediaOf(post) {
  const out = [];
  const pushVideo = (versions) => {
    if (!Array.isArray(versions) || !versions.length) return false;
    const best = [...versions].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    out.push({ type: 'video', width: best.width || 0, height: best.height || 0, host: safeHost(best.url) });
    return true;
  };
  const pushImage = (iv) => {
    const cands = iv && Array.isArray(iv.candidates) ? iv.candidates : [];
    if (!cands.length) return false;
    const best = [...cands].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
    out.push({ type: 'image', width: best.width || 0, height: best.height || 0, host: safeHost(best.url) });
    return true;
  };
  const carousel = Array.isArray(post.carousel_media) ? post.carousel_media : [];
  if (carousel.length) {
    for (const item of carousel) {
      if (!pushVideo(item.video_versions)) pushImage(item.image_versions2);
    }
    if (out.length) return { media: out, via: 'carousel' };
  }
  if (pushVideo(post.video_versions)) return { media: out, via: 'video' };
  if (pushImage(post.image_versions2)) return { media: out, via: 'image' };
  const linked = post.text_post_app_info && post.text_post_app_info.linked_inline_media;
  if (linked) {
    if (pushVideo(linked.video_versions)) return { media: out, via: 'linked_inline' };
    if (pushImage(linked.image_versions2)) return { media: out, via: 'linked_inline' };
    const lc = Array.isArray(linked.carousel_media) ? linked.carousel_media : [];
    for (const item of lc) {
      if (!pushVideo(item.video_versions)) pushImage(item.image_versions2);
    }
    if (out.length) return { media: out, via: 'linked_inline_carousel' };
  }
  const share = (post.text_post_app_info && post.text_post_app_info.share_info) || {};
  for (const [key, label] of [['quoted_post', 'quoted'], ['reposted_post', 'reposted']]) {
    const inner = share[key];
    if (inner && typeof inner === 'object') {
      const sub = mediaOf(inner);
      if (sub.media.length) return { media: sub.media, via: label + '_' + sub.via };
    }
  }
  return { media: out, via: 'none' };
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

export async function onRequestPost({ request }) {
  const t0 = Date.now();
  const token = request.headers.get('x-shadow-token') || '';
  if ((await sha256Hex(token)) !== TOKEN_SHA256) return json({ error: 'unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  let url = body.url || '';
  let resolvedFrom = null;
  // /share/<code>/ short links: resolve redirect to canonical post URL.
  if (/threads\.(com|net)\/share\//.test(url)) {
    try {
      const r = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA } });
      const loc = r.headers.get('location');
      if (loc) { resolvedFrom = url; url = new URL(loc, url).href; }
    } catch (e) {
      return json({ status: 'share_resolve_failed', error: String(e), ms: Date.now() - t0 });
    }
  }
  const code = extractShortcode(url);
  if (!code) return json({ status: 'bad_url', url, ms: Date.now() - t0 });
  const pk = shortcodeToPk(code);
  if (!pk) return json({ status: 'bad_shortcode', code, ms: Date.now() - t0 });

  // Mint anonymous csrftoken.
  let csrf = '';
  let cookieHeader = '';
  try {
    const home = await fetch('https://www.threads.com/', {
      headers: { 'User-Agent': UA }, redirect: 'follow',
    });
    const setCookies = home.headers.getSetCookie ? home.headers.getSetCookie() : [];
    const jar = [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      jar.push(pair);
      if (pair.startsWith('csrftoken=')) csrf = pair.slice('csrftoken='.length);
    }
    cookieHeader = jar.join('; ');
    await home.text();
  } catch (e) {
    return json({ status: 'csrf_fetch_failed', error: String(e), code, ms: Date.now() - t0 });
  }

  const variables = { postID: pk };
  for (const p of PROVIDERS) variables[`__relay_internal__pv__${p}relayprovider`] = false;
  const form = new URLSearchParams({
    variables: JSON.stringify(variables),
    doc_id: DOC_ID,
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
    });
    text = await resp.text();
  } catch (e) {
    return json({ status: 'graphql_fetch_failed', error: String(e), code, ms: Date.now() - t0 });
  }
  const ms = Date.now() - t0;
  if (resp.status !== 200) {
    return json({ status: 'http_error', http: resp.status, code, ms, snippet: text.slice(0, 200) });
  }
  let payload;
  try { payload = JSON.parse(text); } catch {
    return json({ status: 'non_json', code, ms, snippet: text.slice(0, 200) });
  }
  if (payload.errors) {
    return json({ status: 'graphql_errors', code, ms, errors: JSON.stringify(payload.errors).slice(0, 300) });
  }
  const edges = (((payload.data || {}).data || {}).edges) || [];
  let exact = null;
  let seen = 0;
  for (const edge of edges) {
    for (const item of ((edge.node || {}).thread_items) || []) {
      const post = item.post;
      if (!post) continue;
      seen++;
      if (post.code === code) exact = post;
    }
  }
  if (!exact) {
    return json({ status: 'post_not_found', code, ms, edges: edges.length, postsSeen: seen });
  }
  const { media, via } = mediaOf(exact);
  const tpai = exact.text_post_app_info || {};
  return json({
    status: media.length ? 'ok' : 'ok_no_media',
    code,
    resolvedFrom,
    ms,
    mediaType: exact.media_type,
    via,
    mediaCount: media.length,
    media,
    username: exact.user && exact.user.username,
    hasQuote: !!(tpai.quote_info || tpai.quoted_post),
    hasRepost: !!(tpai.repost_info || tpai.reposted_post),
    shareInfo: tpai.share_info ? Object.keys(tpai.share_info) : null,
  });
}
