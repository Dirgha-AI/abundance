-- A6.1 — every committed ledger row records the policy set that allowed it.
--
-- A payment could be audited only as "the engine said yes". The engine's
-- guardrails are now a versioned Cedar policy set (src/policy/cedar.ts), and a
-- decision is only useful after the fact if the exact rules can be named:
-- `policy_version_hash` is a sha256 over the compiled policy text and
-- `determining_policies` holds the Cedar policy ids that produced the decision.
-- Rows written before this migration keep NULL and read as "no policy evidence
-- recorded", never as "policy passed".

ALTER TABLE ledger_transactions
  ADD COLUMN IF NOT EXISTS policy_engine       TEXT,
  ADD COLUMN IF NOT EXISTS policy_version_hash TEXT,
  ADD COLUMN IF NOT EXISTS determining_policies JSONB;
