// Shared helpers for magic-link auth (ThreadGrab).
// Pages Functions runtime: Web Crypto + D1 + KV bindings from env.
// Files starting with _ are ignored by the Pages Functions router.

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function sha256Hex(text) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function sessionCookie(token) {
  return `tg_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`;
}

export function parseSessionCookie(request) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(/(?:^|;\s*)tg_session=([^;]+)/);
  return m ? m[1] : null;
}

// First-touch source from the tg_src cookie set by functions/_middleware.js
// ({r: referrer, us/um/uc: utm_*, lp: landing page}). Returns null when the
// cookie is missing or malformed; values are length-capped, landing page
// must be a same-site path.
export function parseSourceCookie(request) {
  try {
    const cookie = request.headers.get('Cookie') || '';
    const m = cookie.match(/(?:^|;\s*)tg_src=([^;]+)/);
    if (!m) return null;
    const src = JSON.parse(decodeURIComponent(m[1]));
    const clean = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    const landing = clean(src.lp, 200);
    return {
      referrer: clean(src.r, 500) || null,
      utmSource: clean(src.us, 100) || null,
      utmMedium: clean(src.um, 100) || null,
      utmCampaign: clean(src.uc, 100) || null,
      landingPage: landing.startsWith('/') ? landing : null,
    };
  } catch {
    return null;
  }
}

export async function getOrCreateUser(db, email, source = null, method = null) {
  const existing = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (existing) return { ...existing, created: false };
  const id = crypto.randomUUID();
  try {
    await db.prepare(
      "INSERT INTO users (id, email, created_at, plan, credits_balance, first_referrer, utm_source, utm_medium, utm_campaign, landing_page, signup_method) VALUES (?, ?, ?, 'free', 0, ?, ?, ?, ?, ?, ?)"
    ).bind(
      id, email, nowSec(),
      source?.referrer ?? null, source?.utmSource ?? null,
      source?.utmMedium ?? null, source?.utmCampaign ?? null,
      source?.landingPage ?? null, method
    ).run();
  } catch (_) {
    // Lost a race with a parallel sign-in for the same email; re-read.
    const raced = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    if (raced) return { ...raced, created: false };
    throw _;
  }
  return { id, email, created: true };
}

export async function createMagicToken(db, userId) {
  const raw = randomToken();
  const hash = await sha256Hex(raw);
  await db.prepare(
    'INSERT INTO magic_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  ).bind(hash, userId, nowSec(), nowSec() + 15 * 60).run();
  return raw;
}

export async function createSession(db, userId) {
  const raw = randomToken();
  const hash = await sha256Hex(raw);
  await db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  ).bind(hash, userId, nowSec(), nowSec() + 30 * 24 * 3600).run();
  return raw;
}

export async function getSession(db, request) {
  const raw = parseSessionCookie(request);
  if (!raw) return null;
  const hash = await sha256Hex(raw);
  const row = await db.prepare('SELECT * FROM sessions WHERE token_hash = ?').bind(hash).first();
  if (!row || row.expires_at <= nowSec()) return null;
  // Rolling expiry: extend when under 7 days remain.
  if (row.expires_at - nowSec() < 7 * 24 * 3600) {
    await db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
      .bind(nowSec() + 30 * 24 * 3600, hash).run();
  }
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
  return user ? { user, tokenHash: hash } : null;
}

const FROM_EMAIL = 'noreply@threadgrab.com';
const MAGIC_SUBJECT = 'Sign in to ThreadGrab';

function magicBody(link) {
  return `Click this link to sign in to ThreadGrab (expires in 15 minutes):\n\n${link}\n\nIf you did not request this, ignore this email.`;
}

async function sendViaResend(env, email, link) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: `ThreadGrab <${FROM_EMAIL}>`,
      to: [email],
      subject: MAGIC_SUBJECT,
      text: magicBody(link),
    }),
  });
  return res.ok;
}

// Cloudflare Email Sending binding (EMAIL). Pages wrangler.toml does NOT
// support send_email (build fails validation) -- add the binding in the
// dashboard (Settings > Bindings). Until then env.EMAIL is undefined and
// sends fail closed. The direct MailChannels tx API without an API key
// returns 401, so the binding is the only working path.
async function sendViaEmailBinding(env, email, link) {
  if (!env.EMAIL) return false;
  const mime = [
    `From: ThreadGrab <${FROM_EMAIL}>`,
    `To: ${email}`,
    `Subject: ${MAGIC_SUBJECT}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    magicBody(link),
  ].join('\r\n');
  await env.EMAIL.send(new EmailMessage(FROM_EMAIL, email, mime));
  return true;
}

// Returns { ok: true } or { ok: false, reason: 'not_configured' | 'send_failed' }.
// Resend wins when RESEND_API_KEY is set; otherwise the Cloudflare Email
// Sending binding (env.EMAIL, added in the dashboard) is used.
// - Resend: verified sending domain + RESEND_API_KEY Pages secret.
// - Email Sending: enabled in the dashboard 2026-11-30 (Sending status:
//   Enabled, DNS records: Configured). The direct MailChannels tx API
//   without an API key returns 401, so the binding is the only working path.
//   NOTE: wrangler.toml cannot declare it (Pages validator rejects
//   send_email); the binding itself must be added in the dashboard.
// Free tier sends only to verified destination addresses; Workers Paid
// lifts that limit. No Resend key exists as of 2026-11-30.
export async function sendMagicLink(env, email, link) {
  try {
    if (env.RESEND_API_KEY) {
      return (await sendViaResend(env, email, link)) ? { ok: true } : { ok: false, reason: 'send_failed' };
    }
    return (await sendViaEmailBinding(env, email, link)) ? { ok: true } : { ok: false, reason: 'not_configured' };
  } catch (_) {
    return { ok: false, reason: 'send_failed' };
  }
}
