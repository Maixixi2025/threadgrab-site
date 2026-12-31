// GET /api/auth/verify?token=...
// Validates the one-time magic token, creates a 30-day rolling session,
// sets the HttpOnly cookie, redirects home.

import { nowSec, sha256Hex, createSession, sessionCookie } from './_lib.js';
import { claimPendingCredits } from '../_lib/credits.js';

export const onRequestGet = async (context) => {
  const { request, env } = context;
  const origin = new URL(request.url).origin;
  const fail = () => Response.redirect(`${origin}/?login=failed`, 302);
  if (!env.DB) return fail();

  const token = new URL(request.url).searchParams.get('token') || '';
  if (!token) return fail();

  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT * FROM magic_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
  ).bind(hash, nowSec()).first();
  if (!row) return fail();

  await env.DB.prepare('UPDATE magic_tokens SET used_at = ? WHERE token_hash = ?')
    .bind(nowSec(), hash).run();
  // GA4 sign_up: first-ever session of an account created moments ago via
  // request-link (the user row is created when the link is requested).
  let isNewUser = false;
  try {
    const prior = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?'
    ).bind(row.user_id).first();
    const acct = await env.DB.prepare('SELECT created_at FROM users WHERE id = ?')
      .bind(row.user_id).first();
    isNewUser = (!prior || prior.n === 0) && acct && acct.created_at > nowSec() - 3600;
  } catch { /* analytics flag must never break sign-in */ }
  const sessionToken = await createSession(env.DB, row.user_id);
  // Phase 3: claim any credits bought with this email before signing in.
  // Best-effort — a claim failure must never break the sign-in itself.
  try {
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
    if (user) await claimPendingCredits(env.DB, user);
  } catch { /* ignore */ }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${origin}/?login=success${isNewUser ? '&signup=magic_link' : ''}`,
      'Set-Cookie': sessionCookie(sessionToken),
    },
  });
};
