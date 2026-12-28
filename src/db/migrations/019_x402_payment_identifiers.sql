-- x402 payment-identifier idempotency records.
--
-- The client attaches `extensions["payment-identifier"].info.id` to its
-- PaymentPayload. The resource server binds the id to a normalized fingerprint
-- of the paid operation and stores the completed response:
--
--   new id                          -> claim (in_flight), process, complete
--   same id, same fingerprint       -> replay the cached response
--   same id, different fingerprint  -> 409 Conflict
--   required: true, no id           -> 400 Bad Request
--
-- (scope, identifier) is the primary key so the claim is atomic across
-- replicas: two concurrent requests with the same id cannot both process.
-- scope is the tenant/route boundary (for example `resource:<listingId>`).

CREATE TABLE IF NOT EXISTS x402_payment_identifiers (
  scope            TEXT NOT NULL,
  identifier       TEXT NOT NULL,
  fingerprint      TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('in_flight','complete')),
  response_status  INTEGER,
  response_body    JSONB,
  response_headers JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at     TIMESTAMPTZ,
  PRIMARY KEY (scope, identifier)
);

CREATE INDEX IF NOT EXISTS x402_payment_identifiers_state_idx ON x402_payment_identifiers(state);
