-- Migration: make the audit hash chain tamper-evident across rows and atomic under concurrency.
--
-- Two defects in 003_audit.sql are fixed here.
--
-- 1. The integrity view recomputed each row's hash using that row's OWN prev_hash column, so a
--    rewrite that kept prev_hash consistent with itself passed verification row by row. The chain
--    must be checked against the hash actually stored on the preceding row.
-- 2. `seq` had no uniqueness constraint, so two concurrent appends could both read MAX(seq) and
--    insert the same value, forking the chain. Appends are now serialized behind an advisory lock
--    in src/db/ledger.ts and this index makes a duplicate allocation fail loudly instead of silently.

CREATE UNIQUE INDEX IF NOT EXISTS audit_events_seq_uq ON audit_events(seq);

CREATE OR REPLACE VIEW audit_chain_integrity AS
WITH ordered AS (
  SELECT
    audit_id,
    seq,
    row_hash,
    prev_hash,
    entity_id,
    actor,
    action,
    outcome,
    detail,
    timestamp,
    LAG(row_hash) OVER (ORDER BY seq) AS prior_row_hash,
    MIN(seq) OVER () AS genesis_seq
  FROM audit_events
), checked AS (
  SELECT
    audit_id,
    seq,
    row_hash,
    -- The genesis row must declare an empty predecessor; every other row must point at the hash
    -- actually stored on the row before it. Deleting the oldest rows therefore also fails.
    CASE WHEN seq = genesis_seq THEN prev_hash = '' ELSE prev_hash = prior_row_hash END AS link_valid,
    row_hash = encode(
      digest(
        convert_to(
          COALESCE(prev_hash, '') || audit_id || entity_id || actor || action || outcome || detail || timestamp,
          'UTF8'
        ),
        'sha256'
      ),
      'hex'
    ) AS content_valid
  FROM ordered
)
SELECT
  audit_id,
  seq,
  row_hash,
  link_valid AND content_valid AS hash_valid,
  link_valid,
  content_valid
FROM checked
ORDER BY seq ASC;
