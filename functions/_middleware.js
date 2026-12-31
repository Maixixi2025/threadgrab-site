// First-touch source capture (2026-12-31): on the first HTML page view
// without a tg_src cookie, store referrer + UTM + landing page in a
// 30-day first-party cookie. Registration (Google callback / magic-link
// request) copies it into users.first_referrer/utm_*/landing_page so we
// can answer "where did this user come from" without guessing.
// Never overwrites an existing cookie (first touch wins). Skips API and
// asset requests, and the post-login redirect (its referrer would be
// accounts.google.com, which is not a discovery source).

const ASSET_RE = /\.(?:js|css|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|map|json|xml|txt|mp4|webm)$/i;

export const onRequest = async (context) => {
  const { request } = context;
  const response = await context.next();
  try {
    if (request.method !== 'GET') return response;
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || ASSET_RE.test(url.pathname)) return response;
    if (url.searchParams.has('login')) return response;
    const cookie = request.headers.get('Cookie') || '';
    if (/(?:^|;\s*)tg_src=/.test(cookie)) return response;
    const accept = request.headers.get('Accept') || '';
    if (!accept.includes('text/html')) return response;
    let referrer = request.headers.get('Referer') || '';
    try {
      if (referrer && new URL(referrer).host === url.host) referrer = '';
    } catch { referrer = ''; }
    const src = {
      r: referrer.slice(0, 500),
      us: (url.searchParams.get('utm_source') || '').slice(0, 100),
      um: (url.searchParams.get('utm_medium') || '').slice(0, 100),
      uc: (url.searchParams.get('utm_campaign') || '').slice(0, 100),
      lp: url.pathname.slice(0, 200),
    };
    const headers = new Headers(response.headers);
    headers.append(
      'Set-Cookie',
      `tg_src=${encodeURIComponent(JSON.stringify(src))}; Path=/; Max-Age=2592000; SameSite=Lax; Secure`
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
};
