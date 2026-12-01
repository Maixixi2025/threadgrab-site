// GET /api/auth/me — who is signed in (ThreadGrab Phase 2).
// Returns { user: { email } } for a valid tg_session cookie, else 401.
// Used by the homepage login card to show the signed-in state.

import { jsonResponse, getSession } from './_lib.js';

export const onRequestGet = async (context) => {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ error: 'not_configured' }, 503);
  const sess = await getSession(env.DB, request);
  if (!sess) return jsonResponse({ error: 'not_signed_in' }, 401);
  return jsonResponse({ user: { email: sess.user.email } });
};
