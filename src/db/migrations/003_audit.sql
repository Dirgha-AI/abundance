-- Migration: hash-chained immutable audit log
-- Each row stores hash(prev_row || row_data) so tampering is detectable.
-- Stream to WORM object storage (S3 Object Lock / GCS Bucket Lock) for regulatory inspection.
--
-- digest() below comes from pgcrypto, which this migration creates so the chain
-- can be applied to a fresh database in order. Restores do the same: the dump
-- carries the extension, and scripts/backup-db.sh creates it before verifying.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS audit_events (
  audit_id      TEXT PRIMARY KEY,
  entity_id     TEXT NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('allowed', 'blocked', 'recorded')),
  detail        TEXT NOT NULL,
  -- TEXT (ISO-8601 string), NOT TIMESTAMPTZ: the hash is computed over the exact
  -- string, so storing it verbatim keeps insert-time and verify-time hashes identical.
  -- TIMESTAMPTZ would re-render in session timezone and break chain verification.
  timestamp     TEXT NOT NULL,
  prev_hash     TEXT NOT NULL,              -- hash of previous audit row (genesis uses empty string)
  row_hash      TEXT NOT NULL UNIQUE,       -- SHA-256(prev_hash || audit_id || entity_id || actor || action || outcome || detail || timestamp)
  seq           BIGINT NOT NULL             -- monotonic sequence for ordering
);

CREATE INDEX IF NOT EXISTS audit_events_entity_idx ON audit_events(entity_id);
CREATE INDEX IF NOT EXISTS audit_events_seq_idx ON audit_events(seq DESC);
CREATE INDEX IF NOT EXISTS audit_events_row_hash_idx ON audit_events(row_hash);

-- Chain integrity view: verifies each row's row_hash matches recomputed hash.
-- Used by reconciliation workers to detect tampering.
-- NOTE: convert_to(..., 'UTF8') is required because the application hashes UTF-8
-- bytes (Node createHash), while the DB server encoding may differ (e.g. WIN1252).
-- Casting text::bytea would hash server-encoding bytes and break verification for
-- any non-ASCII detail (em-dash, ellipsis, etc.).
CREATE OR REPLACE VIEW audit_chain_integrity AS
SELECT
  audit_id,
  seq,
  row_hash,
  CASE
    WHEN seq = 1 THEN
      CASE WHEN row_hash = encode(digest(convert_to('' || audit_id || entity_id || actor || action || outcome || detail || timestamp, 'UTF8'), 'sha256'), 'hex') THEN true ELSE false END
    ELSE
      CASE WHEN row_hash = encode(digest(convert_to(prev_hash || audit_id || entity_id || actor || action || outcome || detail || timestamp, 'UTF8'), 'sha256'), 'hex') THEN true ELSE false END
  END AS hash_valid
FROM audit_events
ORDER BY seq ASC;
