// GET /api/auth/google/callback?code=...&state=... — Google OAuth callback
// (ThreadGrab Phase 2).
// Validates the one-time state, exchanges the code for tokens, fetches the
// Google profile, then finds-or-creates the user and sets the same 30-day
// rolling tg_session cookie the magic-link flow uses.
// Same email = same person, whichever way they sign in: a Google profile
// whose email matches an existing (magic-link) account is linked to that
// account instead of creating a duplicate. Any failure redirects home with
// ?login=failed and leaks no detail.

import { nowSec, createSession, sessionCookie, parseSourceCookie } from '../_lib.js';
import { claimPendingCredits } from '../../_lib/credits.js';

export const onRequestGet = async (context) => {
  const { request, env } = context;
  const origin = new URL(request.url).origin;
  const fail = () => Response.redirect(`${origin}/?login=failed`, 302);
  if (!env.DB || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.THREADGRAB_KV) return fail();

  const url = new URL(request.url);
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  if (!code || !state) return fail();

  // Validate + consume the state (one-time, 10-min KV entry).
  try {
    const raw = await env.THREADGRAB_KV.get(`oauth:state:${state}`);
    if (!raw) return fail();
    await env.THREADGRAB_KV.delete(`oauth:state:${state}`);
  } catch { return fail(); }

  // Exchange the code for tokens.
  let tokens;
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${origin}/api/auth/google/callback`,
        grant_type: 'authorization_code',
      }),
    });
    if (!res.ok) return fail();
    tokens = await res.json();
  } catch { return fail(); }
  if (!tokens || !tokens.access_token) return fail();

  // Fetch the profile from Google (server-side call; no token verification
  // needed beyond the TLS call to Google itself).
  let profile;
  try {
    const res = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!res.ok) return fail();
    profile = await res.json();
  } catch { return fail(); }
  const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : '';
  const googleId = typeof profile.sub === 'string' ? profile.sub : '';
  if (!email || !googleId || profile.email_verified === false) return fail();

  // Find-or-create. Google ID first, then the email (links a magic-link
  // account to the same person). The INSERT race (two parallel sign-ins
  // for one new email) is handled by re-reading, as in _lib.getOrCreateUser.
  let user = await env.DB.prepare('SELECT * FROM users WHERE google_id = ?').bind(googleId).first();
  if (!user) {
    user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    if (user && !user.google_id) {
      await env.DB.prepare('UPDATE users SET google_id = ? WHERE id = ?').bind(googleId, user.id).run();
    }
  }
  let isNewUser = false;
  if (!user) {
    const id = crypto.randomUUID();
    const source = parseSourceCookie(request);
    try {
      await env.DB.prepare(
        "INSERT INTO users (id, email, google_id, created_at, plan, credits_balance, first_referrer, utm_source, utm_medium, utm_campaign, landing_page, signup_method) VALUES (?, ?, ?, ?, 'free', 0, ?, ?, ?, ?, ?, 'google')"
      ).bind(
        id, email, googleId, nowSec(),
        source?.referrer ?? null, source?.utmSource ?? null,
        source?.utmMedium ?? null, source?.utmCampaign ?? null,
        source?.landingPage ?? null
      ).run();
      isNewUser = true;
    } catch (_) {
      user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
      if (!user) return fail();
      if (!user.google_id) {
        try {
          await env.DB.prepare('UPDATE users SET google_id = ? WHERE id = ?').bind(googleId, user.id).run();
        } catch { /* another sign-in linked it first */ }
      }
    }
    if (!user) user = { id, email };
  }

  const sessionToken = await createSession(env.DB, user.id);
  // Phase 3: claim any credits bought with this email before signing in.
  // Best-effort — a claim failure must never break the sign-in itself.
  try { await claimPendingCredits(env.DB, user); } catch { /* ignore */ }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${origin}/?login=success${isNewUser ? '&signup=google' : ''}`,
      'Set-Cookie': sessionCookie(sessionToken),
    },
  });
};
