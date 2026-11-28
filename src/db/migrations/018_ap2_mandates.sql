-- S5 — AP2 mandates as durable authorization evidence.
--
-- A mandate states why a payment is authorised (payee, ceiling, expiry, prose
-- purpose) and is signed by the principal with EIP-712. It was a field in the
-- request only: nothing recorded it, so the ledger could not show the "why" after
-- the fact and a second daemon could not see that a nonce had been spent.
--
-- (issuer, nonce) is unique: a nonce cannot be registered under two mandates.
-- consume is a conditional UPDATE … RETURNING, so one mandate authorises one
-- payment even when two replicas settle at the same moment.

CREATE TABLE IF NOT EXISTS ap2_mandates (
  mandate_id             TEXT PRIMARY KEY,
  entity_id              TEXT NOT NULL,
  issuer                 TEXT NOT NULL,
  agent_id               TEXT NOT NULL,
  subject                TEXT NOT NULL,
  payee                  TEXT NOT NULL,
  asset                  TEXT NOT NULL,
  chain_id               BIGINT NOT NULL,
  max_amount_micro       BIGINT NOT NULL,
  escrow                 TEXT NOT NULL,
  purpose                TEXT NOT NULL,
  issued_at              BIGINT NOT NULL,
  expires_at             BIGINT NOT NULL,
  nonce                  TEXT NOT NULL,
  fingerprint            TEXT NOT NULL,
  signature              TEXT,
  consumed_at            TIMESTAMPTZ,
  consumed_by_payment_id TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (issuer, nonce)
);

CREATE INDEX IF NOT EXISTS ap2_mandates_entity_idx ON ap2_mandates (entity_id, expires_at);

COMMENT ON TABLE ap2_mandates IS
  'Signed AP2 mandates: the principal''s stated intent behind a payment. (issuer, nonce) is unique; consume is a conditional UPDATE so one mandate authorises one payment across daemons.';
