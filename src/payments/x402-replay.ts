/**
 * x402 payment non-reuse registry.
 *
 * A payment identifier may be credited exactly once. Engine policy already
 * refuses a paymentId the on-chain verifier has consumed, but that only covers
 * live settlement — a sandbox settlement, or a V2 authorization that never
 * reaches a receipt check, would otherwise be replayable. This registry closes
 * that gap ahead of the engine's debit, for both protocol versions.
 *
 * Keys are protocol-specific:
 *   - V2: the EIP-3009 `nonce` together with the payer, which is the anti-replay
 *     primitive the token itself enforces on-chain.
 *   - V1: the treasury-issued `paymentId` the client echoes back.
 *
 * A key is reserved before the engine runs, so two concurrent requests carrying
 * the same authorization cannot both pass the check, and released again if the
 * settlement is not credited — a policy block must not burn the client's nonce
 * and leave it unable to pay.
 *
 * Two stores implement the same contract:
 *   - `X402ReplayRegistry` keeps the keys in process memory. It is a development
 *     and test store only: a restart forgets every key.
 *   - `PostgresX402ReplayRegistry` keeps them in `x402_payment_claims`, so a
 *     restart does not re-open a consumed id. `createX402ReplayRegistry()` picks
 *     it whenever `DATABASE_URL`/`NEON_DATABASE_URL` is set. Uniqueness is the
 *     table's primary key, so two daemons sharing one database cannot both
 *     claim the same id, and the claim is marked committed inside the ledger
 *     transaction that writes the debit and credit (see
 *     `LedgerService.commitTransaction`'s `commitClaims`).
 *
 * A claim left `in_flight` by a crash fails closed: the key stays reserved and
 * the authorization is refused until an operator clears the row. That is the
 * intended direction — a stuck nonce blocks one payment, a replayed one pays
 * twice.
 */

import { Pool, type PoolClient } from 'pg';
import { getPool } from '../db/pool.js';

export interface X402Reservation {
  /** Keep the reservation: the payment was credited. */
  commit(): Promise<void>;
  /** Drop the reservation: the payment was not credited and may be retried. */
  release(): Promise<void>;
  /** The store keys this reservation owns, for the ledger transaction. */
  readonly keys: readonly string[];
}

export type X402ReserveResult =
  | { ok: true; reservation: X402Reservation }
  | { ok: false; key: string };

export interface X402ReplayStore {
  /**
   * Reserve every key or none of them.
   *
   * All-or-nothing keeps a half-claimed authorization from consuming one key
   * while another is still in flight.
   */
  tryReserve(keys: string[], entityId?: string): Promise<X402ReserveResult>;
  /** Whether a key has already been credited. */
  isSettled(key: string): Promise<boolean>;
  /** Clear every key (tests only). */
  reset(): void | Promise<void>;
  /** Which store is backing the registry, for logs and health output. */
  readonly kind: 'memory' | 'postgres';
}

/**
 * In-process store. Development and tests only: every key is lost on restart,
 * which is exactly the gap `PostgresX402ReplayRegistry` closes.
 */
export class X402ReplayRegistry implements X402ReplayStore {
  readonly kind = 'memory' as const;
  private readonly settled = new Set<string>();
  private readonly inFlight = new Set<string>();

  async tryReserve(keys: string[]): Promise<X402ReserveResult> {
    const unique = Array.from(new Set(keys));
    const taken = unique.find((key) => this.settled.has(key) || this.inFlight.has(key));
    if (taken) return { ok: false, key: taken };
    for (const key of unique) this.inFlight.add(key);
    return {
      ok: true,
      reservation: {
        keys: unique,
        commit: async () => {
          for (const key of unique) {
            this.inFlight.delete(key);
            this.settled.add(key);
          }
        },
        release: async () => {
          for (const key of unique) this.inFlight.delete(key);
        },
      },
    };
  }

  async isSettled(key: string): Promise<boolean> {
    return this.settled.has(key);
  }

  reset(): void {
    this.settled.clear();
    this.inFlight.clear();
  }
}

/**
 * Durable store: one row per key in `x402_payment_claims`.
 *
 * `tryReserve` runs in a single transaction so the all-or-nothing property is
 * the database's, not the caller's: two requests racing the same key insert
 * concurrently and exactly one wins on the primary key.
 */
export class PostgresX402ReplayRegistry implements X402ReplayStore {
  readonly kind = 'postgres' as const;

  constructor(private readonly pool: Pool) {}

  async tryReserve(keys: string[], entityId?: string): Promise<X402ReserveResult> {
    const unique = Array.from(new Set(keys));
    if (unique.length === 0) {
      return {
        ok: true,
        reservation: { keys: [], commit: async () => {}, release: async () => {} },
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query<{ payment_key: string }>(
        `INSERT INTO x402_payment_claims (payment_key, entity_id, state)
         SELECT key, $2, 'in_flight' FROM unnest($1::text[]) AS key
         ON CONFLICT (payment_key) DO NOTHING
         RETURNING payment_key`,
        [unique, entityId ?? null]
      );
      if (inserted.rowCount !== unique.length) {
        // Find a key that was already there, so the 409 can name it.
        const existing = await client.query<{ payment_key: string }>(
          `SELECT payment_key FROM x402_payment_claims WHERE payment_key = ANY($1) AND payment_key <> ALL($2)`,
          [unique, inserted.rows.map((r) => r.payment_key)]
        );
        await client.query('ROLLBACK');
        return { ok: false, key: existing.rows[0]?.payment_key ?? unique[0] };
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    return {
      ok: true,
      reservation: {
        keys: unique,
        commit: async () => {
          await this.pool.query(
            `UPDATE x402_payment_claims
             SET state = 'committed', committed_at = NOW()
             WHERE payment_key = ANY($1) AND state = 'in_flight'`,
            [unique]
          );
        },
        release: async () => {
          await this.pool.query(
            `DELETE FROM x402_payment_claims WHERE payment_key = ANY($1) AND state = 'in_flight'`,
            [unique]
          );
        },
      },
    };
  }

  async isSettled(key: string): Promise<boolean> {
    const r = await this.pool.query(
      `SELECT 1 FROM x402_payment_claims WHERE payment_key = $1 AND state = 'committed'`,
      [key]
    );
    return (r.rowCount ?? 0) > 0;
  }

  async reset(): Promise<void> {
    await this.pool.query('DELETE FROM x402_payment_claims');
  }
}

/**
 * Pick the store from the environment. A durable `DATABASE_URL` means the
 * Postgres store; otherwise the process keeps keys in memory, which is safe for
 * a single dev daemon and wrong for anything that restarts.
 */
export function createX402ReplayRegistry(env: NodeJS.ProcessEnv = process.env): X402ReplayStore {
  const url = env.DATABASE_URL || env.NEON_DATABASE_URL;
  if (url) return new PostgresX402ReplayRegistry(getPool(url));
  return new X402ReplayRegistry();
}

/**
 * Shared registry for the routes. It is in-memory unless a database URL is
 * configured, so tests and the dev daemon get the same code path production
 * does; only the store differs.
 */
export const x402ReplayRegistry: X402ReplayStore = createX402ReplayRegistry();

/** Non-reuse key for a V2 EIP-3009 authorization: payer + nonce, per asset. */
export function v2PaymentKey(input: {
  network: string;
  asset: string;
  payer: string;
  nonce: string;
}): string {
  return `v2:${input.network}:${input.asset.toLowerCase()}:${input.payer.toLowerCase()}:${input.nonce.toLowerCase()}`;
}

/** Non-reuse key for a V1 treasury-issued payment id. */
export function v1PaymentKey(paymentId: string): string {
  return `v1:${paymentId}`;
}
