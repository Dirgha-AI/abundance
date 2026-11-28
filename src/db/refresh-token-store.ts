import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.1e — refresh-token families shared by every daemon.
 *
 * Rotation and theft detection were process memory: a refresh token issued by
 * one daemon was unknown to the next, so a load-balanced refresh failed, and a
 * stolen token replayed against a different replica was not recognised as
 * reuse. Two tables now hold every refresh token and its family, and rotation
 * is a conditional UPDATE, so of two daemons presenting the same token exactly
 * one rotates and the other sees `already_revoked` — which is what revokes the
 * whole family.
 */

export interface StoredRefreshToken {
  jti: string;
  userId: string;
  familyId: string;
  expiresAt: number;
  revoked: boolean;
}

export interface StoredRefreshFamily {
  familyId: string;
  revoked: boolean;
  createdAt: number;
}

export type RotationOutcome =
  | { status: 'rotated'; familyId: string }
  | { status: 'already_revoked'; familyId: string }
  | { status: 'missing' };

const DDL = `
CREATE TABLE IF NOT EXISTS refresh_token_families (
  family_id  TEXT PRIMARY KEY,
  revoked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  jti        TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  family_id  TEXT NOT NULL REFERENCES refresh_token_families (family_id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  revoked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_expiry_idx ON refresh_tokens (expires_at);

COMMENT ON TABLE refresh_token_families IS
  'Refresh-token families, shared by every daemon. Revoking a family revokes every token in it on every replica, which is how a detected reuse kills the session chain.';
COMMENT ON TABLE refresh_tokens IS
  'One row per refresh token. Rotation is a conditional UPDATE, so of two daemons presenting the same token exactly one rotates and the other is treated as reuse.';
`;

interface TokenRow {
  jti: string;
  user_id: string;
  family_id: string;
  expires_at: string;
  revoked: boolean;
}

interface FamilyRow {
  family_id: string;
  revoked: boolean;
  created_at: string;
}

export class RefreshTokenStore {
  private readonly pool: Pool | null;
  private readonly tokens = new Map<string, StoredRefreshToken>();
  private readonly families = new Map<string, StoredRefreshFamily>();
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

  async issue(familyId: string, token: Omit<StoredRefreshToken, 'revoked'>): Promise<void> {
    if (!this.pool) {
      if (!this.families.has(familyId)) {
        this.families.set(familyId, { familyId, revoked: false, createdAt: Date.now() });
      }
      this.tokens.set(token.jti, { ...token, revoked: false });
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO refresh_token_families (family_id, revoked, created_at)
       VALUES ($1, FALSE, $2)
       ON CONFLICT (family_id) DO NOTHING`,
      [familyId, Date.now()]
    );
    await this.pool.query(
      `INSERT INTO refresh_tokens (jti, user_id, family_id, expires_at)
       VALUES ($1,$2,$3,$4)`,
      [token.jti, token.userId, familyId, token.expiresAt]
    );
  }

  async get(jti: string): Promise<StoredRefreshToken | null> {
    if (!this.pool) return this.tokens.get(jti) ?? null;
    await this.ensure();
    const result = await this.pool.query<TokenRow>('SELECT * FROM refresh_tokens WHERE jti = $1', [jti]);
    const row = result.rows[0];
    return row
      ? {
          jti: row.jti,
          userId: row.user_id,
          familyId: row.family_id,
          expiresAt: Number(row.expires_at),
          revoked: row.revoked,
        }
      : null;
  }

  async getFamily(familyId: string): Promise<StoredRefreshFamily | null> {
    if (!this.pool) return this.families.get(familyId) ?? null;
    await this.ensure();
    const result = await this.pool.query<FamilyRow>(
      'SELECT * FROM refresh_token_families WHERE family_id = $1',
      [familyId]
    );
    const row = result.rows[0];
    return row
      ? { familyId: row.family_id, revoked: row.revoked, createdAt: Number(row.created_at) }
      : null;
  }

  /**
   * Rotate a refresh token. Exactly one caller wins the UPDATE; a caller that
   * finds the token already revoked has seen a replay.
   */
  async rotate(jti: string): Promise<RotationOutcome> {
    if (!this.pool) {
      const record = this.tokens.get(jti);
      if (!record) return { status: 'missing' };
      if (record.revoked) return { status: 'already_revoked', familyId: record.familyId };
      record.revoked = true;
      return { status: 'rotated', familyId: record.familyId };
    }
    await this.ensure();
    const rotated = await this.pool.query<{ family_id: string }>(
      'UPDATE refresh_tokens SET revoked = TRUE WHERE jti = $1 AND revoked = FALSE RETURNING family_id',
      [jti]
    );
    const row = rotated.rows[0];
    if (row) return { status: 'rotated', familyId: row.family_id };

    const existing = await this.pool.query<{ family_id: string }>(
      'SELECT family_id FROM refresh_tokens WHERE jti = $1',
      [jti]
    );
    const found = existing.rows[0];
    return found
      ? { status: 'already_revoked', familyId: found.family_id }
      : { status: 'missing' };
  }

  /** Revoke a family and every token in it. Returns false when it is unknown. */
  async revokeFamily(familyId: string): Promise<boolean> {
    if (!this.pool) {
      const family = this.families.get(familyId);
      if (!family) return false;
      family.revoked = true;
      for (const record of this.tokens.values()) {
        if (record.familyId === familyId) record.revoked = true;
      }
      return true;
    }
    await this.ensure();
    const result = await this.pool.query(
      'UPDATE refresh_token_families SET revoked = TRUE WHERE family_id = $1 RETURNING family_id',
      [familyId]
    );
    await this.pool.query('UPDATE refresh_tokens SET revoked = TRUE WHERE family_id = $1', [familyId]);
    return (result.rowCount ?? 0) > 0;
  }

  async listFamilies(): Promise<StoredRefreshFamily[]> {
    if (!this.pool) return [...this.families.values()];
    await this.ensure();
    const result = await this.pool.query<FamilyRow>('SELECT * FROM refresh_token_families');
    return result.rows.map((row) => ({
      familyId: row.family_id,
      revoked: row.revoked,
      createdAt: Number(row.created_at),
    }));
  }

  /** Delete expired families and their tokens. Returns the number of families removed. */
  async purgeExpired(): Promise<number> {
    if (!this.pool) {
      let familiesRemoved = 0;
      const now = Date.now();
      for (const [jti, record] of this.tokens) {
        if (now > record.expiresAt) this.tokens.delete(jti);
      }
      for (const [familyId, family] of this.families) {
        const alive = [...this.tokens.values()].some((record) => record.familyId === familyId);
        if (!alive) {
          this.families.delete(familyId);
          familiesRemoved += 1;
        }
      }
      return familiesRemoved;
    }
    await this.ensure();
    await this.pool.query('DELETE FROM refresh_tokens WHERE expires_at <= $1', [Date.now()]);
    const result = await this.pool.query(
      `DELETE FROM refresh_token_families f
        WHERE NOT EXISTS (SELECT 1 FROM refresh_tokens t WHERE t.family_id = f.family_id)
        RETURNING family_id`
    );
    return result.rowCount ?? 0;
  }
}
