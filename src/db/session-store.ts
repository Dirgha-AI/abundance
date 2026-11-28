import { Pool } from 'pg';

/**
 * A4.1 — session state that survives one daemon.
 *
 * Access tokens stay self-contained (HMAC + claims, verified without I/O), but
 * revocation has to outlive the process that performed it: a session a logout
 * killed on daemon A must be dead on daemon B. This store keeps the authoritative
 * rows in PostgreSQL when DATABASE_URL is set and mirrors them into memory for
 * the synchronous token check. Refresh pulls other daemons' revocations in; the
 * mirror never grants access the database does not, and a revoked jti expires
 * from the mirror with its token.
 */

export interface IssuedSession {
  userId: string;
  jti: string;
  issuedAt: number;
  expiresAt: number;
}

const DDL = `
CREATE TABLE IF NOT EXISTS auth_sessions (
  jti         TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  issued_at   TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions (user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions (expires_at);

COMMENT ON TABLE auth_sessions IS
  'Durable operator sessions. A logout stamps revoked_at, and every daemon sharing the database drops the token on its next refresh, so revocation survives a restart.';

CREATE TABLE IF NOT EXISTS auth_revoked_jtis (
  jti         TEXT PRIMARY KEY,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

/** How often the mirror pulls revocations other daemons wrote. */
const REFRESH_INTERVAL_MS = 5_000;

export class AuthSessionStore {
  private readonly pool: Pool | null;
  private readonly revoked = new Map<string, number>();
  private readonly pendingWrites = new Set<Promise<unknown>>();
  private timer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;

  constructor(databaseUrl?: string) {
    const url = databaseUrl ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    this.pool = url ? new Pool({ connectionString: url }) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  /** Track a write so `flush()` and shutdown can await it. */
  private track<T>(write: Promise<T>): Promise<T> {
    this.pendingWrites.add(write);
    void write.catch(() => undefined).finally(() => this.pendingWrites.delete(write));
    return write;
  }

  /** Await every durable write this daemon has issued but not yet settled. */
  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites]);
    }
  }

  async init(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(DDL);
    await this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.refresh().catch(() => undefined);
      }, REFRESH_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  /** Record that a token was issued, so a later logout has a row to stamp. */
  recordSession(session: IssuedSession): void {
    if (!this.pool) return;
    this.track(
      this.pool
        .query(
          `INSERT INTO auth_sessions (jti, user_id, issued_at, expires_at)
           VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0))
           ON CONFLICT (jti) DO NOTHING`,
          [session.jti, session.userId, session.issuedAt, session.expiresAt]
        )
        .catch(() => undefined)
    );
  }

  /**
   * Revoke one token on this daemon now, and durably for every other.
   *
   * The local mirror is set synchronously so the check is immediate; the returned
   * promise is the durable write, which a caller must await (or flush) before it
   * can say the revocation survives a restart.
   */
  revoke(jti: string, expiresAt: number): Promise<void> {
    this.revoked.set(jti, expiresAt);
    if (!this.pool) return Promise.resolve();
    const pool = this.pool;
    return this.track((async () => {
      await pool.query(
        `INSERT INTO auth_revoked_jtis (jti, expires_at)
         VALUES ($1, to_timestamp($2 / 1000.0))
         ON CONFLICT (jti) DO NOTHING`,
        [jti, expiresAt]
      );
      await pool.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE jti = $1', [jti]);
    })());
  }

  /** Synchronous check used by token validation; the mirror is pruned as it ages. */
  isRevoked(jti: string): boolean {
    const expiresAt = this.revoked.get(jti);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.revoked.delete(jti);
      return false;
    }
    return true;
  }

  /** Pull revocations other daemons committed. Safe to call concurrently. */
  async refresh(): Promise<void> {
    if (!this.pool) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const result = await this.pool!.query<{ jti: string; expires_at: Date }>(
        'SELECT jti, expires_at FROM auth_revoked_jtis WHERE expires_at > NOW()'
      );
      const now = Date.now();
      for (const row of result.rows) {
        this.revoked.set(row.jti, row.expires_at.getTime());
      }
      for (const [jti, expiresAt] of this.revoked) {
        if (expiresAt <= now) this.revoked.delete(jti);
      }
    })().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** Number of unexpired revocations this daemon currently knows about. */
  get revokedCount(): number {
    const now = Date.now();
    let count = 0;
    for (const expiresAt of this.revoked.values()) if (expiresAt > now) count += 1;
    return count;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.pool?.end();
  }
}
