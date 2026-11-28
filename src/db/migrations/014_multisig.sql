-- A4.1f — 2-of-3 custody policies, proposals and approval nonces are shared
-- by every daemon.
--
-- Policies, proposals and the per-entity EIP-712 nonce counter lived in process
-- memory: a proposal raised on one daemon could not be signed or executed on the
-- next, and two daemons each starting their nonce counter at zero could produce
-- two distinct approvals carrying the same nonce. Every row now lives in
-- PostgreSQL and a nonce is allocated by one atomic statement, so concurrent
-- daemons receive distinct nonces and UNIQUE (entity_id, nonce) makes a reused
-- nonce a constraint violation rather than a silent overwrite.

CREATE TABLE IF NOT EXISTS multisig_policies (
  id                TEXT PRIMARY KEY,
  entity_id         TEXT NOT NULL,
  signers           JSONB NOT NULL,
  threshold         INTEGER NOT NULL,
  total             INTEGER NOT NULL,
  protected_actions JSONB NOT NULL,
  created_at        BIGINT NOT NULL,
  active            BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE INDEX IF NOT EXISTS multisig_policies_entity_idx
  ON multisig_policies (entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS multisig_proposals (
  id                TEXT PRIMARY KEY,
  policy_id         TEXT NOT NULL REFERENCES multisig_policies (id),
  entity_id         TEXT NOT NULL,
  action            TEXT NOT NULL,
  payload           JSONB NOT NULL,
  proposed_by       TEXT NOT NULL,
  proposed_at       BIGINT NOT NULL,
  expires_at        BIGINT NOT NULL,
  approval_domain   JSONB NOT NULL,
  approval          JSONB NOT NULL,
  nonce             BIGINT NOT NULL,
  mpc_operation_id  TEXT NOT NULL,
  signatures        JSONB NOT NULL DEFAULT '{}'::jsonb,
  status            TEXT NOT NULL,
  execution_result  JSONB,
  UNIQUE (entity_id, nonce)
);
CREATE INDEX IF NOT EXISTS multisig_proposals_pending_idx
  ON multisig_proposals (entity_id, status);

CREATE TABLE IF NOT EXISTS multisig_approval_nonces (
  entity_id TEXT PRIMARY KEY,
  next      BIGINT NOT NULL
);

COMMENT ON TABLE multisig_policies IS
  '2-of-3 custody policies, shared by every daemon. Only one row per entity is active; the newest policy is the one new proposals bind to.';
COMMENT ON TABLE multisig_proposals IS
  'Custody proposals and their collected EIP-712 approvals. A signature is added with a conditional UPDATE on the signatures object, so two daemons signing the same signer at once record it exactly once.';
COMMENT ON TABLE multisig_approval_nonces IS
  'Per-entity counter for Approval.nonce. Allocation is one atomic INSERT ... ON CONFLICT DO UPDATE, so two daemons never hand out the same nonce; UNIQUE (entity_id, nonce) on proposals backs it up.';
