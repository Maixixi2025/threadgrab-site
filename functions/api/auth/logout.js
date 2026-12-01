// POST /api/auth/logout — end the session (ThreadGrab Phase 2).
// Deletes the server-side session row and clears the tg_session cookie.

import { parseSessionCookie, sha256Hex } from './_lib.js';

export const onRequestPost = async (context) => {
  const { request, env } = context;
  const raw = parseSessionCookie(request);
  if (raw && env.DB) {
    try {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?')
        .bind(await sha256Hex(raw)).run();
    } catch { /* logout must not fail on a ledger error */ }
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': 'tg_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
    },
  });
};

export const onRequestOptions = async () => {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  });
};
