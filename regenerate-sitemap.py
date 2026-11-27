#!/usr/bin/env python3
"""Regenerate threadgrab.com sitemap.xml from ground truth (repo files + each page's own hreflang).

Fixes the 2026-08-16 regression where sitemap dropped ID/PT coverage (130 missing URLs).
Ground-truth model: one <url> entry per content piece (canonical + hreflang alternates),
built by clustering each article's self-declared canonical/hreflang variant set.

URL FORM (2026-11-26): the live site serves EXTENSIONLESS paths
(/en/blog/<slug>, /en/about, /en/privacy) — Cloudflare Pages 308s every
`*.html` URL to the extensionless one. The sitemap used to emit the
`*.html` form, so 334 of 337 <loc> entries were redirects and Google saw
"Page with redirect" / "Discovered - currently not indexed" (site-wide
impressions collapsed to ~0). Every URL emitted here is now in the
extensionless form that returns 200 directly.
"""
import os, re, subprocess, sys

ROOT = '/root/threadgrab-site'
DOMAIN = 'https://threadgrab.com'
TODAY = '2026-11-26'

def live_url(url):
    """Canonical live form: no trailing .html, no trailing slash (except roots)."""
    u = url.split('#')[0].split('?')[0]
    if u.endswith('.html'):
        u = u[:-5]
    if u.endswith('/') and not re.search(r'/(en|pt|id)/?$', u):
        u = u.rstrip('/')
    return u

def git_lastmod(relpath):
    try:
        r = subprocess.run(
            ['git', '-C', ROOT, 'log', '-1', '--format=%cd', '--date=short', '--', relpath],
            capture_output=True, text=True, timeout=10)
        d = r.stdout.strip()
        if re.match(r'^\d{4}-\d{2}-\d{2}$', d):
            return d
    except Exception:
        pass
    return TODAY

def xml_escape(s):
    return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')

# ---- 1. Cluster articles into content groups (mutual-links model) ----
# Two real pages are the SAME content iff they MUTUALLY reference each other via
# hreflang (en<->pt<->id trilingual cross-links). A one-way reference (e.g. an EN
# page whose localized slugs don't exist on disk) is NOT a mutual link, so the
# EN page and the one-way-referencing ID/PT pages stay in separate clusters.
REAL_BLOG_RE = re.compile(rf'{DOMAIN}/(en|id|pt)/blog/([^/]+)\.html$')
page_urls = []            # all real article page urls (in .html source form)
mutual_of = {}            # page_url -> set of real page urls it mutually links to
for lang in ['en', 'id', 'pt']:
    blog_dir = os.path.join(ROOT, lang, 'blog')
    for f in sorted(os.listdir(blog_dir)):
        if not f.endswith('.html') or f == 'index.html':
            continue
        url = f'{DOMAIN}/{lang}/blog/{f}'
        with open(os.path.join(blog_dir, f), encoding='utf-8') as fh:
            c = fh.read()
        canon_m = re.search(r'<link rel="canonical" href="([^"]+)"', c)
        decl = {canon_m.group(1) if canon_m else url}
        for hl, href in re.findall(r'<link rel="alternate" hreflang="(en|pt|id)" href="([^"]+)"', c):
            decl.add(href)
        # real URLs this page declares (source form, with .html)
        real_decl = {v for v in decl if REAL_BLOG_RE.match(v)}
        page_urls.append(url)
        mutual_of[url] = (real_decl - {url})  # candidate mutual partners (minus self)

# Build mutual pairs: both directions must list each other
mutual_pairs = set()
for a in page_urls:
    for b in mutual_of[a]:
        if a in mutual_of.get(b, set()):
            mutual_pairs.add(frozenset((a, b)))

# Union-find over mutual pairs
parent = {u: u for u in page_urls}
def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x
def union(a, b):
    ra, rb = find(a), find(b)
    if ra != rb:
        parent[rb] = ra
for pair in mutual_pairs:
    a, b = tuple(pair)
    union(a, b)

# Group page urls by root
groups = {}
for u in page_urls:
    groups.setdefault(find(u), []).append(u)

def lang_of(url):
    if '/en/' in url: return 'en'
    if '/pt/' in url: return 'pt'
    return 'id'

def ordered_variants(variants):
    """Return variant URLs ordered en, pt, id (site convention)."""
    out = []
    for pref in ['/en/', '/pt/', '/id/']:
        for v in sorted(variants):
            if pref in v:
                out.append(v)
    return out

def cluster_loc(pages):
    """<loc>: the 'primary' variant. Prefer en; else the group's single real page."""
    en = [v for v in pages if '/en/' in v]
    if en:
        # For a trilingual group the en variant is the primary; for a standalone
        # EN page it is itself the only loc.
        return en[0]
    return sorted(pages)[0]

entry_blocks = []
seen_locs = set()

# Article clusters.
# One <url> entry per LANGUAGE VARIANT (not per group) — every article URL
# gets its own primary <loc> so all three languages are submitted for
# indexing, and each entry carries the full hreflang set. (The previous
# one-entry-per-group form left ID/PT reachable only via hreflang.)
for root_node, pages in groups.items():
    real_variants = set(pages)
    ov = ordered_variants(real_variants)
    if not ov:
        continue
    ov_live = [live_url(v) for v in ov]
    default_live = live_url(cluster_loc(sorted(real_variants)))
    for v, v_live in zip(ov, ov_live):
        lastmod = git_lastmod(v.replace(DOMAIN + '/', ''))
        lines = ['  <url>', f'    <loc>{xml_escape(v_live)}</loc>']
        for alt in ov_live:
            lines.append(f'    <xhtml:link rel="alternate" hreflang="{lang_of(alt)}" href="{xml_escape(alt)}"/>')
        lines.append(f'    <xhtml:link rel="alternate" hreflang="x-default" href="{xml_escape(default_live)}"/>')
        lines.append(f'    <lastmod>{lastmod}</lastmod>')
        lines.append(f'    <changefreq>monthly</changefreq>')
        lines.append(f'    <priority>0.8</priority>')
        lines.append('  </url>')
        entry_blocks.append('\n'.join(lines))
        seen_locs.add(v_live)

# ---- 2. Language roots ----
for lang in ['en', 'pt', 'id']:
    loc = f'{DOMAIN}/{lang}/'
    ov = [f'{DOMAIN}/{l}/' for l in ['en', 'pt', 'id']]
    lines = ['  <url>', f'    <loc>{loc}</loc>']
    for l in ['en', 'pt', 'id']:
        lines.append(f'    <xhtml:link rel="alternate" hreflang="{l}" href="{DOMAIN}/{l}/"/>')
    lines.append(f'    <xhtml:link rel="alternate" hreflang="x-default" href="{DOMAIN}/en/"/>')
    lines.append(f'    <lastmod>{TODAY}</lastmod>')
    lines.append(f'    <changefreq>weekly</changefreq>')
    lines.append(f'    <priority>1.0</priority>')
    lines.append('  </url>')
    entry_blocks.append('\n'.join(lines))
    seen_locs.add(loc)

# ---- 3. About + Privacy pages (per language) ----
for lang in ['en', 'pt', 'id']:
    for page in ['about', 'privacy']:
        fp = os.path.join(ROOT, lang, f'{page}.html')
        if not os.path.isfile(fp):
            continue
        loc = live_url(f'{DOMAIN}/{lang}/{page}.html')
        lastmod = git_lastmod(f'{lang}/{page}.html')
        # hreflang to same-page in other languages if those files exist
        alts = []
        for l2 in ['en', 'pt', 'id']:
            if os.path.isfile(os.path.join(ROOT, l2, f'{page}.html')):
                alts.append(f'    <xhtml:link rel="alternate" hreflang="{l2}" href="{live_url(f"{DOMAIN}/{l2}/{page}.html")}"/>')
        lines = ['  <url>', f'    <loc>{xml_escape(loc)}</loc>'] + alts
        lines.append(f'    <xhtml:link rel="alternate" hreflang="x-default" href="{live_url(f"{DOMAIN}/en/{page}.html")}"/>')
        lines.append(f'    <lastmod>{lastmod}</lastmod>')
        lines.append(f'    <changefreq>monthly</changefreq>')
        lines.append(f'    <priority>0.5</priority>')
        lines.append('  </url>')
        entry_blocks.append('\n'.join(lines))
        seen_locs.add(loc)

# ---- 4. Assemble ----
header = ('<?xml version="1.0" encoding="UTF-8"?>\n'
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n'
          '        xmlns:xhtml="http://www.w3.org/1999/xhtml">\n')
footer = '</urlset>\n'
sitemap = header + '\n'.join(entry_blocks) + '\n' + footer

out = os.path.join(ROOT, 'sitemap.xml')
with open(out, 'w', encoding='utf-8') as f:
    f.write(sitemap)

print(f"Written {out}")
print(f"Total <url> entries: {len(entry_blocks)}")
print(f"Article groups: {len(groups)}")
# Verify no duplicate locs
dupes = len(seen_locs), len(entry_blocks)
print(f"unique locs / entries: {dupes}")

# ---- 5. SELF-CHECK: every <loc> must be in the live URL form ----
# This is the check that would have caught the 2026-11-20/22 defect (334 of
# 337 locs were `*.html`, which the live site 308-redirects). Keep it here so
# every regeneration fails loudly instead of shipping a broken sitemap.
emitted = re.findall(r'<loc>([^<]+)</loc>', sitemap)
bad_form = [u for u in emitted if u.endswith('.html')]
print(f"SELF-CHECK: {len(emitted)} locs, {len(bad_form)} in .html (must be 0)")
if bad_form:
    print("  ERROR: locs still using the redirecting .html form, e.g.:")
    for u in bad_form[:5]:
        print("   ", u)
    sys.exit(1)

# Optional live check: --check-live fetches every loc without following
# redirects and asserts HTTP 200. Use it before publishing.
if '--check-live' in sys.argv:
    import urllib.request, urllib.error
    from concurrent.futures import ThreadPoolExecutor

    class NoRedir(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    opener = urllib.request.build_opener(NoRedir)

    def probe(u):
        try:
            rq = urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'})
            with opener.open(rq, timeout=20) as r:
                return (u, r.status, '')
        except urllib.error.HTTPError as e:
            return (u, e.code, e.headers.get('Location', ''))
        except Exception as e:
            return (u, 0, str(e))

    with ThreadPoolExecutor(max_workers=16) as ex:
        res = list(ex.map(probe, emitted))
    bad = [x for x in res if x[1] != 200]
    print(f"LIVE CHECK: {len(res)} locs probed, {len(bad)} non-200")
    for u, s, loc in bad[:10]:
        print(f"   {s} {u} -> {loc}")
    if bad:
        sys.exit(1)
print("OK")
