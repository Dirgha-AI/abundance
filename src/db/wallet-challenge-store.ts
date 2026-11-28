import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.1d — wallet sign-in challenges shared by every daemon.
 *
 * A SIWE challenge was a per-process map: one daemon issued the nonce and only
 * that daemon could redeem it, so a load-balanced login failed at random, and a
 * restart lost in-flight challenges. One row per wallet address now holds the
 * message and expiry, and redemption is a `DELETE … RETURNING`, so two daemons
 * racing the same nonce cannot both succeed.
 */

export interface StoredWalletChallenge {
  address: `0x${string}`;
  nonce: string;
  message: string;
  expiresAt: number;
}

const DDL = `
CREATE TABLE IF NOT EXISTS wallet_challenges (
  address_key TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  message     TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS wallet_challenges_expiry_idx ON wallet_challenges (expires_at);

COMMENT ON TABLE wallet_challenges IS
  'Single-use SIWE sign-in nonces shared by every daemon. Redemption is DELETE … RETURNING, so two replicas racing one nonce cannot both succeed.';
`;

interface Row {
  address: string;
  nonce: string;
  message: string;
  expires_at: string;
}

export class WalletChallengeStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, StoredWalletChallenge>();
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

  /** Replace any challenge for this address with a fresh one. */
  async issue(challenge: StoredWalletChallenge): Promise<void> {
    if (!this.pool) {
      this.local.set(challenge.address.toLowerCase(), challenge);
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO wallet_challenges (address_key, address, nonce, message, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (address_key) DO UPDATE SET
         address = EXCLUDED.address,
         nonce = EXCLUDED.nonce,
         message = EXCLUDED.message,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()`,
      [challenge.address.toLowerCase(), challenge.address, challenge.nonce, challenge.message, challenge.expiresAt]
    );
  }

  /**
   * Take the challenge for this address, removing it in the same statement so it
   * can be redeemed exactly once across every daemon. Expired rows are removed
   * and reported as missing.
   */
  async take(rawAddress: string): Promise<StoredWalletChallenge | null> {
    const key = rawAddress.toLowerCase();
    if (!this.pool) {
      const challenge = this.local.get(key);
      this.local.delete(key);
      if (!challenge || challenge.expiresAt < Date.now()) return null;
      return challenge;
    }
    await this.ensure();
    const result = await this.pool.query<Row>(
      'DELETE FROM wallet_challenges WHERE address_key = $1 AND expires_at > $2 RETURNING address, nonce, message, expires_at',
      [key, Date.now()]
    );
    const row = result.rows[0];
    if (!row) {
      await this.pool.query('DELETE FROM wallet_challenges WHERE address_key = $1 AND expires_at <= $2', [
        key,
        Date.now(),
      ]);
      return null;
    }
    return {
      address: row.address as `0x${string}`,
      nonce: row.nonce,
      message: row.message,
      expiresAt: Number(row.expires_at),
    };
  }
}
