-- A6.5 — travel-rule (IVMS-101) records travel with the transfer.
--
-- The fields are what the counterparty sent, validated and normalised, plus a
-- sha256 over the canonical payload. `payload_hash` is what makes the record
-- evidence: it proves the stored payload is the one that was captured, and a
-- later edit to the JSONB cannot go unnoticed when compared to an audit row.
--
-- `id` is unique and `transfer_id` is indexed: one transfer can be re-attempted
-- (a retry stores nothing new because the transfer id is the identity), and an
-- examiner asking "what travelled with transfer X" gets an index scan, not a
-- full table scan.

CREATE TABLE IF NOT EXISTS travel_rule_records (
  id                 TEXT PRIMARY KEY,
  transfer_id        TEXT NOT NULL,
  entity_id          TEXT NOT NULL,
  jurisdiction       TEXT NOT NULL CHECK (jurisdiction IN ('EU','UK','US','FATF')),
  counterparty_type  TEXT NOT NULL CHECK (counterparty_type IN ('casp','self_hosted_wallet')),
  amount_micro       BIGINT NOT NULL CHECK (amount_micro > 0),
  chain              TEXT NOT NULL,
  payload_version    TEXT NOT NULL DEFAULT 'ivms101',
  payload            JSONB NOT NULL,
  payload_hash       TEXT NOT NULL,
  captured_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS travel_rule_records_transfer_idx ON travel_rule_records (transfer_id);
CREATE INDEX IF NOT EXISTS travel_rule_records_entity_idx ON travel_rule_records (entity_id);
