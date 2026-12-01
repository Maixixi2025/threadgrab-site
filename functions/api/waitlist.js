// POST /api/waitlist { "email": "user@example.com", "source": "quota" }
// ThreadGrab Phase 2 (plan 2.3): when the free quota runs out, visitors can
// leave an email for the Phase 3 paid-plans launch notice. Idempotent: a
// repeat signup returns ok:true without a duplicate row and without
// revealing whether the address was already listed.

import { jsonResponse } from './auth/_lib.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PER_IP_PER_HOUR = 5;

export const onRequestPost = async (context) => {
  const { request, env } = context;
  if (!env.DB) return jsonResponse({ error: 'not_configured' }, 503);

  let body = {};
  try { body = await request.json(); } catch { /* fall through to 400 */ }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email)) return jsonResponse({ error: 'invalid_email' }, 400);
  const source = typeof body.source === 'string' ? body.source.slice(0, 32) : 'quota';

  // Per-IP throttle: best-effort via KV (a KV failure must not block signup).
  try {
    if (env.THREADGRAB_KV) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const key = `rl:waitlist:${ip}`;
      const count = parseInt((await env.THREADGRAB_KV.get(key)) || '0', 10) || 0;
      if (count >= PER_IP_PER_HOUR) return jsonResponse({ error: 'too_many_requests' }, 429);
      await env.THREADGRAB_KV.put(key, String(count + 1), { expirationTtl: 3600 });
    }
  } catch { /* ignore */ }

  await env.DB.prepare(
    'INSERT OR IGNORE INTO waitlist (email, created_at, source) VALUES (?, ?, ?)'
  ).bind(email, new Date().toISOString(), source).run();
  return jsonResponse({ ok: true });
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
