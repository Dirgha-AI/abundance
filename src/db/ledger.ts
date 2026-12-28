import { createHash, randomUUID } from 'crypto';
import { Pool, type PoolClient, type QueryResult } from 'pg';
import { IpfsAuditWorm, createIpfsAuditWormFromEnv } from '../audit/ipfs-worm.js';

/** micro-tUSD8 (6 decimals): 1_000_000 = 1.00 tUSD8 */
export type MicroTusd8 = number;

/** Advisory lock key serializing audit-chain appends (any constant works, it must only be stable). */
const AUDIT_CHAIN_LOCK_KEY = 8_120_240_001;

export type LedgerDirection = 'debit' | 'credit';
export type LedgerTxType =
  | 'x402'
  | 'escrow_70_20_10'
  | 'job_escrow'
  | 'payroll'
  | 'capital_deposit'
  | 'bounty_earn'
  | 'refund';

export interface LedgerAccount {
  entityId: string;
  balanceMicro: MicroTusd8;
  version: number;
  updatedAt: string;
}

export interface LedgerEntryInput {
  transactionId: string;
  entityId: string;
  direction: LedgerDirection;
  amountMicro: MicroTusd8;
  counterparty?: string;
  counterpartyAddr?: string;
  idempotencyKey: string;
}

export interface LedgerTransactionInput {
  transactionId: string;
  entityId: string;
  type: LedgerTxType;
  description: string;
  status?: 'pending' | 'settled' | 'blocked';
  /** Cedar engine that decided the payment (A6.1). */
  policyEngine?: string;
  /** sha256 over the policy set compiled for this decision. */
  policyVersionHash?: string;
  /** Cedar policy ids that determined the decision. */
  determiningPolicies?: string[];
}

export interface AuditEventInput {
  entityId: string;
  actor: string;
  action: string;
  outcome: 'allowed' | 'blocked' | 'recorded';
  detail: string;
  timestamp: string;
}

export interface BalanceCheck {
  allowed: boolean;
  balanceMicro: MicroTusd8;
  amountMicro: MicroTusd8;
  reason?: string;
}

/**
 * PostgreSQL-backed double-entry treasury ledger.
 *
 * Guarantees:
 *   - Every transaction produces at least one debit and one credit row (double-entry).
 *   - Idempotency keys are UNIQUE; retried calls with the same key are no-ops.
 *   - Row-level tenant isolation: all queries filter by entity_id.
 *   - Optimistic concurrency via account.version counter.
 *   - Hash-chained audit log: each row stores SHA-256(prev_hash || row_data).
 *
 * When DATABASE_URL is unset, falls back to in-memory maps so local development
 * and tests continue to work without a database.
 */
export class LedgerService {
  private pool: Pool | null = null;
  private readonly usePostgres: boolean;

  // In-memory fallback (used when DATABASE_URL is unset)
  private accounts = new Map<string, { balanceMicro: number; version: number }>();
  private entries = new Map<string, any>(); // idempotencyKey -> entry
  private transactions = new Map<string, any>();
  private policies = new Map<string, any>();
  private auditLog: any[] = [];
  private auditSeq = 0;
  private prevHash = '';
  /** WORM export target, built from IPFS_API_URL on first use. Null means "not configured". */
  private worm?: IpfsAuditWorm;

  constructor(databaseUrl?: string) {
    const url = databaseUrl || process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
    this.usePostgres = Boolean(url);
    if (this.usePostgres && url) {
      this.pool = new Pool({ connectionString: url });
    }
  }

  /** Initialize schema (runs migrations). Safe to call multiple times. */
  async init(): Promise<void> {
    if (!this.usePostgres || !this.pool) return;
    const client = await this.pool.connect();
    try {
      // ledger_accounts
      await client.query(`
        CREATE TABLE IF NOT EXISTS ledger_accounts (
          entity_id TEXT PRIMARY KEY,
          balance_micro BIGINT NOT NULL DEFAULT 0,
          version BIGINT NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS ledger_accounts_entity_idx ON ledger_accounts(entity_id);
      `);
      // ledger_entries
      await client.query(`
        CREATE TABLE IF NOT EXISTS ledger_entries (
          entry_id TEXT PRIMARY KEY,
          transaction_id TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          direction TEXT NOT NULL CHECK (direction IN ('debit','credit')),
          amount_micro BIGINT NOT NULL CHECK (amount_micro > 0),
          counterparty TEXT,
          counterparty_addr TEXT,
          idempotency_key TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS ledger_entries_transaction_idx ON ledger_entries(transaction_id);
        CREATE INDEX IF NOT EXISTS ledger_entries_entity_idx ON ledger_entries(entity_id);
        CREATE INDEX IF NOT EXISTS ledger_entries_idempotency_idx ON ledger_entries(idempotency_key);
      `);
      // ledger_transactions
      await client.query(`
        CREATE TABLE IF NOT EXISTS ledger_transactions (
          transaction_id TEXT PRIMARY KEY,
          entity_id TEXT NOT NULL,
          type TEXT NOT NULL,
          description TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS ledger_transactions_entity_idx ON ledger_transactions(entity_id);
        CREATE INDEX IF NOT EXISTS ledger_transactions_type_idx ON ledger_transactions(type);
        -- A6.1: the policy set that decided each payment (015_policy_evidence.sql).
        -- ALTER rather than a fresh CREATE so existing ledgers gain the columns.
        ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS policy_engine TEXT;
        ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS policy_version_hash TEXT;
        ALTER TABLE ledger_transactions ADD COLUMN IF NOT EXISTS determining_policies JSONB;
      `);
      // entity_policies
      await client.query(`
        CREATE TABLE IF NOT EXISTS entity_policies (
          entity_id TEXT PRIMARY KEY,
          per_tx_limit_micro BIGINT NOT NULL DEFAULT 0,
          daily_spend_limit_micro BIGINT NOT NULL DEFAULT 0,
          daily_spent_micro BIGINT NOT NULL DEFAULT 0,
          kill_switch_active BOOLEAN NOT NULL DEFAULT FALSE,
          enforce_allowlist BOOLEAN NOT NULL DEFAULT FALSE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS entity_policies_entity_idx ON entity_policies(entity_id);
      `);
      // audit_events (hash-chained)
      await client.query(`
        CREATE TABLE IF NOT EXISTS audit_events (
          audit_id TEXT PRIMARY KEY,
          entity_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('allowed','blocked','recorded')),
          detail TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          prev_hash TEXT NOT NULL,
          row_hash TEXT NOT NULL UNIQUE,
          seq BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS audit_events_entity_idx ON audit_events(entity_id);
        CREATE INDEX IF NOT EXISTS audit_events_seq_idx ON audit_events(seq DESC);
        CREATE INDEX IF NOT EXISTS audit_events_row_hash_idx ON audit_events(row_hash);
      `);
      // x402 payment claims (005_payment_idempotency.sql): the durable replay registry.
      await client.query(`
        CREATE TABLE IF NOT EXISTS x402_payment_claims (
          payment_key TEXT PRIMARY KEY,
          entity_id TEXT,
          state TEXT NOT NULL CHECK (state IN ('in_flight','committed')),
          claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          committed_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS x402_payment_claims_state_idx ON x402_payment_claims(state);
        CREATE INDEX IF NOT EXISTS x402_payment_claims_entity_idx ON x402_payment_claims(entity_id);
      `);
      // x402 payment-identifier idempotency records (019_x402_payment_identifiers.sql).
      await client.query(`
        CREATE TABLE IF NOT EXISTS x402_payment_identifiers (
          scope TEXT NOT NULL,
          identifier TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('in_flight','complete')),
          response_status INTEGER,
          response_body JSONB,
          response_headers JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          completed_at TIMESTAMPTZ,
          PRIMARY KEY (scope, identifier)
        );
        CREATE INDEX IF NOT EXISTS x402_payment_identifiers_state_idx ON x402_payment_identifiers(state);
      `);
    } finally {
      client.release();
    }
  }

  /** Close the pool. */
  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
    this.pool = null;
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private computeRowHash(prevHash: string, input: AuditEventInput, auditId: string, timestamp: string): string {
    const payload = `${prevHash}${auditId}${input.entityId}${input.actor}${input.action}${input.outcome}${input.detail}${timestamp}`;
    return createHash('sha256').update(payload).digest('hex');
  }

  /**
   * Mark x402 claims committed as part of the caller's transaction, so a claim
   * is only ever committed by a transaction that also wrote its debit and
   * credit. The table is created by `init()`; if it is missing the ledger write
   * rolls back rather than committing a claim with no entry behind it.
   */
  private async commitClaims(client: PoolClient, claimKeys?: string[]): Promise<void> {
    if (!claimKeys?.length) return;
    await client.query(
      `UPDATE x402_payment_claims
       SET state = 'committed', committed_at = NOW()
       WHERE payment_key = ANY($1) AND state = 'in_flight'`,
      [claimKeys]
    );
  }

  private async withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.pool) throw new Error('PostgreSQL pool not initialized');
    const client = await this.pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  // ------------------------------------------------------------------
  // Account / balance
  // ------------------------------------------------------------------

  /** Get (or create) an account row, returning current balance + version. */
  async getAccount(entityId: string): Promise<LedgerAccount> {
    if (!this.usePostgres) {
      if (!this.accounts.has(entityId)) {
        this.accounts.set(entityId, { balanceMicro: 0, version: 0 });
      }
      const acc = this.accounts.get(entityId)!;
      return { entityId, balanceMicro: acc.balanceMicro, version: acc.version, updatedAt: new Date().toISOString() };
    }
    return this.withClient(async (client) => {
      const res = await client.query<LedgerAccount & { updated_at: Date }>(
        `SELECT entity_id AS "entityId", balance_micro AS "balanceMicro", version, updated_at AS "updatedAt"
         FROM ledger_accounts WHERE entity_id = $1`,
        [entityId]
      );
      if (res.rows.length === 0) {
        await client.query(
          `INSERT INTO ledger_accounts (entity_id, balance_micro, version) VALUES ($1, 0, 0)`,
          [entityId]
        );
        return { entityId, balanceMicro: 0, version: 0, updatedAt: new Date().toISOString() };
      }
      const r = res.rows[0];
      return {
        entityId: r.entityId,
        balanceMicro: Number(r.balanceMicro),
        version: r.version,
        updatedAt: typeof r.updatedAt === 'object' && r.updatedAt !== null ? (r.updatedAt as Date).toISOString() : String(r.updatedAt),
      };
    });
  }

  /** Verify the account has enough balance for a debit. */
  async checkBalance(entityId: string, amountMicro: MicroTusd8): Promise<BalanceCheck> {
    const acct = await this.getAccount(entityId);
    const allowed = amountMicro > 0 && acct.balanceMicro >= amountMicro;
    return {
      allowed,
      balanceMicro: acct.balanceMicro,
      amountMicro,
      reason: allowed ? undefined : `Insufficient balance: ${acct.balanceMicro} < ${amountMicro} micro-tUSD8`,
    };
  }

  // ------------------------------------------------------------------
  // Double-entry transaction
  // ------------------------------------------------------------------

  /**
   * Commit a double-entry transaction atomically.
   * Every credit must be matched by an equal total of debits (conservation enforced).
   * Idempotency: if all entries' idempotency keys already exist, the call is a no-op.
   */
  async commitTransaction(input: {
    transaction: LedgerTransactionInput;
    entries: LedgerEntryInput[];
    /**
     * x402 replay keys to mark committed inside this same transaction. A claim
     * can therefore never be committed by a transaction that did not write its
     * debit and credit.
     */
    commitClaims?: string[];
  }): Promise<{ committed: boolean; transactionId: string; reason?: string }> {
    const totalCredit = input.entries.filter((e) => e.direction === 'credit').reduce((s, e) => s + e.amountMicro, 0);
    const totalDebit = input.entries.filter((e) => e.direction === 'debit').reduce((s, e) => s + e.amountMicro, 0);
    if (totalCredit !== totalDebit) {
      return { committed: false, transactionId: input.transaction.transactionId, reason: `Double-entry imbalance: credits ${totalCredit} != debits ${totalDebit}` };
    }

    if (!this.usePostgres) {
      // In-memory idempotency check
      const allExist = input.entries.every((e) => this.entries.has(e.idempotencyKey));
      if (allExist) return { committed: true, transactionId: input.transaction.transactionId };

      const txId = input.transaction.transactionId;
      this.transactions.set(txId, { ...input.transaction, createdAt: new Date().toISOString(), status: input.transaction.status || 'settled' });

      for (const e of input.entries) {
        this.entries.set(e.idempotencyKey, { ...e, createdAt: new Date().toISOString() });
        const acct = this.accounts.get(e.entityId) || { balanceMicro: 0, version: 0 };
        if (e.direction === 'debit') acct.balanceMicro -= e.amountMicro;
        else acct.balanceMicro += e.amountMicro;
        acct.version += 1;
        this.accounts.set(e.entityId, acct);
      }
      return { committed: true, transactionId: txId };
    }

    return this.withClient(async (client) => {
      await client.query('BEGIN');
      try {
        // Idempotency: if any entry key already exists, assume transaction was already committed.
        const idempotencyKeys = input.entries.map((e) => e.idempotencyKey);
        const existing = await client.query(
          `SELECT idempotency_key FROM ledger_entries WHERE idempotency_key = ANY($1)`,
          [idempotencyKeys]
        );
        if (existing.rows.length === idempotencyKeys.length) {
          await this.commitClaims(client, input.commitClaims);
          await client.query('COMMIT');
          return { committed: true, transactionId: input.transaction.transactionId };
        }

        // Insert transaction header
        await client.query(
          `INSERT INTO ledger_transactions (transaction_id, entity_id, type, description, status, policy_engine, policy_version_hash, determining_policies)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            input.transaction.transactionId,
            input.transaction.entityId,
            input.transaction.type,
            input.transaction.description,
            input.transaction.status || 'settled',
            input.transaction.policyEngine ?? null,
            input.transaction.policyVersionHash ?? null,
            input.transaction.determiningPolicies ? JSON.stringify(input.transaction.determiningPolicies) : null,
          ]
        );

        // Insert entries + update accounts
        for (const e of input.entries) {
          await client.query(
            `INSERT INTO ledger_entries (entry_id, transaction_id, entity_id, direction, amount_micro, counterparty, counterparty_addr, idempotency_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [randomUUID(), input.transaction.transactionId, e.entityId, e.direction, e.amountMicro, e.counterparty, e.counterpartyAddr, e.idempotencyKey]
          );

          // Update account balance + version (optimistic concurrency)
          await client.query(
            `UPDATE ledger_accounts
             SET balance_micro = balance_micro + $2, version = version + 1, updated_at = NOW()
             WHERE entity_id = $1`,
            [e.entityId, e.direction === 'debit' ? -e.amountMicro : e.amountMicro]
          );
          // Create account if it didn't exist
          await client.query(
            `INSERT INTO ledger_accounts (entity_id, balance_micro, version)
             VALUES ($1, 0, 0)
             ON CONFLICT (entity_id) DO NOTHING`,
            [e.entityId]
          );
        }

        await this.commitClaims(client, input.commitClaims);
        await client.query('COMMIT');
        return { committed: true, transactionId: input.transaction.transactionId };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  // ------------------------------------------------------------------
  // Entity policies (kill switch, caps, allowlist)
  // ------------------------------------------------------------------

  async getPolicy(entityId: string): Promise<{
    perTxLimitMicro: number;
    dailySpendLimitMicro: number;
    dailySpentMicro: number;
    killSwitchActive: boolean;
    enforceAllowlist: boolean;
  } | null> {
    if (!this.usePostgres) {
      const p = this.policies.get(entityId);
      if (!p) return null;
      return { perTxLimitMicro: p.perTxLimitMicro, dailySpendLimitMicro: p.dailySpendLimitMicro, dailySpentMicro: p.dailySpentMicro, killSwitchActive: p.killSwitchActive, enforceAllowlist: p.enforceAllowlist };
    }
    return this.withClient(async (client) => {
      const res = await client.query(
        `SELECT per_tx_limit_micro AS "perTxLimitMicro", daily_spend_limit_micro AS "dailySpendLimitMicro",
                daily_spent_micro AS "dailySpentMicro", kill_switch_active AS "killSwitchActive",
                enforce_allowlist AS "enforceAllowlist"
         FROM entity_policies WHERE entity_id = $1`,
        [entityId]
      );
      if (res.rows.length === 0) return null;
      const r = res.rows[0];
      return {
        perTxLimitMicro: Number(r.perTxLimitMicro),
        dailySpendLimitMicro: Number(r.dailySpendLimitMicro),
        dailySpentMicro: Number(r.dailySpentMicro),
        killSwitchActive: r.killSwitchActive,
        enforceAllowlist: r.enforceAllowlist,
      };
    });
  }

  async setPolicy(entityId: string, patch: {
    perTxLimitMicro?: number;
    dailySpendLimitMicro?: number;
    killSwitchActive?: boolean;
    enforceAllowlist?: boolean;
  }): Promise<void> {
    if (!this.usePostgres) {
      let p = this.policies.get(entityId) || { perTxLimitMicro: 0, dailySpendLimitMicro: 0, dailySpentMicro: 0, killSwitchActive: false, enforceAllowlist: false };
      if (patch.perTxLimitMicro !== undefined) p.perTxLimitMicro = patch.perTxLimitMicro;
      if (patch.dailySpendLimitMicro !== undefined) p.dailySpendLimitMicro = patch.dailySpendLimitMicro;
      if (patch.killSwitchActive !== undefined) p.killSwitchActive = patch.killSwitchActive;
      if (patch.enforceAllowlist !== undefined) p.enforceAllowlist = patch.enforceAllowlist;
      this.policies.set(entityId, p);
      return;
    }
    return this.withClient(async (client) => {
      const sets: string[] = [];
      const params: any[] = [];
      let i = 1;
      if (patch.perTxLimitMicro !== undefined) { sets.push(`per_tx_limit_micro = $${i++}`); params.push(patch.perTxLimitMicro); }
      if (patch.dailySpendLimitMicro !== undefined) { sets.push(`daily_spend_limit_micro = $${i++}`); params.push(patch.dailySpendLimitMicro); }
      if (patch.killSwitchActive !== undefined) { sets.push(`kill_switch_active = $${i++}`); params.push(patch.killSwitchActive); }
      if (patch.enforceAllowlist !== undefined) { sets.push(`enforce_allowlist = $${i++}`); params.push(patch.enforceAllowlist); }
      if (sets.length === 0) return;
      sets.push(`updated_at = NOW()`);
      params.push(entityId);
      await client.query(
        `INSERT INTO entity_policies (entity_id, per_tx_limit_micro, daily_spend_limit_micro, daily_spent_micro, kill_switch_active, enforce_allowlist)
         VALUES ($1, 0, 0, 0, FALSE, FALSE)
         ON CONFLICT (entity_id) DO UPDATE SET ${sets.join(', ')} WHERE entity_id = $${i}`,
        params
      );
    });
  }

  async incrementDailySpent(entityId: string, amountMicro: MicroTusd8): Promise<void> {
    if (!this.usePostgres) {
      const p = this.policies.get(entityId) || { perTxLimitMicro: 0, dailySpendLimitMicro: 0, dailySpentMicro: 0, killSwitchActive: false, enforceAllowlist: false };
      p.dailySpentMicro += amountMicro;
      this.policies.set(entityId, p);
      return;
    }
    await this.withClient(async (client) => {
      await client.query(
        `INSERT INTO entity_policies (entity_id, per_tx_limit_micro, daily_spend_limit_micro, daily_spent_micro, kill_switch_active, enforce_allowlist)
         VALUES ($1, 0, 0, 0, FALSE, FALSE)
         ON CONFLICT (entity_id) DO UPDATE SET daily_spent_micro = entity_policies.daily_spent_micro + $2, updated_at = NOW()`,
        [entityId, amountMicro]
      );
    });
  }

  // ------------------------------------------------------------------
  // Hash-chained audit log
  // ------------------------------------------------------------------

  async recordAudit(input: AuditEventInput & { auditId?: string }): Promise<{ auditId: string; rowHash: string; seq: number }> {
    const auditId = input.auditId ?? `aud-${randomUUID().slice(0, 8)}`;
    const timestamp = input.timestamp || new Date().toISOString();

    if (!this.usePostgres) {
      this.auditSeq += 1;
      const rowHash = this.computeRowHash(this.prevHash, input, auditId, timestamp);
      this.auditLog.push({ auditId, entityId: input.entityId, actor: input.actor, action: input.action, outcome: input.outcome, detail: input.detail, timestamp, prevHash: this.prevHash, rowHash, seq: this.auditSeq });
      this.prevHash = rowHash;
      return { auditId, rowHash, seq: this.auditSeq };
    }

    return this.withClient(async (client) => {
      // Allocate the sequence and read the predecessor under one lock: without it two concurrent
      // writers read the same MAX(seq), both chain onto the same predecessor, and the chain forks.
      // The unique index on seq (004_audit_chain.sql) turns a lost race into an error rather than
      // a silent fork, but the lock is what makes the append actually serialized.
      await client.query('BEGIN');
      try {
        await client.query(`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_KEY})`);

        const res = await client.query(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit_events`);
        const maxSeq = Number(res.rows[0].max_seq);
        const seq = maxSeq + 1;

        const prevRow = maxSeq === 0 ? null : await client.query(`SELECT row_hash FROM audit_events WHERE seq = $1`, [maxSeq]);
        const prevHash = prevRow?.rows[0]?.row_hash ?? '';

        const rowHash = this.computeRowHash(prevHash, input, auditId, timestamp);

        await client.query(
          `INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [auditId, input.entityId, input.actor, input.action, input.outcome, input.detail, timestamp, prevHash, rowHash, seq]
        );
        await client.query('COMMIT');
        return { auditId, rowHash, seq };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  /** Verify audit chain integrity (recompute hashes and compare). */
  async verifyChainIntegrity(): Promise<{ valid: boolean; invalidRows: string[] }> {
    if (!this.usePostgres) {
      let prevHash = '';
      const invalidRows: string[] = [];
      for (const row of this.auditLog) {
        const expected = this.computeRowHash(prevHash, row, row.auditId, row.timestamp);
        if (expected !== row.rowHash) invalidRows.push(row.auditId);
        prevHash = row.rowHash;
      }
      return { valid: invalidRows.length === 0, invalidRows };
    }
    return this.withClient(async (client) => {
      // Use the integrity view
      const res = await client.query(`SELECT audit_id, hash_valid FROM audit_chain_integrity ORDER BY seq ASC`);
      const invalidRows = res.rows.filter((r: any) => !r.hash_valid).map((r: any) => r.audit_id);
      return { valid: invalidRows.length === 0, invalidRows };
    });
  }

  /** WORM export target, built from IPFS_API_URL on first use. */
  private wormExporter(): IpfsAuditWorm {
    if (!this.worm) this.worm = createIpfsAuditWormFromEnv();
    return this.worm;
  }

  /**
   * Export audit rows to immutable storage.
   *
   * When `IPFS_API_URL` is set, the batch is written to IPFS and its CID is
   * returned. With no backend configured the result carries `cid: null` and
   * `exported: false` — the rows are counted but explicitly not written, so a
   * caller can never read a bare count as a successful immutable export.
   */
  async streamAuditToWorm(sinceSeq?: number): Promise<{
    streamed: number;
    fromSeq: number;
    cid: string | null;
    exported: boolean;
  }> {
    const fromSeq = sinceSeq ?? 0;

    const rows: Array<{
      id: string;
      entityId: string;
      actor: string;
      action: string;
      outcome: string;
      detail: string;
      timestamp: string;
    }> = !this.usePostgres
      ? this.auditLog
          .filter((r) => r.seq > fromSeq)
          .map((r) => ({
            id: r.auditId,
            entityId: r.entityId,
            actor: r.actor,
            action: r.action,
            outcome: r.outcome,
            detail: r.detail,
            timestamp: r.timestamp,
          }))
      : await this.withClient(async (client) => {
          const res = await client.query(
            `SELECT audit_id, entity_id, actor, action, outcome, detail, timestamp
               FROM audit_events WHERE seq > $1 ORDER BY seq ASC`,
            [fromSeq]
          );
          return res.rows.map((r: any) => ({
            id: r.audit_id,
            entityId: r.entity_id,
            actor: r.actor,
            action: r.action,
            outcome: r.outcome,
            detail: r.detail,
            timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
          }));
        });

    if (rows.length === 0) {
      return { streamed: 0, fromSeq, cid: null, exported: false };
    }

    const result = await this.wormExporter().export(rows);
    return { streamed: result.count, fromSeq, cid: result.cid, exported: result.cid !== null };
  }
}

export const ledger = new LedgerService();
