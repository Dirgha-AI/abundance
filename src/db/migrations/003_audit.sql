-- Migration: hash-chained immutable audit log
-- Each row stores hash(prev_row || row_data) so tampering is detectable.
-- Stream to WORM object storage (S3 Object Lock / GCS Bucket Lock) for regulatory inspection.

CREATE TABLE IF NOT EXISTS audit_events (
  audit_id      TEXT PRIMARY KEY,
  entity_id     TEXT NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  outcome       TEXT NOT NULL CHECK (outcome IN ('allowed', 'blocked', 'recorded')),
  detail        TEXT NOT NULL,
  timestamp     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  prev_hash     TEXT NOT NULL,              -- hash of previous audit row (genesis uses empty string)
  row_hash      TEXT NOT NULL UNIQUE,       -- SHA-256(prev_hash || audit_id || entity_id || actor || action || outcome || detail || timestamp)
  seq           BIGINT NOT NULL             -- monotonic sequence for ordering
);

CREATE INDEX IF NOT EXISTS audit_events_entity_idx ON audit_events(entity_id);
CREATE INDEX IF NOT EXISTS audit_events_seq_idx ON audit_events(seq DESC);
CREATE INDEX IF NOT EXISTS audit_events_row_hash_idx ON audit_events(row_hash);

-- Chain integrity view: verifies each row's row_hash matches recomputed hash.
-- Used by reconciliation workers to detect tampering.
CREATE OR REPLACE VIEW audit_chain_integrity AS
SELECT
  audit_id,
  seq,
  row_hash,
  CASE
    WHEN seq = 1 THEN
      CASE WHEN row_hash = encode(digest(('' || audit_id || entity_id || actor || action || outcome || detail || timestamp)::bytea, 'sha256'), 'hex') THEN true ELSE false END
    ELSE
      CASE WHEN row_hash = encode(digest((prev_hash || audit_id || entity_id || actor || action || outcome || detail || timestamp)::bytea, 'sha256'), 'hex') THEN true ELSE false END
  END AS hash_valid
FROM audit_events
ORDER BY seq ASC;
