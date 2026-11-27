-- Migration: durable x402 payment non-reuse
-- Replaces the in-process replay Set when DATABASE_URL is configured.
-- A key is inserted 'in_flight' before the engine debits, and marked
-- 'committed' once the payment is credited. A row left 'in_flight' by a crash
-- fails closed: the key stays reserved until an operator clears it.

CREATE TABLE IF NOT EXISTS x402_payment_claims (
  payment_key   TEXT PRIMARY KEY,                 -- v1:<paymentId> or v2:<network>:<asset>:<payer>:<nonce>
  entity_id     TEXT,                             -- paying entity, for operator queries
  state         TEXT NOT NULL CHECK (state IN ('in_flight', 'committed')),
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  committed_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS x402_payment_claims_state_idx ON x402_payment_claims(state);
CREATE INDEX IF NOT EXISTS x402_payment_claims_entity_idx ON x402_payment_claims(entity_id);

COMMENT ON TABLE x402_payment_claims IS
  'Exactly-once x402 settlement keys. Inserted before the debit, marked committed after the credit; a replayed key hits the primary key and is refused with 409.';
