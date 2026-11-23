import { createHash, randomBytes } from 'crypto';
import { LedgerService } from '../db/ledger.js';
import type {
  SessionKey,
  SessionKeyInput,
  SessionKeyRole,
  SessionKeyValidationResult,
} from './types.js';

/**
 * Session key store with enforcement.
 *
 * Session keys are scoped signing keys held by robots / AI agents. Each key is
 * bound to a smart account and enforces:
 *   - max per-tx amount
 *   - daily rolling spend limit (reset at day boundary)
 *   - expiry timestamp
 *   - approved target contracts
 *
 * When DATABASE_URL/NEON_DATABASE_URL is set, session keys are persisted in
 * PostgreSQL (tenant-isolated by entity_id). Otherwise an in-memory store is
 * used for local development and tests.
 */
export class SessionKeyStore {
  private readonly dbLedger: LedgerService;

  // In-memory fallback (entityId -> session keys)
  private keys = new Map<string, SessionKey[]>();
  private keyById = new Map<string, SessionKey>();

  constructor(dbLedger: LedgerService) {
    this.dbLedger = dbLedger;
  }

  /** Initialize schema for session keys (PostgreSQL). */
  async init(): Promise<void> {
    if (!this.dbLedger['usePostgres']) return;
    try {
      await this.dbLedger['withClient'](async (client) => {
        await client.query(`
          CREATE TABLE IF NOT EXISTS session_keys (
            id TEXT PRIMARY KEY,
            entity_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            session_signer TEXT NOT NULL,
            smart_account_address TEXT NOT NULL,
            role TEXT NOT NULL,
            max_per_tx_micro BIGINT NOT NULL DEFAULT 0,
            daily_limit_micro BIGINT NOT NULL DEFAULT 0,
            daily_spent_micro BIGINT NOT NULL DEFAULT 0,
            expires_at BIGINT NOT NULL,
            approved_targets TEXT NOT NULL DEFAULT '[]',
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS session_keys_entity_idx ON session_keys(entity_id);
          CREATE INDEX IF NOT EXISTS session_keys_signer_idx ON session_keys(session_signer);
          CREATE INDEX IF NOT EXISTS session_keys_active_idx ON session_keys(active);
        `);
      });
    } catch {
      // Table may already exist; non-fatal.
    }
  }

  /** Create a new session key for an agent. */
  async createSessionKey(input: SessionKeyInput): Promise<SessionKey> {
    const id = `sk-${randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const key: SessionKey = {
      id,
      entityId: input.entityId,
      agentId: input.agentId,
      sessionSigner: input.sessionSigner,
      smartAccountAddress: input.smartAccountAddress,
      role: input.role,
      maxPerTxMicro: input.maxPerTxMicro,
      dailyLimitMicro: input.dailyLimitMicro,
      dailySpentMicro: 0,
      expiresAt: input.expiresAt,
      approvedTargets: input.approvedTargets ?? [],
      active: true,
      createdAt: now,
      updatedAt: now,
    };

    if (!this.dbLedger['usePostgres']) {
      const existing = this.keys.get(input.entityId) ?? [];
      existing.push(key);
      this.keys.set(input.entityId, existing);
      this.keyById.set(id, key);
      return key;
    }

    await this.dbLedger['withClient'](async (client) => {
      await client.query(
        `INSERT INTO session_keys
          (id, entity_id, agent_id, session_signer, smart_account_address, role,
           max_per_tx_micro, daily_limit_micro, daily_spent_micro, expires_at,
           approved_targets, active, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          id,
          input.entityId,
          input.agentId,
          input.sessionSigner,
          input.smartAccountAddress,
          input.role,
          input.maxPerTxMicro,
          input.dailyLimitMicro,
          0,
          input.expiresAt,
          JSON.stringify(input.approvedTargets ?? []),
          true,
          now,
          now,
        ]
      );
    });

    return key;
  }

  /** Get a session key by ID. */
  async getSessionKey(id: string): Promise<SessionKey | null> {
    if (!this.dbLedger['usePostgres']) {
      return this.keyById.get(id) ?? null;
    }
    try {
      return this.dbLedger['withClient'](async (client) => {
        const res = await client.query(
          `SELECT * FROM session_keys WHERE id = $1`,
          [id]
        );
        if (res.rows.length === 0) return null;
        return this.rowToSessionKey(res.rows[0]);
      });
    } catch {
      return null;
    }
  }

  /** List active session keys for an entity. */
  async listSessionKeys(entityId: string): Promise<SessionKey[]> {
    if (!this.dbLedger['usePostgres']) {
      return (
        this.keys.get(entityId)?.filter((k) => k.active) ?? []
      );
    }
    try {
      return this.dbLedger['withClient'](async (client) => {
        const res = await client.query(
          `SELECT * FROM session_keys WHERE entity_id = $1 AND active = TRUE`,
          [entityId]
        );
        return res.rows.map((r) => this.rowToSessionKey(r));
      });
    } catch {
      return [];
    }
  }

  /** Revoke a session key. */
  async revokeSessionKey(id: string): Promise<boolean> {
    if (!this.dbLedger['usePostgres']) {
      const key = this.keyById.get(id);
      if (!key) return false;
      key.active = false;
      key.updatedAt = new Date().toISOString();
      return true;
    }
    try {
      await this.dbLedger['withClient'](async (client) => {
        await client.query(
          `UPDATE session_keys SET active = FALSE, updated_at = NOW() WHERE id = $1`,
          [id]
        );
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Validate a session key against its policy before allowing an operation.
   * Checks: active, not expired, per-tx cap, daily cap, approved target.
   */
  async validateSessionKey(
    sessionSigner: `0x${string}`,
    targetContract: `0x${string}`,
    amountMicro: number,
    entityId: string
  ): Promise<SessionKeyValidationResult> {
    const checks: Array<{
      rule: string;
      passed: boolean;
      detail: string;
    }> = [];

    // Find the session key for this signer + entity
    let key: SessionKey | null = null;

    if (!this.dbLedger['usePostgres']) {
      const entityKeys = this.keys.get(entityId) ?? [];
      key =
        entityKeys.find(
          (k) =>
            k.active &&
            k.sessionSigner.toLowerCase() === sessionSigner.toLowerCase()
        ) ?? null;
    } else {
      try {
        key = await this.dbLedger['withClient'](async (client) => {
          const res = await client.query(
            `SELECT * FROM session_keys
             WHERE entity_id = $1
               AND active = TRUE
               AND session_signer = $2
             ORDER BY created_at DESC LIMIT 1`,
            [entityId, sessionSigner]
          );
          if (res.rows.length === 0) return null;
          return this.rowToSessionKey(res.rows[0]);
        });
      } catch {
        key = null;
      }
    }

    if (!key) {
      checks.push({
        rule: 'Session Key Exists',
        passed: false,
        detail: `No active session key found for signer ${sessionSigner} on entity ${entityId}`,
      });
      return {
        allowed: false,
        reason: 'No active session key found',
        checks,
      };
    }

    // 1. Expiry check
    const notExpired = Date.now() < key.expiresAt;
    checks.push({
      rule: 'Session Key Not Expired',
      passed: notExpired,
      detail: notExpired
        ? `Expires at ${new Date(key.expiresAt).toISOString()}`
        : `Expired at ${new Date(key.expiresAt).toISOString()}`,
    });

    // 2. Per-tx cap
    const withinPerTx = amountMicro > 0 && amountMicro <= key.maxPerTxMicro;
    checks.push({
      rule: 'Per-Transaction Cap',
      passed: withinPerTx,
      detail: `${amountMicro} <= ${key.maxPerTxMicro} micro-tUSD8`,
    });

    // 3. Daily rolling cap
    const withinDaily = key.dailySpentMicro + amountMicro <= key.dailyLimitMicro;
    checks.push({
      rule: 'Daily Spend Cap',
      passed: withinDaily,
      detail: `${key.dailySpentMicro} + ${amountMicro} <= ${key.dailyLimitMicro} micro-tUSD8`,
    });

    // 4. Approved target
    const targetApproved = key.approvedTargets.some(
      (t) => t.toLowerCase() === targetContract.toLowerCase()
    );
    checks.push({
      rule: 'Approved Target Contract',
      passed: targetApproved,
      detail: targetApproved
        ? `${targetContract} is allowed`
        : `${targetContract} not in approved targets`,
    });

    const allPassed = checks.every((c) => c.passed);

    return {
      allowed: allPassed,
      sessionKey: allPassed ? key : undefined,
      reason: allPassed ? undefined : `Session key policy rejected: ${checks.find((c) => !c.passed)?.rule}`,
      checks,
    };
  }

  /** Record spend against a session key's daily limit. */
  async recordSpend(
    sessionKeyId: string,
    amountMicro: number
  ): Promise<void> {
    if (!this.dbLedger['usePostgres']) {
      const key = this.keyById.get(sessionKeyId);
      if (key) {
        key.dailySpentMicro += amountMicro;
        key.updatedAt = new Date().toISOString();
      }
      return;
    }
    try {
      await this.dbLedger['withClient'](async (client) => {
        await client.query(
          `UPDATE session_keys
           SET daily_spent_micro = daily_spent_micro + $2, updated_at = NOW()
           WHERE id = $1`,
          [sessionKeyId, amountMicro]
        );
      });
    } catch {
      // Non-fatal: spend recording failure should not block the operation.
    }
  }

  /** Reset daily spent at day boundary (call via cron / reconciliation worker). */
  async resetDailySpending(): Promise<number> {
    let count = 0;
    if (!this.dbLedger['usePostgres']) {
      const now = new Date();
      const dayStart = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate()
      ).getTime();
      for (const keys of this.keys.values()) {
        for (const key of keys) {
          // Simple heuristic: if created before today, reset
          if (new Date(key.createdAt).getTime() < dayStart) {
            key.dailySpentMicro = 0;
            count += 1;
          }
        }
      }
      return count;
    }
    try {
      count = await this.dbLedger['withClient'](async (client) => {
        const res = await client.query(
          `UPDATE session_keys
           SET daily_spent_micro = 0, updated_at = NOW()
           WHERE DATE(created_at) < CURRENT_DATE
           RETURNING id`
        );
        return res.rowCount ?? 0;
      });
    } catch {
      // Non-fatal.
    }
    return count;
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private rowToSessionKey(row: any): SessionKey {
    return {
      id: row.id,
      entityId: row.entity_id,
      agentId: row.agent_id,
      sessionSigner: row.session_signer as `0x${string}`,
      smartAccountAddress: row.smart_account_address as `0x${string}`,
      role: row.role as SessionKeyRole,
      maxPerTxMicro: Number(row.max_per_tx_micro),
      dailyLimitMicro: Number(row.daily_limit_micro),
      dailySpentMicro: Number(row.daily_spent_micro),
      expiresAt: row.expires_at,
      approvedTargets: JSON.parse(row.approved_targets ?? '[]'),
      active: row.active,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

export const sessionKeyStore = new SessionKeyStore(
  // Will be replaced with the engine's dbLedger instance after construction.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (null as any) as unknown as import('../db/ledger.js').LedgerService
);
