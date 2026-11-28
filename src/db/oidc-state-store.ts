import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.1c — OIDC authorization state (state, nonce, PKCE verifier) shared by every
 * daemon.
 *
 * The state was a per-process map: the daemon that started the flow was the only
 * one that could finish it, so a load-balanced SSO login failed at random and a
 * restart mid-redirect stranded the user. One row per state now holds the
 * ceremony, and redemption is a `DELETE … RETURNING`, so two callbacks racing one
 * state cannot both exchange a code.
 */

export interface StoredOIDCState {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectTo: string;
  provider: string;
  createdAt: number;
  expiresAt: number;
}

const DDL = `
CREATE TABLE IF NOT EXISTS oidc_states (
  state         TEXT PRIMARY KEY,
  nonce         TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_to   TEXT NOT NULL,
  provider      TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS oidc_states_expiry_idx ON oidc_states (expires_at);

COMMENT ON TABLE oidc_states IS
  'Single-use OIDC authorization state shared by every daemon. Redemption is DELETE … RETURNING, so two replicas racing one callback cannot both exchange the code.';
`;

interface Row {
  state: string;
  nonce: string;
  code_verifier: string;
  redirect_to: string;
  provider: string;
  created_at: string;
  expires_at: string;
}

function fromRow(row: Row): StoredOIDCState {
  return {
    state: row.state,
    nonce: row.nonce,
    codeVerifier: row.code_verifier,
    redirectTo: row.redirect_to,
    provider: row.provider,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
  };
}

export class OIDCStateStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, StoredOIDCState>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = url ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    this.pool = resolved ? getPool(resolved) : null;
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

  /** Record a ceremony started by any daemon, dropping row for expired states. */
  async issue(record: StoredOIDCState): Promise<void> {
    if (!this.pool) {
      this.local.set(record.state, record);
      for (const [key, value] of this.local) {
        if (value.expiresAt < Date.now()) this.local.delete(key);
      }
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO oidc_states (state, nonce, code_verifier, redirect_to, provider, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (state) DO NOTHING`,
      [
        record.state,
        record.nonce,
        record.codeVerifier,
        record.redirectTo,
        record.provider,
        record.createdAt,
        record.expiresAt,
      ]
    );
    await this.pool.query('DELETE FROM oidc_states WHERE expires_at <= $1', [Date.now()]);
  }

  /**
   * Take the ceremony for this state, removing it in the same statement so it can
   * be redeemed exactly once across every daemon. Expired rows are removed and
   * reported as missing.
   */
  async take(state: string): Promise<StoredOIDCState | null> {
    if (!this.pool) {
      const record = this.local.get(state);
      this.local.delete(state);
      if (!record || record.expiresAt < Date.now()) return null;
      return record;
    }
    await this.ensure();
    const result = await this.pool.query<Row>(
      `DELETE FROM oidc_states WHERE state = $1 AND expires_at > $2
       RETURNING state, nonce, code_verifier, redirect_to, provider, created_at, expires_at`,
      [state, Date.now()]
    );
    const row = result.rows[0];
    if (!row) {
      await this.pool.query('DELETE FROM oidc_states WHERE state = $1 AND expires_at <= $2', [
        state,
        Date.now(),
      ]);
      return null;
    }
    return fromRow(row);
  }
}
