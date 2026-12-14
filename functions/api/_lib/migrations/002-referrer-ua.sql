-- ThreadGrab: privacy-light source logging on the usage ledger.
--
-- Applied 2026-12-14 via the D1 query API (second Cloudflare account,
-- database threadgrab-db ec98f771-73b9-4910-8170-d07f7ed1ac30), BEFORE the
-- code that writes these columns was deployed. As with 001, this file is
-- the record of the DDL, not a migration-runner input.
--
-- referrer_host: hostname only (e.g. 'google.com'), never a full URL;
--   NULL = direct visit or internal navigation.
-- ua_class: 'browser' | 'mobile' | 'bot' | 'other'; raw UA never stored.
-- Both nullable: rows written before 2026-12-14 stay NULL.
ALTER TABLE parse_calls ADD COLUMN referrer_host TEXT;
ALTER TABLE parse_calls ADD COLUMN ua_class TEXT;
ALTER TABLE downloads ADD COLUMN referrer_host TEXT;
ALTER TABLE downloads ADD COLUMN ua_class TEXT;
CREATE INDEX IF NOT EXISTS idx_parse_calls_referrer ON parse_calls(referrer_host);
