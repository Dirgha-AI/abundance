-- Migration: double-entry treasury ledger
-- Provides durable, tenant-isolated, idempotent bookkeeping for Abundance Bank.
-- Replaces in-memory Map state when DATABASE_URL is configured (Neon / Cloud SQL).

-- Per-entity treasury accounts. Balance is the source of truth derived from ledger_entries.
CREATE TABLE IF NOT EXISTS ledger_accounts (
  entity_id        TEXT PRIMARY KEY,
  balance_micro    BIGINT NOT NULL DEFAULT 0,      -- micro-tUSD8 (6 decimals)
  version          BIGINT NOT NULL DEFAULT 0,      -- optimistic concurrency counter
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Index for balance lookups
CREATE INDEX IF NOT EXISTS ledger_accounts_entity_idx ON ledger_accounts(entity_id);

-- Double-entry journal: every transaction produces at least one debit and one credit row.
-- idempotency_key guarantees exactly-once processing for retried x402 / payroll calls.
CREATE TABLE IF NOT EXISTS ledger_entries (
  entry_id          TEXT PRIMARY KEY,
  transaction_id    TEXT NOT NULL,
  entity_id         TEXT NOT NULL,
  direction         TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_micro      BIGINT NOT NULL CHECK (amount_micro > 0),
  counterparty      TEXT,                          -- counterparty entity_id or external address
  counterparty_addr TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,          -- client-provided, server-enforced uniqueness
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ledger_entries_transaction_idx ON ledger_entries(transaction_id);
CREATE INDEX IF NOT EXISTS ledger_entries_entity_idx ON ledger_entries(entity_id);
CREATE INDEX IF NOT EXISTS ledger_entries_idempotency_idx ON ledger_entries(idempotency_key);

-- Transaction header linking entries together.
CREATE TABLE IF NOT EXISTS ledger_transactions (
  transaction_id    TEXT PRIMARY KEY,
  entity_id         TEXT NOT NULL,
  type              TEXT NOT NULL,                 -- 'x402' | 'escrow_70_20_10' | 'payroll' | 'capital_deposit' | 'bounty_earn' | 'refund'
  description       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'settled' | 'blocked'
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ledger_transactions_entity_idx ON ledger_transactions(entity_id);
CREATE INDEX IF NOT EXISTS ledger_transactions_type_idx ON ledger_transactions(type);

-- Entity policy state (kill switch, caps, allowlist) persisted per tenant.
CREATE TABLE IF NOT EXISTS entity_policies (
  entity_id             TEXT PRIMARY KEY,
  per_tx_limit_micro    BIGINT NOT NULL DEFAULT 0,
  daily_spend_limit_micro BIGINT NOT NULL DEFAULT 0,
  daily_spent_micro     BIGINT NOT NULL DEFAULT 0,
  kill_switch_active    BOOLEAN NOT NULL DEFAULT FALSE,
  enforce_allowlist     BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS entity_policies_entity_idx ON entity_policies(entity_id);
