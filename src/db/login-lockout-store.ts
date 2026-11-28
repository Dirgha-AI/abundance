import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.2b — an account lockout every daemon agrees on.
 *
 * The per-account failed-password count used to be a `Map` inside the auth
 * service, so five wrong passwords only locked the process that saw them: an
 * attacker could keep guessing against a second replica, and a restart cleared
 * the count. One row per email in `login_lockouts` now holds the count and the
 * lock, incremented in a single UPSERT so two replicas guessing at once cannot
 * both read the old count. Without `DATABASE_URL` the same algorithm runs over
 * an in-process map — right for one daemon, `durable` says which one is in play.
 */

const DDL = `
CREATE TABLE IF NOT EXISTS login_lockouts (
  email        TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE login_lockouts IS
  'Per-account failed-password count and lockout, shared by every daemon. Incremented in one UPSERT so a lockout cannot be dodged by hitting another replica.';
`;

export interface LockoutStatus {
  locked: boolean;
  lockedUntil?: number;
}

export interface FailureResult extends LockoutStatus {
  remainingAttempts: number;
}

interface Row {
  failures: number;
  locked_until: Date | null;
}

export class LoginLockoutStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, { failures: number; lockedUntil: number }>();
  private ready?: Promise<void>;
  private readonly maxAttempts: number;
  private readonly lockoutMs: number;

  constructor(options: { maxAttempts: number; lockoutMs: number; url?: string }) {
    const url = options.url ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    this.pool = url ? getPool(url) : null;
    this.maxAttempts = options.maxAttempts;
    this.lockoutMs = options.lockoutMs;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  /** Count one wrong password. Locks the account on the attempt that reaches the limit. */
  async recordFailure(email: string): Promise<FailureResult> {
    if (!this.pool) {
      const now = Date.now();
      let entry = this.local.get(email);
      if (!entry || (entry.lockedUntil > 0 && now >= entry.lockedUntil)) {
        entry = { failures: 0, lockedUntil: 0 };
      }
      entry.failures += 1;
      if (entry.lockedUntil > now) {
        this.local.set(email, entry);
        return { locked: true, remainingAttempts: 0, lockedUntil: entry.lockedUntil };
      }
      if (entry.failures >= this.maxAttempts) {
        entry.lockedUntil = now + this.lockoutMs;
        this.local.set(email, entry);
        return { locked: true, remainingAttempts: 0, lockedUntil: entry.lockedUntil };
      }
      this.local.set(email, entry);
      return { locked: false, remainingAttempts: Math.max(0, this.maxAttempts - entry.failures) };
    }

    await this.ensure();
    const bumped = await this.pool.query<Row>(
      `INSERT INTO login_lockouts (email, failures, locked_until, updated_at)
       VALUES ($1, 1, NULL, NOW())
       ON CONFLICT (email) DO UPDATE SET
         failures = CASE
           WHEN login_lockouts.locked_until IS NOT NULL
                AND login_lockouts.locked_until <= NOW() THEN 1
           ELSE login_lockouts.failures + 1
         END,
         locked_until = CASE
           WHEN login_lockouts.locked_until IS NOT NULL
                AND login_lockouts.locked_until <= NOW() THEN NULL
           ELSE login_lockouts.locked_until
         END,
         updated_at = NOW()
       RETURNING failures, locked_until`,
      [email]
    );
    const row = bumped.rows[0];
    const now = Date.now();
    const lockedUntil = row.locked_until ? row.locked_until.getTime() : 0;
    if (lockedUntil > now) {
      return { locked: true, remainingAttempts: 0, lockedUntil };
    }
    if (row.failures >= this.maxAttempts) {
      const until = new Date(now + this.lockoutMs);
      await this.pool.query(
        'UPDATE login_lockouts SET locked_until = $2, updated_at = NOW() WHERE email = $1',
        [email, until]
      );
      return { locked: true, remainingAttempts: 0, lockedUntil: until.getTime() };
    }
    return { locked: false, remainingAttempts: Math.max(0, this.maxAttempts - row.failures) };
  }

  /** Whether the account is locked right now. Clears an expired lock. */
  async status(email: string): Promise<LockoutStatus> {
    if (!this.pool) {
      const entry = this.local.get(email);
      if (!entry) return { locked: false };
      const now = Date.now();
      if (entry.lockedUntil > 0 && now >= entry.lockedUntil) {
        this.local.delete(email);
        return { locked: false };
      }
      return entry.lockedUntil > now ? { locked: true, lockedUntil: entry.lockedUntil } : { locked: false };
    }
    await this.ensure();
    const result = await this.pool.query<Row>(
      'SELECT failures, locked_until FROM login_lockouts WHERE email = $1',
      [email]
    );
    const row = result.rows[0];
    if (!row) return { locked: false };
    const now = Date.now();
    const lockedUntil = row.locked_until ? row.locked_until.getTime() : 0;
    if (lockedUntil > 0 && lockedUntil <= now) {
      await this.pool.query('DELETE FROM login_lockouts WHERE email = $1', [email]);
      return { locked: false };
    }
    return lockedUntil > now ? { locked: true, lockedUntil } : { locked: false };
  }

  /** Forget the count, on a successful login or an explicit unlock. */
  async clear(email: string): Promise<void> {
    if (!this.pool) {
      this.local.delete(email);
      return;
    }
    await this.ensure();
    await this.pool.query('DELETE FROM login_lockouts WHERE email = $1', [email]);
  }
}
