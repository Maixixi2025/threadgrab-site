#!/usr/bin/env python3
"""
Fix threadgrab page-level canonical / hreflang / og:url URL FORM (2026-11-27).

THE DEFECT
----------
The live site serves EXTENSIONLESS paths:
    https://threadgrab.com/en/blog/<slug>      -> 200
    https://threadgrab.com/en/about            -> 200
    https://threadgrab.com/en/privacy          -> 200
    https://threadgrab.com/en/                 -> 200 (lang roots keep the slash)

Cloudflare Pages 308-redirects every other form:
    /en/blog/<slug>.html   -> 308
    /en/about/             -> 308  (trailing slash)
    /en/privacy/           -> 308
    /en                    -> 308

Two separate defects existed:
  1. 328 of 343 pages declared `<link rel="canonical" href=".../*.html">`
     -> the canonical itself 308'd on a page that returns 200.
  2. 12 static pages declared `.../about/` and `.../privacy/` (trailing slash)
     -> also 308'd.
  3. `og:url` carried the same broken form on all 343 pages.

A sitemap fix alone is half-done (see
references/sitemap-url-form-repair-recipe-2026-11-26.md): the sitemap gets
the URLs discovered, but a stale canonical tells Google the redirecting
form is canonical. Both must be fixed.

THE FIX
-------
Rewrite canonical / hreflang / og:url in every HTML file to the live form,
IN PLACE, and also patch the article build scripts under drafts/ so future
regenerations don't reintroduce the defect.

LANGUAGE ROOTS KEEP THEIR TRAILING SLASH — /en/ is already the live form.
"""

import os
import re
import sys
import glob

ROOT = '/root/threadgrab-site'
DOMAIN = 'https://threadgrab.com'

# ---------------------------------------------------------------- URL forms


def live_url(url):
    """Canonical live form: no .html, no trailing slash (except lang roots)."""
    u = url.split('#')[0].split('?')[0].strip()
    if not u:
        return u
    if u.endswith('.html'):
        u = u[:-5]
    # language roots (/en/, /pt/, /id/) keep their slash — that IS the live form
    if re.search(r'/(en|pt|id)/?$', u):
        return u if u.endswith('/') else u + '/'
    if u.endswith('/'):
        u = u.rstrip('/')
    return u


# ---------------------------------------------------------------- rewriting

CANON_RE = re.compile(r'(<link\b[^>]*\brel=["\']canonical["\'][^>]*\bhref=["\'])([^"\']+)(["\'])', re.I)
ALT_RE = re.compile(r'(<link\b[^>]*\brel=["\']alternate["\'][^>]*\bhref=["\'])([^"\']+)(["\'])', re.I)
OGURL_RE = re.compile(r'(<meta\b[^>]*\bproperty=["\']og:url["\'][^>]*\bcontent=["\'])([^"\']+)(["\'])', re.I)


def fix_html(path, apply_changes=True):
    """Return (n_changed, n_rewritten_fields, new_bytes). Rewrites URL FORM only."""
    with open(path, encoding='utf-8', errors='replace') as f:
        b = f.read()
    orig = b
    stats = {'canonical': 0, 'alternate': 0, 'og:url': 0}

    def sub_canon(m):
        new = live_url(m.group(2))
        if new != m.group(2):
            stats['canonical'] += 1
        return m.group(1) + new + m.group(3)

    def sub_alt(m):
        new = live_url(m.group(2))
        if new != m.group(2):
            stats['alternate'] += 1
        return m.group(1) + new + m.group(3)

    def sub_og(m):
        new = live_url(m.group(2))
        if new != m.group(2):
            stats['og:url'] += 1
        return m.group(1) + new + m.group(3)

    b = CANON_RE.sub(sub_canon, b)
    b = ALT_RE.sub(sub_alt, b)
    b = OGURL_RE.sub(sub_og, b)

    n_changed = sum(stats.values())
    if apply_changes and b != orig:
        with open(path, 'w', encoding='utf-8') as f:
            f.write(b)
    return n_changed, stats, b


# ---------------------------------------------------------------- main

def main():
    apply_changes = '--apply' in sys.argv
    files = sorted(sum(
        [glob.glob(f'{ROOT}/{lang}/**/*.html', recursive=True)
         for lang in ('en', 'pt', 'id')], []))
    total_changed = 0
    touched = 0
    per_lang = {}
    transformed = {}
    for path in files:
        lang = path.split('/')[-3]
        n, st, newbytes = fix_html(path, apply_changes=apply_changes)
        transformed[path] = newbytes
        if n:
            touched += 1
            total_changed += n
            per_lang.setdefault(lang, {'files': 0, 'fields': 0})
            per_lang[lang]['files'] += 1
            per_lang[lang]['fields'] += n
    print(f"{'APPLIED' if apply_changes else 'DRY RUN'}: {len(files)} html files scanned, "
          f"{touched} files changed, {total_changed} URL fields rewritten")
    for lang, s in sorted(per_lang.items()):
        print(f"  {lang}: {s['files']} files, {s['fields']} fields")

    # ---- verify: no .html canonicals, no redirecting trailing-slash canonicals
    bad_html = 0
    bad_slash = 0
    checked = 0
    for path in files:
        b = transformed[path]
        m = CANON_RE.search(b)
        if not m:
            continue
        checked += 1
        c = m.group(2)
        if c.endswith('.html'):
            bad_html += 1
        elif c.endswith('/') and not re.search(r'/(en|pt|id)/$', c):
            bad_slash += 1
    print(f"SELF-CHECK: {checked} pages with canonical, "
          f"{bad_html} still .html, {bad_slash} still redirecting-trailing-slash")

    # ---- patch the article build scripts so regeneration keeps the fix
    patched = []
    for pat in (f'{ROOT}/drafts/*.py', f'{ROOT}/*.py'):
        for s in sorted(set(glob.glob(pat))):
            if os.path.basename(s) == os.path.basename(__file__):
                continue
            with open(s, encoding='utf-8', errors='replace') as f:
                b = f.read()
            if 'rel="canonical"' not in b and "rel='canonical'" not in b:
                continue
            new = b
            # f-string / template canonical with .html -> drop the .html
            new = re.sub(r'(rel="canonical" href="\{(?:canonical|url)\}\.html")',
                         r'\1'.replace('.html"', '"'), new)
            new = re.sub(r'(rel="canonical" href="https://threadgrab\.com/\{lang\}/blog/\{SLUG\})\.html(")',
                         r'\1\2', new)
            if new != b:
                if apply_changes:
                    with open(s, 'w', encoding='utf-8') as f:
                        f.write(new)
                patched.append(os.path.basename(s))
    print(f"BUILD-SCRIPT PATCH: {len(patched)} scripts {'patched' if apply_changes else 'would patch'}"
          f" -> {patched}")
    return 0 if (bad_html == 0 and bad_slash == 0) else 1


if __name__ == '__main__':
    sys.exit(main())
