// Credit ledger for ThreadGrab Phase 3 (Dodo webhook grants + download spend).
//
// Money model (unchanged from the pricing page):
//   Basic $4.99/mo -> 100 credits/mo, Pro $9.99/mo -> 500 credits/mo,
//   Pack 50 $2.99 -> 50 credits, Pack 200 $9.99 -> 200 credits.
//   Subscription credits reset every month and do NOT roll over; packs are
//   valid 12 months. One download beyond the free daily 3 costs 1 credit.
//
// Tables (created by the Phase 3 D1 migration):
//   credit_grants  — one row per purchase that reached a user (kind
//                    subscription|pack, credits_total/remaining, expires_at)
//   pending_credits — grants for an email with no account yet; claimed on
//                    first sign-in with that email (never silently dropped)
//   payments / webhook_events — the webhook audit trail (see dodo-webhook.js)
//   credit_revocations — one row per processed refund (refund_id PRIMARY
//                    KEY), the dedup ledger for revocations (see dodo-webhook.js)
//
// Balance rule: users.credits_balance is the source of truth for "can this
// user spend", and every grant/spend/claim updates it in the same D1 batch
// as the grant row, so the two can never drift apart.

export const PACK_EXPIRY_SECONDS = 365 * 24 * 3600; // 12 months

// Product catalogue. Live and test products share code/kind/credits/price;
// the mode (which webhook secret verified) picks the product id.
// ThreadGrab-brand products (brand split 2026-12-02); the old 1099-K-brand
// IDs are retired from the site and must not be re-added here.
export const PRODUCTS_BY_ID = {
  // live (Dodo live mode)
  pdt_0NtBay260WYqksyAGsPln: { code: 'basic', kind: 'subscription', credits: 100, priceCents: 499 },
  pdt_0NtBcZUiBqjUCSLq5Nl1p: { code: 'pro', kind: 'subscription', credits: 500, priceCents: 999 },
  pdt_0NtBdblyk0rbXbRs3SxDA: { code: 'pack50', kind: 'pack', credits: 50, priceCents: 299 },
  pdt_0NtBd6cqivy67R7NjFuyn: { code: 'pack200', kind: 'pack', credits: 200, priceCents: 999 },
  // test (Dodo test mode)
  pdt_0NtBfcKKSZBaQgvVZwykf: { code: 'basic', kind: 'subscription', credits: 100, priceCents: 499 },
  pdt_0NtBg9SXTVXJH3yfobjVI: { code: 'pro', kind: 'subscription', credits: 500, priceCents: 999 },
  pdt_0NtBhCctWvUk0YU0GJjrC: { code: 'pack50', kind: 'pack', credits: 50, priceCents: 299 },
  pdt_0NtBgfdlI3stl9pCwvtul: { code: 'pack200', kind: 'pack', credits: 200, priceCents: 999 },
};

export const PRODUCTS_BY_CODE = {
  basic: { kind: 'subscription', credits: 100, priceCents: 499, liveId: 'pdt_0NtBay260WYqksyAGsPln', testId: 'pdt_0NtBfcKKSZBaQgvVZwykf' },
  pro: { kind: 'subscription', credits: 500, priceCents: 999, liveId: 'pdt_0NtBcZUiBqjUCSLq5Nl1p', testId: 'pdt_0NtBg9SXTVXJH3yfobjVI' },
  pack50: { kind: 'pack', credits: 50, priceCents: 299, liveId: 'pdt_0NtBdblyk0rbXbRs3SxDA', testId: 'pdt_0NtBhCctWvUk0YU0GJjrC' },
  pack200: { kind: 'pack', credits: 200, priceCents: 999, liveId: 'pdt_0NtBd6cqivy67R7NjFuyn', testId: 'pdt_0NtBgfdlI3stl9pCwvtul' },
};

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

// Statements that reset leftover subscription credits (monthly reset, no
// rollover). The balance deduction reads the remaining sum inside the same
// batch (subquery), so it stays exact even if a spend lands between the
// grant decision and the write. Statement order matters: deduct first (the
// subquery still sees the old remaining), zero the grants second.
function subscriptionResetStatements(db, userId) {
  return [
    db.prepare(
      "UPDATE users SET credits_balance = credits_balance - (SELECT COALESCE(SUM(credits_remaining), 0) FROM credit_grants WHERE user_id = ? AND kind = 'subscription' AND credits_remaining > 0) WHERE id = ?"
    ).bind(userId, userId),
    db.prepare(
      "UPDATE credit_grants SET credits_remaining = 0 WHERE user_id = ? AND kind = 'subscription' AND credits_remaining > 0"
    ).bind(userId),
  ];
}

// Proportional revocation for refunds (Terms §5): a full refund revokes
// every credit the payment granted; a partial refund revokes
// floor(granted * refunded / paid). Returns null when a partial refund
// cannot be computed (missing/invalid amounts) — the caller records
// needs_review instead of guessing. A granted total of 0 revokes 0.
export function refundRevokeAmount(grantedCredits, paymentAmountCents, refundAmountCents, isPartial) {
  if (typeof grantedCredits !== 'number' || grantedCredits < 0) return null;
  if (grantedCredits === 0) return 0;
  if (!isPartial) return grantedCredits;
  if (typeof refundAmountCents !== 'number' || refundAmountCents < 0
    || typeof paymentAmountCents !== 'number' || paymentAmountCents <= 0) return null;
  if (refundAmountCents >= paymentAmountCents) return grantedCredits;
  return Math.floor((grantedCredits * refundAmountCents) / paymentAmountCents);
}

// Amount fallback for payments whose product_cart is empty (subscription
// payments have no product_cart — Dodo docs confirm this). The $9.99
// collision (Pro subscription vs Pack 200) is resolved by charge_type:
// subscription charges are new/renewal/plan_change, one-time charges have
// charge_type null.
export function productByAmount(totalCents, chargeType, mode) {
  if (typeof totalCents !== 'number' || totalCents <= 0) return null;
  const sub = chargeType === 'new' || chargeType === 'renewal' || chargeType === 'plan_change';
  const code = sub
    ? (totalCents === 499 ? 'basic' : totalCents === 999 ? 'pro' : null)
    : (totalCents === 299 ? 'pack50' : totalCents === 999 ? 'pack200' : null);
  if (!code) return null;
  const p = PRODUCTS_BY_CODE[code];
  return { id: mode === 'test' ? p.testId : p.liveId, code, kind: p.kind, credits: p.credits, priceCents: p.priceCents };
}

// Build the D1 statements that grant one purchase. The caller executes them
// (usually together with the webhook_events + payments rows in one batch,
// so a grant is never recorded without its audit rows, or vice versa).
//   user: the users row, or null when the buyer has no account yet.
// Returns { statements, granted, pending, product }.
export function buildGrantStatements(db, { user, email, paymentId, product }) {
  const ts = nowSec();
  const grantId = crypto.randomUUID();
  const expiresAt = product.kind === 'pack' ? ts + PACK_EXPIRY_SECONDS : null;
  const statements = [];
  if (user) {
    // Subscription credits reset monthly and do not roll over: a fresh
    // subscription grant zeroes any leftover subscription grant first (and
    // deducts the same amount from the balance — the balance is the sum of
    // all grants' remaining, so zeroing a grant must deduct it).
    if (product.kind === 'subscription') {
      statements.push(...subscriptionResetStatements(db, user.id));
      statements.push(
        db.prepare('UPDATE users SET plan = ?, credits_balance = credits_balance + ? WHERE id = ?')
          .bind(product.code, product.credits, user.id)
      );
    } else {
      statements.push(
        db.prepare('UPDATE users SET credits_balance = credits_balance + ? WHERE id = ?')
          .bind(product.credits, user.id)
      );
    }
    statements.push(
      db.prepare(
        'INSERT INTO credit_grants (id, user_id, email, payment_id, kind, product_id, credits_total, credits_remaining, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(grantId, user.id, email, paymentId, product.kind, product.id, product.credits, product.credits, expiresAt, ts)
    );
    return { statements, granted: true, pending: false, product };
  }
  // No account for this email yet: park the credits as pending, keyed by
  // payment_id (UNIQUE — a duplicate delivery can never double-park).
  statements.push(
    db.prepare(
      'INSERT INTO pending_credits (id, email, payment_id, product_id, credits, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), email, paymentId, product.id, product.credits, product.kind, ts)
  );
  return { statements, granted: false, pending: true, product };
}

// Spend 1 credit for a signed-in user, FIFO: subscription grants first
// (they reset monthly — use-it-or-lose-it), then packs by earliest expiry.
// Returns { grantId, balance } or null when the user has no credit to spend.
// Best-effort: never throws (a ledger failure must not break the request;
// the caller falls back to the free-quota answer).
export async function spendCredit(db, userId) {
  try {
    const grants = await db.prepare(
      "SELECT * FROM credit_grants WHERE user_id = ? AND credits_remaining > 0 ORDER BY CASE WHEN kind = 'subscription' THEN 0 ELSE 1 END, expires_at ASC"
    ).bind(userId).all();
    const list = (grants && grants.results) || [];
    if (!list.length) return null;
    for (const g of list) {
      const res = await db.batch([
        db.prepare('UPDATE credit_grants SET credits_remaining = credits_remaining - 1 WHERE id = ? AND credits_remaining > 0').bind(g.id),
        db.prepare('UPDATE users SET credits_balance = credits_balance - 1 WHERE id = ? AND credits_balance > 0').bind(userId),
      ]);
      const changed = res && res[0] && res[0].meta ? res[0].meta.changes : 0;
      if (changed === 1) {
        const row = await db.prepare('SELECT credits_balance FROM users WHERE id = ?').bind(userId).first();
        return { grantId: g.id, balance: row ? row.credits_balance : 0 };
      }
      // Lost a race on this grant; try the next one.
    }
    return null;
  } catch { return null; }
}

// Give one credit back (used when a credit-paid parse fails on our side —
// upstream 429/5xx or network — so an outage never eats a paid credit).
// A not_found (bad link) is NOT refunded: same rule as the free daily count.
export async function refundCredit(db, userId, grantId) {
  try {
    await db.batch([
      db.prepare('UPDATE credit_grants SET credits_remaining = credits_remaining + 1 WHERE id = ?').bind(grantId),
      db.prepare('UPDATE users SET credits_balance = credits_balance + 1 WHERE id = ?').bind(userId),
    ]);
    return true;
  } catch { return false; }
}

// Claim pending credits for a user who just signed in with this email.
// Returns { claimed, credits } — best-effort, never throws.
export async function claimPendingCredits(db, user) {
  try {
    const rows = await db.prepare(
      'SELECT * FROM pending_credits WHERE email = ? AND claimed_at IS NULL ORDER BY created_at ASC'
    ).bind(user.email).all();
    const list = (rows && rows.results) || [];
    if (!list.length) return { claimed: 0, credits: 0 };
    const ts = nowSec();
    const statements = [];
    let total = 0;
    for (const p of list) {
      const product = PRODUCTS_BY_ID[p.product_id];
      if (!product) continue; // unknown product id: leave pending, never guess
      total += p.credits;
      if (product.kind === 'subscription') {
        statements.push(...subscriptionResetStatements(db, user.id));
        statements.push(
          db.prepare('UPDATE users SET plan = ? WHERE id = ?').bind(product.code, user.id)
        );
      }
      statements.push(
        db.prepare(
          'INSERT INTO credit_grants (id, user_id, email, payment_id, kind, product_id, credits_total, credits_remaining, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(crypto.randomUUID(), user.id, p.email, p.payment_id, product.kind, p.product_id, p.credits, p.credits, product.kind === 'pack' ? ts + PACK_EXPIRY_SECONDS : null, ts)
      );
      statements.push(
        db.prepare('UPDATE pending_credits SET claimed_at = ? WHERE id = ?').bind(ts, p.id)
      );
    }
    if (!statements.length) return { claimed: 0, credits: 0 };
    statements.push(
      db.prepare('UPDATE users SET credits_balance = credits_balance + ? WHERE id = ?').bind(total, user.id)
    );
    await db.batch(statements);
    return { claimed: list.length, credits: total };
  } catch { return { claimed: 0, credits: 0 }; }
}

export async function getBalance(db, userId) {
  try {
    const row = await db.prepare('SELECT credits_balance FROM users WHERE id = ?').bind(userId).first();
    return row ? row.credits_balance : 0;
  } catch { return 0; }
}

export async function getPendingCount(db, email) {
  try {
    const row = await db.prepare(
      'SELECT COUNT(*) AS n FROM pending_credits WHERE email = ? AND claimed_at IS NULL'
    ).bind(email).first();
    return row ? row.n : 0;
  } catch { return 0; }
}
