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
      Location: `${origin}/?login=success`,
      'Set-Cookie': sessionCookie(sessionToken),
    },
  });
};
