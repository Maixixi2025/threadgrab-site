// GET /api/auth/me — who is signed in (ThreadGrab Phase 2).
// Returns { user: { email, credits_balance, pending_credits } } for a valid
// tg_session cookie, else 401. Phase 3 adds the credit balance (and the
// count of unclaimed pending grants, normally 0 — claims run at sign-in)
// so the homepage can show the balance and the payment-success banner can
// poll until the grant lands.

import { jsonResponse, getSession } from './_lib.js';
import { getBalance, getPendingCount } from '../_lib/credits.js';

export const onRequestGet = async (context) => {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ error: 'not_configured' }, 503);
  const sess = await getSession(env.DB, request);
  if (!sess) return jsonResponse({ error: 'not_signed_in' }, 401);
  const credits_balance = await getBalance(env.DB, sess.user.id);
  const pending_credits = await getPendingCount(env.DB, sess.user.email);
  return jsonResponse({ user: { email: sess.user.email, credits_balance, pending_credits } });
};
