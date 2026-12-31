// POST /api/auth/request-link  { "email": "user@example.com" }
// Creates the user if needed, stores a one-time 15-minute magic token,
// emails the sign-in link. Returns ok:true on success; never reveals
// whether the address was already registered.

import { jsonResponse, nowSec, getOrCreateUser, createMagicToken, sendMagicLink, parseSourceCookie } from './_lib.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PER_EMAIL_PER_HOUR = 5;
const PER_IP_PER_HOUR = 10;

export const onRequestPost = async (context) => {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ error: 'auth_not_configured' }, 503);

  let body = {};
  try { body = await request.json(); } catch (_) { /* fall through to 400 */ }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email)) return jsonResponse({ error: 'invalid_email' }, 400);

  // Per-email throttle: max 5 magic links per hour (D1, authoritative).
  const user = await getOrCreateUser(env.DB, email, parseSourceCookie(request), 'magic_link');
  const recent = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM magic_tokens WHERE user_id = ? AND created_at > ?'
  ).bind(user.id, nowSec() - 3600).first();
  if (recent && recent.n >= PER_EMAIL_PER_HOUR) {
    return jsonResponse({ error: 'too_many_requests' }, 429);
  }

  // Per-IP throttle: best-effort via KV (skipped if binding missing).
  try {
    if (env.THREADGRAB_KV) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const key = `rl:magic:${ip}`;
      const count = parseInt((await env.THREADGRAB_KV.get(key)) || '0', 10) || 0;
      if (count >= PER_IP_PER_HOUR) return jsonResponse({ error: 'too_many_requests' }, 429);
      await env.THREADGRAB_KV.put(key, String(count + 1), { expirationTtl: 3600 });
    }
  } catch (_) { /* KV failure must not block login; D1 throttle still applies */ }

  const raw = await createMagicToken(env.DB, user.id);
  const origin = new URL(request.url).origin;
  const link = `${origin}/api/auth/verify?token=${raw}`;
  const sent = await sendMagicLink(env, email, link);
  if (!sent.ok) {
    return jsonResponse({ error: sent.reason === 'not_configured' ? 'email_not_configured' : 'email_send_failed' }, 503);
  }
  return jsonResponse({ ok: true });
};
