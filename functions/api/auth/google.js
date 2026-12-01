// GET /api/auth/google — start Google OAuth sign-in (ThreadGrab Phase 2).
// Redirects to Google's authorization page. Reads GOOGLE_CLIENT_ID and
// GOOGLE_CLIENT_SECRET from Pages env vars; without them the flow is not
// configured and answers 503 (code google_not_configured) instead of
// redirecting anywhere. The OAuth state is a one-time KV entry (10 min).
// No user data is created here; the callback does the account linking.

import { randomToken, jsonResponse } from './_lib.js';

export const onRequestGet = async (context) => {
  const { request, env } = context;
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.THREADGRAB_KV) {
    return jsonResponse({ error: 'Google sign-in is not configured yet.', code: 'google_not_configured' }, 503);
  }
  const origin = new URL(request.url).origin;
  const state = randomToken();
  try {
    await env.THREADGRAB_KV.put(
      `oauth:state:${state}`,
      JSON.stringify({ created: Math.floor(Date.now() / 1000) }),
      { expirationTtl: 600 }
    );
  } catch {
    return jsonResponse({ error: 'Service temporarily unavailable. Please try again later.', code: 'unavailable' }, 503);
  }
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${origin}/api/auth/google/callback`,
    response_type: 'code',
    scope: 'openid email profile',
    state,
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`, 302);
};
