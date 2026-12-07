// POST /api/dodo-webhook — Dodo Payments webhook receiver (ThreadGrab Phase 3).
//
// Verifies the Standard Webhooks signature, then grants credits for every
// payment.succeeded (first purchase AND every subscription renewal — Dodo
// sends payment.succeeded for renewals too) and revokes credits for every
// refund.succeeded (full refund: all granted credits; partial refund: a
// proportional share, rounded down — Terms §5). Subscription lifecycle events
// are logged only; they never grant (a renewal's payment.succeeded is the
// single source of grants, so a renewal can never double-grant).
//
// Docs (verified against docs.dodopayments.com, 2026-12-02):
//   Headers: webhook-id, webhook-timestamp (Unix seconds), webhook-signature
//     (space-separated "v1,<base64>" entries).
//   Signed content: "{webhook-id}.{webhook-timestamp}.{raw body}" — the raw
//     body exactly as received, before any JSON parsing.
//   Key: the endpoint secret with the "whsec_" prefix removed, base64-decoded.
//   HMAC-SHA256, base64 output; any v1 entry may match (constant-time).
//   Endpoint registration: Dodo dashboard Developer > Webhooks (test and
//     live modes have separate endpoints and secrets). No API for it.
//   Retries: 8 attempts, exponential backoff, same webhook-id; 30s timeout —
//     this handler does its D1 work synchronously (a few ms) and only then
//     answers 200, so a 200 always means the grant is durable.
//
// Timestamp tolerance: 24h, not the standard 5 minutes. Dodo retries reuse
// the ORIGINAL timestamp, so a strict 5-minute window would reject the
// later retries (30 min, 2h, 5h, 10h...) of a delivery that first failed
// while this endpoint was down. Replays are harmless anyway: the webhook-id
// is part of the signed content (an attacker cannot mint a new id without
// the secret), and a replayed original is dropped by the idempotency check.
//
// Idempotency: webhook_events.webhook_id (PRIMARY KEY) + payments.payment_id
// (PRIMARY KEY). A duplicate delivery returns 200 with status "duplicate"
// and grants nothing twice. Refunds have a second ledger:
// credit_revocations.refund_id (PRIMARY KEY) — the same refund re-delivered
// under a new webhook-id is caught by a pre-check on refund_id before any
// deduction, so a refund is never deducted twice. Cumulative partial refunds
// on one payment are capped at the credits that payment granted (the running
// sum in credit_revocations is subtracted before computing each deduction).
//
// Test mode: an event that verifies against DODO_WEBHOOK_SECRET_TEST is
// logged (webhook_events + payments rows, mode "test") but grants NOTHING —
// sandbox purchases must never touch real balances.
//
// Product determination (in order):
//   1. data.product_cart[0].product_id (one-time purchases; subscription
//      payments have no product_cart — Dodo docs confirm this).
//   2. Amount + charge_type fallback: $4.99 new/renewal -> Basic,
//      $9.99 new/renewal -> Pro, $2.99 (charge_type null) -> Pack 50,
//      $9.99 (charge_type null) -> Pack 200. The $9.99 collision is
//      resolved by charge_type.
//   3. Anything else (unknown product, unmappable amount, plan_change with
//      a prorated amount, non-USD currency, zero-amount payment-method
//      update) is recorded as needs_review and grants nothing — a human
//      sorts it out via contact@threadgrab.com. Never guess.
// A renewal whose service_periods is empty bills usage only (Dodo docs) and
// does not extend the service period — with no metered usage on this site
// that must not grant; it is recorded as skipped.

import { PRODUCTS_BY_ID, productByAmount, buildGrantStatements, refundRevokeAmount } from './_lib/credits.js';

const TIMESTAMP_TOLERANCE_SECONDS = 24 * 3600; // see note above

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function base64ToBytes(s) {
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignature(secret, id, ts, rawBody, sigHeader) {
  try {
    const keyBytes = base64ToBytes(secret.replace(/^whsec_/, ''));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signed = new TextEncoder().encode(`${id}.${ts}.${rawBody}`);
    const mac = await crypto.subtle.sign('HMAC', key, signed);
    const expected = bytesToBase64(new Uint8Array(mac));
    for (const part of sigHeader.split(' ')) {
      const [version, value] = part.split(',', 2);
      if (version === 'v1' && value && timingSafeEqual(value, expected)) return true;
    }
    return false;
  } catch { return false; }
}

export const onRequestPost = async (context) => {
  const { request, env } = context;
  if (!env.DB) return json({ error: 'webhook_not_configured' }, 503);
  const liveSecrets = [env.DODO_WEBHOOK_SECRET, env.DODO_PAYMENTS_WEBHOOK_KEY].filter(Boolean);
  const testSecrets = [env.DODO_WEBHOOK_SECRET_TEST].filter(Boolean);
  if (!liveSecrets.length && !testSecrets.length) return json({ error: 'webhook_not_configured' }, 503);

  const id = request.headers.get('webhook-id') || '';
  const tsRaw = request.headers.get('webhook-timestamp') || '';
  const sig = request.headers.get('webhook-signature') || '';
  if (!id || !tsRaw || !sig) return json({ error: 'missing_headers' }, 401);
  const ts = parseInt(tsRaw, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSec() - ts) > TIMESTAMP_TOLERANCE_SECONDS) {
    return json({ error: 'stale_timestamp' }, 401);
  }

  let rawBody;
  try { rawBody = await request.text(); } catch { return json({ error: 'bad_body' }, 400); }

  // Live secret first, then test secret. Which one verifies decides the mode.
  let mode = null;
  for (const s of liveSecrets) {
    if (await verifySignature(s, id, tsRaw, rawBody, sig)) { mode = 'live'; break; }
  }
  if (!mode) {
    for (const s of testSecrets) {
      if (await verifySignature(s, id, tsRaw, rawBody, sig)) { mode = 'test'; break; }
    }
  }
  if (!mode) return json({ error: 'bad_signature' }, 401);

  let evt;
  try { evt = JSON.parse(rawBody); } catch { return json({ error: 'bad_json' }, 400); }
  const type = typeof evt.type === 'string' ? evt.type : '';
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
  const paymentId = typeof data.payment_id === 'string' ? data.payment_id : null;
  let refundId = null; // refund.succeeded only; hoisted so the batch-failure
  // path below can tell a genuine duplicate refund from a real DB error
  let email = data.customer && typeof data.customer.email === 'string'
    ? data.customer.email.trim().toLowerCase() : '';
  const tsNow = nowSec();

  // Idempotency: this exact delivery was already processed.
  try {
    const existing = await env.DB.prepare('SELECT status FROM webhook_events WHERE webhook_id = ?').bind(id).first();
    if (existing) return json({ ok: true, status: 'duplicate' });
  } catch (e) {
    return json({ error: 'db_unavailable' }, 503);
  }

  const detail = {
    charge_type: data.charge_type ?? null,
    amount_cents: typeof data.total_amount === 'number' ? data.total_amount : null,
    currency: data.currency ?? null,
    subscription_id: data.subscription_id ?? null,
    is_update_payment_method: data.is_update_payment_method ?? null,
  };

  let status = 'logged';
  let product = null;
  let creditsGranted = null;
  let user = null;
  const extraStatements = [];

  if (type === 'payment.succeeded') {
    if (data.status && data.status !== 'succeeded') {
      status = 'needs_review';
      detail.reason = `payment status is ${data.status}, not succeeded`;
    } else if (data.is_update_payment_method === true) {
      // Zero-amount charge that only swaps the card on file: no purchase.
      status = 'skipped';
      detail.reason = 'payment-method update only';
    } else if (data.charge_type === 'renewal' && Array.isArray(data.service_periods) && data.service_periods.length === 0) {
      // Renewal with no service period bills usage only — does not extend
      // the service period, so it must not grant credits.
      status = 'skipped';
      detail.reason = 'renewal with empty service_periods (usage-only billing)';
    } else if (typeof data.total_amount !== 'number' || data.currency !== 'USD') {
      status = 'needs_review';
      detail.reason = 'amount or currency not mappable';
    } else {
      // Product: cart first, amount+charge_type as fallback.
      const cart = Array.isArray(data.product_cart) ? data.product_cart : [];
      const cartId = cart.length && typeof cart[0].product_id === 'string' ? cart[0].product_id : null;
      detail.cart_product_id = cartId;
      let byCart = cartId ? PRODUCTS_BY_ID[cartId] || null : null;
      if (byCart) product = { id: cartId, ...byCart };
      const byAmount = productByAmount(data.total_amount, data.charge_type ?? null, mode);
      if (byCart && byAmount && byAmount.code !== byCart.code) {
        product = null;
        status = 'needs_review';
        detail.reason = `cart product ${byCart.code} disagrees with amount mapping ${byAmount.code}`;
      } else if (!byCart && byAmount) {
        product = byAmount;
      }
      if (!product) {
        if (status === 'logged') {
          status = 'needs_review';
          detail.reason = 'no mappable product';
        }
      } else if (mode === 'test') {
        status = 'test';
        detail.reason = 'test mode: logged only, no credits granted';
      } else {
        // Live grant: find the user, or park the credits as pending.
        if (email) {
          user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
        }
        const grant = buildGrantStatements(env.DB, { user, email, paymentId, product });
        extraStatements.push(...grant.statements);
        creditsGranted = product.credits;
        status = grant.pending ? 'pending_claim' : 'granted';
      }
    }
  } else if (type === 'subscription.cancelled' || type === 'subscription.expired') {
    // The paid-for month's credits stay usable; only the plan label resets.
    if (email) {
      extraStatements.push(
        env.DB.prepare("UPDATE users SET plan = 'free' WHERE email = ? AND plan != 'free'").bind(email)
      );
    }
  } else if (type === 'refund.succeeded' || type === 'refund.failed') {
    // Refunds (Terms §5): a succeeded refund revokes the credits the
    // original payment granted — all of them for a full refund, a
    // proportional share (rounded down) for a partial one. A failed refund
    // moved no money, so it is logged only and revokes nothing.
    // Docs (verified 2026-12-07, docs.dodopayments.com Webhook Events
    // Guide + Refund webhooks): the only refund events are
    // refund.succeeded / refund.failed, fired when a refund reaches a
    // final status. data: refund_id, payment_id (the original payment),
    // amount (smallest unit, nullable), currency, status
    // (succeeded|failed|pending|review), is_partial, customer, reason.
    // A refund without items is FULL (Dodo refunds API); is_partial is
    // required in the payload, but a missing flag is treated as full.
    refundId = typeof data.refund_id === 'string' ? data.refund_id : null;
    const refundAmount = typeof data.amount === 'number' ? data.amount : null;
    const isPartial = data.is_partial === true;
    detail.refund_id = refundId;
    detail.refund_amount_cents = refundAmount;
    detail.is_partial = isPartial;
    detail.refund_status = data.status ?? null;
    detail.refund_reason = typeof data.reason === 'string' ? data.reason : null;
    if (type === 'refund.failed') {
      status = 'logged';
      detail.reason = 'refund failed: no money moved, nothing revoked';
    } else if (data.status && data.status !== 'succeeded') {
      status = 'needs_review';
      detail.reason = `refund status is ${data.status}, not succeeded`;
    } else if (!refundId || !paymentId) {
      status = 'needs_review';
      detail.reason = 'refund_id or payment_id missing';
    } else if (data.currency && data.currency !== 'USD') {
      status = 'needs_review';
      detail.reason = `refund currency is ${data.currency}, not USD`;
    } else if (mode === 'test') {
      status = 'test';
      detail.reason = 'test mode: logged only, nothing revoked';
    } else {
      // Live revocation. Reads first, then one atomic batch
      // (webhook_events + credit_revocations + all deductions), mirroring
      // the grant path: a revocation is never recorded without its audit
      // rows, or vice versa.
      const payment = await env.DB.prepare('SELECT * FROM payments WHERE payment_id = ?').bind(paymentId).first();
      if (!payment) {
        // The original payment was never recorded here (arrived out of
        // order, predates Phase 3, or belongs to another mode): revoke
        // nothing — a human sorts it out via contact@threadgrab.com.
        status = 'needs_review';
        detail.reason = 'no matching payments record for this refund';
      } else if (payment.mode && payment.mode !== mode) {
        status = 'needs_review';
        detail.reason = `payment was recorded in ${payment.mode} mode, refund arrived in ${mode} mode`;
      } else {
        if (!email && payment.email) email = payment.email;
        product = payment.product_id ? PRODUCTS_BY_ID[payment.product_id] || null : null;
        if (product) product = { id: payment.product_id, ...product };
        const prior = await env.DB.prepare('SELECT refund_id FROM credit_revocations WHERE refund_id = ?').bind(refundId).first();
        if (prior) {
          status = 'duplicate';
          detail.reason = 'refund_id already revoked (same refund, new webhook-id)';
        } else {
          const grantsRes = await env.DB.prepare('SELECT * FROM credit_grants WHERE payment_id = ? ORDER BY created_at ASC').bind(paymentId).all();
          const grants = (grantsRes && grantsRes.results) || [];
          const pendingRes = await env.DB.prepare('SELECT * FROM pending_credits WHERE payment_id = ? AND claimed_at IS NULL').bind(paymentId).all();
          const pendingList = (pendingRes && pendingRes.results) || [];
          const revokedRowsRes = await env.DB.prepare("SELECT credits_revoked, amount_cents, is_partial FROM credit_revocations WHERE payment_id = ? AND status = 'revoked'").bind(paymentId).all();
          const revokedRows = (revokedRowsRes && revokedRowsRes.results) || [];
          const alreadyRevoked = revokedRows.reduce((a, r) => a + (r.credits_revoked || 0), 0);
          // Cumulative partial refunds: the revoked total must equal the
          // Terms formula applied to the TOTAL refunded so far, not the sum
          // of per-refund floors (which would lose a credit to rounding
          // when a payment is refunded in several parts).
          const priorPartialCents = revokedRows
            .filter((r) => r.is_partial === 1)
            .reduce((a, r) => a + (r.amount_cents || 0), 0);
          // Credits this payment granted: the grant rows if claimed, the
          // pending row if not, else the product catalogue.
          const granted = grants.length
            ? grants.reduce((a, g) => a + (g.credits_total || 0), 0)
            : pendingList.length
              ? pendingList.reduce((a, p) => a + (p.credits || 0), 0)
              : product ? product.credits : null;
          const target = granted == null || (isPartial && refundAmount == null)
            ? null
            : isPartial
              ? refundRevokeAmount(granted, payment.amount_cents, priorPartialCents + refundAmount, true)
              : refundRevokeAmount(granted, payment.amount_cents, refundAmount, false);
          if (target == null) {
            status = 'needs_review';
            detail.reason = 'cannot compute revocation: missing granted credits or refund/payment amount';
          } else {
            let toRevoke = Math.max(0, target - alreadyRevoked);
            detail.granted_credits = granted;
            detail.already_revoked = alreadyRevoked;
            detail.refunded_total_cents = isPartial ? priorPartialCents + (refundAmount ?? 0) : payment.amount_cents;
            // 1) Take from the payment's grant rows first. Credits already
            // spent are gone — only the remaining balance is revocable.
            let grantDeduct = 0;
            const revokeUserId = grants.length ? grants[0].user_id : null;
            for (const g of grants) {
              if (toRevoke <= 0) break;
              const take = Math.min(toRevoke, Math.max(0, g.credits_remaining || 0));
              if (take <= 0) continue;
              extraStatements.push(
                env.DB.prepare('UPDATE credit_grants SET credits_remaining = MAX(credits_remaining - ?, 0) WHERE id = ?').bind(take, g.id)
              );
              grantDeduct += take;
              toRevoke -= take;
            }
            // 2) Whatever is left comes from the unclaimed pending row:
            // full refund deletes it, partial shrinks it (to 0 deletes it).
            // The DELETE is guarded on claimed_at IS NULL so a sign-in
            // claim landing between the read and this batch wins over the
            // delete — see the race note in the report.
            let pendingDeduct = 0;
            for (const p of pendingList) {
              if (toRevoke <= 0) break;
              const take = Math.min(toRevoke, Math.max(0, p.credits || 0));
              if (take <= 0) continue;
              if (take >= p.credits) {
                extraStatements.push(
                  env.DB.prepare('DELETE FROM pending_credits WHERE id = ? AND claimed_at IS NULL').bind(p.id)
                );
              } else {
                extraStatements.push(
                  env.DB.prepare('UPDATE pending_credits SET credits = MAX(credits - ?, 0) WHERE id = ?').bind(take, p.id)
                );
              }
              pendingDeduct += take;
              toRevoke -= take;
            }
            const revoked = grantDeduct + pendingDeduct;
            detail.revoked_credits = revoked;
            // Spent (or already reset) credits cannot be clawed back.
            detail.shortfall_vs_target = target - alreadyRevoked - revoked;
            // 3) Balance: deduct exactly what came off the grants (pending
            // credits never touched the balance). Floored at 0; a balance
            // lower than the grant deduction is logged, never negative.
            if (grantDeduct > 0 && revokeUserId) {
              const balRow = await env.DB.prepare('SELECT credits_balance FROM users WHERE id = ?').bind(revokeUserId).first();
              const balance = balRow ? balRow.credits_balance : 0;
              detail.balance_before = balance;
              if (balance < grantDeduct) detail.balance_shortfall = grantDeduct - balance;
              extraStatements.push(
                env.DB.prepare('UPDATE users SET credits_balance = MAX(credits_balance - ?, 0) WHERE id = ?').bind(grantDeduct, revokeUserId)
              );
            }
            // 4) Plan: a full refund demotes the user to free ONLY when the
            // refunded payment is their latest subscription grant.
            // users.plan is a label only — download.js gates on
            // credits_balance, never on plan — so a stale label grants
            // nothing; this keeps the label honest without touching access.
            // A refund of an older month (a renewal already granted) leaves
            // the plan alone, and partial refunds never move the plan.
            let planReset = false;
            if (!isPartial && revokeUserId) {
              const subGrants = grants.filter((g) => g.kind === 'subscription');
              if (subGrants.length) {
                const latest = await env.DB.prepare("SELECT id FROM credit_grants WHERE user_id = ? AND kind = 'subscription' ORDER BY created_at DESC, id DESC LIMIT 1").bind(revokeUserId).first();
                if (latest && subGrants.some((g) => g.id === latest.id)) {
                  extraStatements.push(
                    env.DB.prepare("UPDATE users SET plan = 'free' WHERE id = ? AND plan != 'free'").bind(revokeUserId)
                  );
                  planReset = true;
                }
              }
            }
            detail.plan_reset = planReset;
            // 5) The revocation ledger row — refund_id PRIMARY KEY is the
            // backstop against the same refund being deducted twice under a
            // new webhook-id; the pre-check above is the first line.
            extraStatements.push(
              env.DB.prepare(
                'INSERT INTO credit_revocations (refund_id, payment_id, user_id, email, credits_revoked, amount_cents, is_partial, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
              ).bind(refundId, paymentId, revokeUserId, email || null, revoked, refundAmount, isPartial ? 1 : 0, 'revoked', tsNow)
            );
            creditsGranted = -revoked; // ledger delta in the audit row
            status = 'revoked';
          }
        }
      }
    }
  }
  // All other events (subscription.active/renewed/updated, disputes, ...)
  // are logged only — the grant, if any, comes from the
  // payment.succeeded for the same purchase.

  const statements = [
    env.DB.prepare(
      'INSERT INTO webhook_events (webhook_id, event_type, payment_id, email, product_id, credits_granted, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(id, type, paymentId, email || null, product ? product.id : null, creditsGranted, status, JSON.stringify(detail).slice(0, 500), tsNow),
  ];
  if (type === 'payment.succeeded' && paymentId) {
    statements.push(
      env.DB.prepare(
        'INSERT INTO payments (payment_id, webhook_id, email, product_id, amount_cents, currency, mode, status, charge_type, subscription_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(paymentId, id, email, product ? product.id : null, typeof data.total_amount === 'number' ? data.total_amount : null, data.currency || null, mode, status, data.charge_type || null, data.subscription_id || null, tsNow)
    );
  }
  statements.push(...extraStatements);

  try {
    await env.DB.batch(statements);
  } catch (e) {
    // The batch is atomic: if it failed on a PRIMARY KEY conflict, this
    // payment was already granted by an earlier delivery (same payment, new
    // webhook-id). Confirm and answer 200 so Dodo stops retrying.
    // Refunds are different: their payment row ALWAYS exists (the branch
    // only reaches the batch after finding it), so the payments check below
    // would mislabel every refund batch failure as a duplicate. For refunds
    // the genuine-duplicate proof is the credit_revocations row; without
    // one, the failure is real and must 500 so Dodo retries.
    try {
      if (type === 'refund.succeeded' && refundId) {
        const done = await env.DB.prepare('SELECT refund_id FROM credit_revocations WHERE refund_id = ?').bind(refundId).first();
        if (done) {
          try {
            await env.DB.prepare(
              'INSERT INTO webhook_events (webhook_id, event_type, payment_id, email, product_id, credits_granted, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            ).bind(id, type, paymentId, email || null, product ? product.id : null, null, 'duplicate', JSON.stringify({ reason: 'refund already revoked' }).slice(0, 500), tsNow).run();
          } catch { /* audit row is best-effort here */ }
          return json({ ok: true, status: 'duplicate' });
        }
      } else if (paymentId) {
        const dup = await env.DB.prepare('SELECT payment_id FROM payments WHERE payment_id = ?').bind(paymentId).first();
        if (dup) {
          try {
            await env.DB.prepare(
              'INSERT INTO webhook_events (webhook_id, event_type, payment_id, email, product_id, credits_granted, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            ).bind(id, type, paymentId, email || null, product ? product.id : null, null, 'duplicate', JSON.stringify({ reason: 'payment already recorded' }).slice(0, 500), tsNow).run();
          } catch { /* audit row is best-effort here */ }
          return json({ ok: true, status: 'duplicate' });
        }
      }
      const dupEvent = await env.DB.prepare('SELECT status FROM webhook_events WHERE webhook_id = ?').bind(id).first();
      if (dupEvent) return json({ ok: true, status: 'duplicate' });
    } catch { /* fall through to 500 */ }
    try { console.error('[dodo-webhook] batch failed:', e && e.message); } catch { /* ignore */ }
    return json({ error: 'db_error' }, 500);
  }

  return json({ ok: true, status });
};

export const onRequestGet = async () => json({ error: 'Method not allowed. Use POST.' }, 405);

// Exported for unit tests (scripts/test-phase3.js). Not part of the route.
export { verifySignature };
