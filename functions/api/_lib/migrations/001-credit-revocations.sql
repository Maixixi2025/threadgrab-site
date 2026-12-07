-- ThreadGrab: credit_revocations ledger for Dodo refund revocations (Terms §5).
--
-- Applied 2026-12-07 via the D1 query API (second Cloudflare account,
-- database threadgrab-db ec98f771-73b9-4910-8170-d07f7ed1ac30). There is no
-- wrangler migration runner for this project; the Phase 3 tables were created
-- the same way (direct D1 API calls), so this file is the record of the DDL,
-- not the mechanism that applied it. The webhook code REQUIRES this table:
-- refund handling inserts one row per processed refund in the same D1 batch
-- as the credit deductions (atomic with the webhook_events audit row).
--
-- One row per processed refund. refund_id is the PRIMARY KEY: it is the
-- backstop that stops the same refund being deducted twice when Dodo
-- re-delivers it under a new webhook-id (the handler also pre-checks it
-- before deducting anything). status is 'revoked' for a processed refund.
-- credits_revoked is the amount actually taken off the grants/pending row
-- (0 when the credits were already spent or reset); amount_cents is the
-- refunded amount from Dodo, is_partial 1 for a partial refund.
-- The payment_id index serves the cumulative-partial-refund lookup
-- (sum of prior revocations for one payment).
CREATE TABLE IF NOT EXISTS credit_revocations (
  refund_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  user_id TEXT,
  email TEXT,
  credits_revoked INTEGER NOT NULL,
  amount_cents INTEGER,
  is_partial INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_credit_revocations_payment ON credit_revocations(payment_id);
