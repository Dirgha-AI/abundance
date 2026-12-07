import { randomBytes } from 'crypto';
import { LedgerService } from '../db/ledger.js';
import {
  AccountAbstractionError,
  type SessionKey,
  type SessionKeyInput,
  type SessionKeyRole,
  type SessionKeyValidationErrorCode,
  type SessionKeyValidationResult,
} from './types.js';

/** A spend amount is bookable only as a positive safe integer of micro-units. */
function isValidAmount(amountMicro: number): boolean {
  return Number.isSafeInteger(amountMicro) && amountMicro > 0;
}

function assertValidAmount(amountMicro: number): void {
  if (!isValidAmount(amountMicro)) {
    throw new AccountAbstractionError(
      'INVALID_AMOUNT',
      `Amount must be a positive integer of micro-units, got ${amountMicro}`
    );
  }
}

/** UTC day bucket (YYYY-MM-DD) for a date; lexicographic order = day order. */
function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * The day bucket a key's `dailySpentMicro` belongs to. Legacy keys/rows
 * predating the bucket fall back to their creation day, so the first
 * reset after upgrade behaves as before — and stamps the bucket, after
 * which same-day repeats are no-ops.
 */
function bucketDayOf(key: SessionKey): string {
  return key.lastResetDay ?? utcDay(new Date(key.createdAt));
}

/**
 * Session key store with enforcement.
 *
 * Session keys are scoped signing keys held by robots / AI agents. Each key is
 * bound to a smart account and is checked, in this store and the pre-RPC gate,
 * for:
 *   - max per-tx amount
 *   - UTC-day spend cap (reset at day boundary)
 *   - expiry timestamp
 *   - approved target contracts
 *
 * TRUST ASSUMPTION: those checks are enforced off-chain only (here plus the
 * pre-RPC gate in `smart-account.ts`). No on-chain validator or Safe guard
 * enforces them yet — on-chain enforcement is a future step — so a host
 * holding the raw session key can bypass the caps by skipping this server.
 * See SESSION_KEY_TRUST_ASSUMPTION in `src/custody/two-of-three.ts`.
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
    // The module singleton below is constructed before any engine ledger
    // exists; tolerate that (in-memory mode) instead of dereferencing null
    // on the first `usePostgres` check.
    this.dbLedger = dbLedger ?? ({} as unknown as LedgerService);
  }

  /**
   * Roll a key's day bucket forward if it belongs to an earlier UTC day:
   * yesterday's spend no longer counts against today's cap. Same-day (or
   * future-bucketed) keys are untouched — this is what makes a repeat
   * same-day reset harmless. Returns true when a roll happened.
   * In memory this mutates the stored key; for a PostgreSQL row copy the
   * caller persists the roll via recordSpend's CASE or resetDailySpending.
   */
  private rollDailyBucketIfStale(key: SessionKey, now = new Date()): boolean {
    const today = utcDay(now);
    const bucket = bucketDayOf(key);
    if (bucket >= today) {
      // Stamp legacy keys so later resets use the explicit bucket.
      if (!key.lastResetDay) key.lastResetDay = bucket;
      return false;
    }
    key.dailySpentMicro = 0;
    key.lastResetDay = today;
    key.updatedAt = now.toISOString();
    return true;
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
            last_reset_day TEXT,
            expires_at BIGINT NOT NULL,
            approved_targets TEXT NOT NULL DEFAULT '[]',
            active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          ALTER TABLE session_keys ADD COLUMN IF NOT EXISTS last_reset_day TEXT;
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
      lastResetDay: utcDay(new Date(now)),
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
           max_per_tx_micro, daily_limit_micro, daily_spent_micro, last_reset_day, expires_at,
           approved_targets, active, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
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
          utcDay(new Date(now)),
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
   * Checks: exists, active (not revoked), not expired, valid amount,
   * per-tx cap, UTC-day cap, approved target.
   *
   * Fail-closed with a machine-readable `code` (see
   * `SessionKeyValidationErrorCode`): a revoked key reports
   * SESSION_KEY_REVOKED and an expired one SESSION_KEY_EXPIRED rather than
   * collapsing into "not found", so callers can tell a dead key from a
   * missing one. The key is still returned in `checks` context only; the
   * `sessionKey` field is set exclusively when every check passes.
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

    // Find the session key for this signer + entity. Prefer an active key;
    // otherwise surface the most recent dead key so revocation/expiry can be
    // reported precisely instead of as a bare "not found".
    let key: SessionKey | null = null;

    if (!this.dbLedger['usePostgres']) {
      const candidates = (this.keys.get(entityId) ?? []).filter(
        (k) => k.sessionSigner.toLowerCase() === sessionSigner.toLowerCase()
      );
      key =
        candidates.find((k) => k.active) ??
        candidates[candidates.length - 1] ??
        null;
    } else {
      try {
        key = await this.dbLedger['withClient'](async (client) => {
          const res = await client.query(
            `SELECT * FROM session_keys
             WHERE entity_id = $1
               AND session_signer = $2
             ORDER BY active DESC, created_at DESC LIMIT 1`,
            [entityId, sessionSigner]
          );
          if (res.rows.length === 0) return null;
          return this.rowToSessionKey(res.rows[0]);
        });
      } catch {
        // Fail closed: an unreachable store validates nothing.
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
        code: 'SESSION_KEY_NOT_FOUND',
        checks,
      };
    }

    // A spend bucket from an earlier UTC day no longer counts today.
    this.rollDailyBucketIfStale(key);

    // 1. Revocation check
    checks.push({
      rule: 'Session Key Active',
      passed: key.active,
      detail: key.active
        ? 'Session key is active'
        : 'Session key has been revoked',
    });

    // 2. Expiry check
    const notExpired = Date.now() < key.expiresAt;
    checks.push({
      rule: 'Session Key Not Expired',
      passed: notExpired,
      detail: notExpired
        ? `Expires at ${new Date(key.expiresAt).toISOString()}`
        : `Expired at ${new Date(key.expiresAt).toISOString()}`,
    });

    // 3. Amount shape + per-tx cap. Validation is a policy check, not a
    // booking: zero is a well-formed amount that fits any cap (a
    // zero-value UserOperation still needs existence/target/expiry
    // checks). Booking via recordSpend still requires a positive amount.
    const validAmount = Number.isSafeInteger(amountMicro) && amountMicro >= 0;
    const withinPerTx = validAmount && amountMicro <= key.maxPerTxMicro;
    checks.push({
      rule: 'Per-Transaction Cap',
      passed: withinPerTx,
      detail: validAmount
        ? `${amountMicro} <= ${key.maxPerTxMicro} micro-tUSD8`
        : `${amountMicro} is not a non-negative integer micro-unit amount`,
    });

    // 4. UTC-day cap
    const withinDaily =
      validAmount && key.dailySpentMicro + amountMicro <= key.dailyLimitMicro;
    checks.push({
      rule: 'Daily Spend Cap',
      passed: withinDaily,
      detail: `${key.dailySpentMicro} + ${amountMicro} <= ${key.dailyLimitMicro} micro-tUSD8`,
    });

    // 5. Approved target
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

    // Deterministic precedence (documented on the code union): the most
    // fundamental dead-key reason wins over a cap or target refusal.
    let code: SessionKeyValidationErrorCode | undefined;
    if (!key.active) code = 'SESSION_KEY_REVOKED';
    else if (!notExpired) code = 'SESSION_KEY_EXPIRED';
    else if (!validAmount) code = 'INVALID_AMOUNT';
    else if (!withinPerTx || !withinDaily) code = 'CAP_EXCEEDED';
    else if (!targetApproved) code = 'TARGET_NOT_APPROVED';

    return {
      allowed: allPassed,
      sessionKey: allPassed ? key : undefined,
      reason: allPassed
        ? undefined
        : `Session key policy rejected: ${checks.find((c) => !c.passed)?.rule}`,
      code: allPassed ? undefined : code,
      checks,
    };
  }

  /**
   * Record spend against a session key's daily limit — atomically.
   *
   * This is the enforcement point, not bookkeeping after the fact: the
   * update only lands if the key exists, is active, is unexpired, and the
   * amount fits the remaining UTC-day cap. Otherwise it throws a typed
   * `AccountAbstractionError` and no spend is recorded. (In memory there is
   * no await between check and mutation, so concurrent callers cannot both
   * pass the cap check; in PostgreSQL the WHERE clause does the same work
   * in a single UPDATE.)
   */
  async recordSpend(
    sessionKeyId: string,
    amountMicro: number
  ): Promise<SessionKey | null> {
    assertValidAmount(amountMicro);

    if (!this.dbLedger['usePostgres']) {
      const key = this.keyById.get(sessionKeyId);
      if (!key) {
        throw new AccountAbstractionError(
          'SESSION_KEY_NOT_FOUND',
          `No session key found with id ${sessionKeyId}`
        );
      }
      if (!key.active) {
        throw new AccountAbstractionError(
          'SESSION_KEY_REVOKED',
          `Session key ${sessionKeyId} has been revoked`
        );
      }
      if (Date.now() >= key.expiresAt) {
        throw new AccountAbstractionError(
          'SESSION_KEY_EXPIRED',
          `Session key ${sessionKeyId} expired at ${new Date(key.expiresAt).toISOString()}`
        );
      }
      // Yesterday's bucket does not count against today's cap.
      this.rollDailyBucketIfStale(key);
      if (key.dailySpentMicro + amountMicro > key.dailyLimitMicro) {
        throw new AccountAbstractionError(
          'CAP_EXCEEDED',
          `Recording ${amountMicro} would put session key ${sessionKeyId} over its daily cap (${key.dailySpentMicro} + ${amountMicro} > ${key.dailyLimitMicro} micro-tUSD8)`
        );
      }
      key.dailySpentMicro += amountMicro;
      key.updatedAt = new Date().toISOString();
      return key;
    }

    try {
      const updated = await this.dbLedger['withClient'](async (client) => {
        // Day-bucket roll in the same atomic UPDATE: a stale bucket
        // (earlier UTC day, or a legacy row falling back to its creation
        // day) starts from zero instead of carrying yesterday's spend.
        const res = await client.query(
          `UPDATE session_keys
           SET daily_spent_micro = CASE
                 WHEN COALESCE(last_reset_day, (created_at AT TIME ZONE 'UTC')::date::text) < $4
                 THEN $2 ELSE daily_spent_micro + $2 END,
               last_reset_day = $4,
               updated_at = NOW()
           WHERE id = $1
             AND active = TRUE
             AND expires_at > $3
             AND (CASE
                 WHEN COALESCE(last_reset_day, (created_at AT TIME ZONE 'UTC')::date::text) < $4
                 THEN $2 ELSE daily_spent_micro + $2 END) <= daily_limit_micro
           RETURNING *`,
          [sessionKeyId, amountMicro, Date.now(), utcDay(new Date())]
        );
        return res.rows.length > 0 ? this.rowToSessionKey(res.rows[0]) : null;
      });
      if (updated) return updated;
      // Zero rows: distinguish the refusal instead of swallowing it.
      const key = await this.getSessionKey(sessionKeyId);
      if (!key) {
        throw new AccountAbstractionError(
          'SESSION_KEY_NOT_FOUND',
          `No session key found with id ${sessionKeyId}`
        );
      }
      if (!key.active) {
        throw new AccountAbstractionError(
          'SESSION_KEY_REVOKED',
          `Session key ${sessionKeyId} has been revoked`
        );
      }
      if (Date.now() >= key.expiresAt) {
        throw new AccountAbstractionError(
          'SESSION_KEY_EXPIRED',
          `Session key ${sessionKeyId} expired at ${new Date(key.expiresAt).toISOString()}`
        );
      }
      throw new AccountAbstractionError(
        'CAP_EXCEEDED',
        `Recording ${amountMicro} would put session key ${sessionKeyId} over its daily cap (${key.dailySpentMicro} + ${amountMicro} > ${key.dailyLimitMicro} micro-tUSD8)`
      );
    } catch (err) {
      if (err instanceof AccountAbstractionError) throw err;
      throw new AccountAbstractionError(
        'SESSION_KEY_STORE_ERROR',
        `Failed to record spend for session key ${sessionKeyId}`,
        err
      );
    }
  }

  /**
   * Release a reservation made by `recordSpend` when the on-chain
   * submission it prepaid for did not happen (e.g. the bundler refused the
   * UserOperation). Bookkeeping only: it restores the daily-cap headroom
   * and refuses to release more than was recorded. Works on a since-revoked
   * or expired key — unwinding a reservation must always be possible.
   */
  async releaseSpend(
    sessionKeyId: string,
    amountMicro: number
  ): Promise<SessionKey | null> {
    assertValidAmount(amountMicro);

    if (!this.dbLedger['usePostgres']) {
      const key = this.keyById.get(sessionKeyId);
      if (!key) {
        throw new AccountAbstractionError(
          'SESSION_KEY_NOT_FOUND',
          `No session key found with id ${sessionKeyId}`
        );
      }
      // A stale bucket holds no releasable spend for today.
      this.rollDailyBucketIfStale(key);
      if (amountMicro > key.dailySpentMicro) {
        throw new AccountAbstractionError(
          'INVALID_AMOUNT',
          `Cannot release ${amountMicro} from session key ${sessionKeyId} with only ${key.dailySpentMicro} recorded today`
        );
      }
      key.dailySpentMicro -= amountMicro;
      key.updatedAt = new Date().toISOString();
      return key;
    }

    try {
      const updated = await this.dbLedger['withClient'](async (client) => {
        const res = await client.query(
          `UPDATE session_keys
           SET daily_spent_micro = daily_spent_micro - $2, updated_at = NOW()
           WHERE id = $1 AND daily_spent_micro >= $2
           RETURNING *`,
          [sessionKeyId, amountMicro]
        );
        return res.rows.length > 0 ? this.rowToSessionKey(res.rows[0]) : null;
      });
      if (updated) return updated;
      const key = await this.getSessionKey(sessionKeyId);
      if (!key) {
        throw new AccountAbstractionError(
          'SESSION_KEY_NOT_FOUND',
          `No session key found with id ${sessionKeyId}`
        );
      }
      throw new AccountAbstractionError(
        'INVALID_AMOUNT',
        `Cannot release ${amountMicro} from session key ${sessionKeyId} with only ${key.dailySpentMicro} recorded today`
      );
    } catch (err) {
      if (err instanceof AccountAbstractionError) throw err;
      throw new AccountAbstractionError(
        'SESSION_KEY_STORE_ERROR',
        `Failed to release spend for session key ${sessionKeyId}`,
        err
      );
    }
  }

  /**
   * Reset daily spent at the UTC day boundary (call via cron /
   * reconciliation worker). Idempotent within a day: only keys whose
   * stored day bucket is EARLIER than today are cleared (and re-bucketed
   * to today), so a restart + cron firing twice, or a manual
   * reconciliation, can never wipe spend recorded earlier today.
   */
  async resetDailySpending(): Promise<number> {
    let count = 0;
    if (!this.dbLedger['usePostgres']) {
      const now = new Date();
      for (const keys of this.keys.values()) {
        for (const key of keys) {
          if (this.rollDailyBucketIfStale(key, now)) {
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
           SET daily_spent_micro = 0,
               last_reset_day = (NOW() AT TIME ZONE 'UTC')::date::text,
               updated_at = NOW()
           WHERE COALESCE(last_reset_day, (created_at AT TIME ZONE 'UTC')::date::text)
                 < (NOW() AT TIME ZONE 'UTC')::date::text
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
      ...(row.last_reset_day ? { lastResetDay: String(row.last_reset_day) } : {}),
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
