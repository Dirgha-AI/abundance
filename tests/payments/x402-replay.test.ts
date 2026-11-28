/**
 * x402 payment non-reuse: both stores.
 *
 * The Postgres suite runs only when DATABASE_URL (or TEST_DATABASE_URL) is set,
 * because it needs a real server: the properties under test — the primary key
 * deciding a race between two daemons, and a restart not re-opening a consumed
 * id — cannot be shown against a Set. Run it with:
 *
 *   TEST_DATABASE_URL=postgres://ubuntu:ubuntu@localhost:5432/app \
 *     npx vitest run tests/payments/x402-replay.test.ts
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  PostgresX402ReplayRegistry,
  X402ReplayRegistry,
  createX402ReplayRegistry,
  v1PaymentKey,
  v2PaymentKey,
} from '../../src/payments/x402-replay.js';

const PG_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

const DDL = `
  CREATE TABLE IF NOT EXISTS x402_payment_claims (
    payment_key TEXT PRIMARY KEY,
    entity_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('in_flight','committed')),
    claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    committed_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS x402_payment_claims_state_idx ON x402_payment_claims(state);
  CREATE INDEX IF NOT EXISTS x402_payment_claims_entity_idx ON x402_payment_claims(entity_id);
`;

describe('X402ReplayRegistry (in memory, dev only)', () => {
  it('reserves all keys or none of them', async () => {
    const reg = new X402ReplayRegistry();
    const first = await reg.tryReserve([v1PaymentKey('a'), v1PaymentKey('b')]);
    expect(first.ok).toBe(true);
    if (first.ok) await first.reservation.commit();

    const second = await reg.tryReserve([v1PaymentKey('c'), v1PaymentKey('b')]);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.key).toBe(v1PaymentKey('b'));

    // The refused attempt must not have claimed the fresh key.
    const third = await reg.tryReserve([v1PaymentKey('c')]);
    expect(third.ok).toBe(true);
  });

  it('releases an unsettled reservation so the client can retry', async () => {
    const reg = new X402ReplayRegistry();
    const reserved = await reg.tryReserve([v1PaymentKey('retry')]);
    expect(reserved.ok).toBe(true);
    if (reserved.ok) await reserved.reservation.release();

    const again = await reg.tryReserve([v1PaymentKey('retry')]);
    expect(again.ok).toBe(true);
  });

  it('refuses a committed key and reports it settled', async () => {
    const reg = new X402ReplayRegistry();
    const reserved = await reg.tryReserve([v1PaymentKey('once')]);
    if (reserved.ok) await reserved.reservation.commit();
    expect(await reg.isSettled(v1PaymentKey('once'))).toBe(true);
    expect((await reg.tryReserve([v1PaymentKey('once')])).ok).toBe(false);
  });

  it('builds V2 keys that differ by payer and nonce', () => {
    const base = { network: 'eip155:8453', asset: '0xUSDC', nonce: '0xAB' };
    const alice = v2PaymentKey({ ...base, payer: '0xAlice' });
    expect(alice).toBe(v2PaymentKey({ ...base, payer: '0xalice' }));
    expect(alice).not.toBe(v2PaymentKey({ ...base, payer: '0xBob' }));
    expect(alice).not.toBe(v2PaymentKey({ ...base, payer: '0xAlice', nonce: '0xCD' }));
  });

  it('is the store chosen when no database is configured', () => {
    expect(createX402ReplayRegistry({}).kind).toBe('memory');
    expect(createX402ReplayRegistry({ DATABASE_URL: 'postgres://x/y' }).kind).toBe('postgres');
  });
});

describe.skipIf(!PG_URL)('PostgresX402ReplayRegistry (real PostgreSQL)', () => {
  let pool: Pool;

  /**
   * Every key this suite writes carries its own prefix, and cleanup deletes only
   * that prefix. A blanket `DELETE FROM x402_payment_claims` ran while other
   * suites were settling payments against the same table and wiped their claims.
   */
  const keyOf = (name: string) => v1PaymentKey(`replay-suite-${name}`);
  const OUR_KEYS = `v1:replay-suite-%`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL });
    await pool.query(DDL);
    await pool.query(`DELETE FROM x402_payment_claims WHERE payment_key LIKE $1`, [OUR_KEYS]);
    // A killed earlier run can leave the atomicity probe's rows behind.
    await pool.query(`DELETE FROM ledger_entries WHERE transaction_id = 'tx-claim-atomic'`);
    await pool.query(`DELETE FROM ledger_transactions WHERE transaction_id = 'tx-claim-atomic'`);
  });

  afterAll(async () => {
    await pool?.query(`DELETE FROM x402_payment_claims WHERE payment_key LIKE $1`, [OUR_KEYS]).catch(() => {});
    await pool?.end();
  });

  it('lets exactly one of two concurrent claims win', async () => {
    const a = new PostgresX402ReplayRegistry(pool);
    const b = new PostgresX402ReplayRegistry(pool);
    const key = keyOf('race');
    const results = await Promise.all([a.tryReserve([key]), b.tryReserve([key])]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(1);
  });

  it('does not re-open a consumed id after a restart', async () => {
    const before = new PostgresX402ReplayRegistry(pool);
    const key = keyOf('restart');
    const reserved = await before.tryReserve([key]);
    expect(reserved.ok).toBe(true);
    if (reserved.ok) await reserved.reservation.commit();

    // A new pool and registry stand in for a daemon restart.
    const restarted = new PostgresX402ReplayRegistry(new Pool({ connectionString: PG_URL }));
    try {
      expect(await restarted.isSettled(key)).toBe(true);
      expect((await restarted.tryReserve([key])).ok).toBe(false);
    } finally {
      await (restarted as unknown as { pool: Pool }).pool.end().catch(() => {});
    }
  });

  it('keeps all-or-nothing across a mixed claim', async () => {
    const reg = new PostgresX402ReplayRegistry(pool);
    const taken = keyOf('mixed-taken');
    const fresh = keyOf('mixed-fresh');
    const first = await reg.tryReserve([taken]);
    if (first.ok) await first.reservation.commit();

    expect((await reg.tryReserve([taken, fresh])).ok).toBe(false);
    const retry = await reg.tryReserve([fresh]);
    expect(retry.ok).toBe(true);
    if (retry.ok) await retry.reservation.release();
  });

  it('fails closed on a row left in flight by a crash', async () => {
    const key = keyOf('crashed');
    await pool.query(
      `INSERT INTO x402_payment_claims (payment_key, state) VALUES ($1, 'in_flight')`,
      [key]
    );
    const reg = new PostgresX402ReplayRegistry(pool);
    expect((await reg.tryReserve([key])).ok).toBe(false);
    expect(await reg.isSettled(key)).toBe(false);
  });

  it('releases an unsettled reservation', async () => {
    const reg = new PostgresX402ReplayRegistry(pool);
    const key = keyOf('released');
    const reserved = await reg.tryReserve([key]);
    if (reserved.ok) await reserved.reservation.release();
    expect((await reg.tryReserve([key])).ok).toBe(true);
  });

  it('is committed by the ledger transaction, and not by a failed one', async () => {
    const { LedgerService } = await import('../../src/db/ledger.js');
    const ledger = new LedgerService(PG_URL);
    await ledger.init();
    try {
      const reg = new PostgresX402ReplayRegistry(pool);
      const key = keyOf('ledger-claim');
      const reserved = await reg.tryReserve([key]);
      expect(reserved.ok).toBe(true);

      const tx = {
        transactionId: 'tx-claim-atomic',
        entityId: 'ent-a',
        type: 'x402' as const,
        description: 'claim atomicity probe',
        status: 'settled' as const,
      };
      const entries = (amountMicro: number, suffix: string) => [
        { ...tx, direction: 'debit' as const, amountMicro, idempotencyKey: `${suffix}-debit` },
        { ...tx, direction: 'credit' as const, amountMicro, idempotencyKey: `${suffix}-credit` },
      ];

      // Balanced, so the JS check passes, but amount_micro overflows BIGINT:
      // PostgreSQL rejects the insert, the transaction rolls back, and the
      // claim must stay in flight.
      await ledger
        .commitTransaction({ transaction: tx, entries: entries(1e19, 'bad'), commitClaims: [key] })
        .catch(() => undefined);
      expect(await reg.isSettled(key)).toBe(false);

      const good = await ledger.commitTransaction({
        transaction: tx,
        entries: entries(1, 'good'),
        commitClaims: [key],
      });
      expect(good.committed).toBe(true);
      expect(await reg.isSettled(key)).toBe(true);
    } finally {
      await ledger.close();
      await pool.query(`DELETE FROM ledger_entries WHERE transaction_id = 'tx-claim-atomic'`);
      await pool.query(`DELETE FROM ledger_transactions WHERE transaction_id = 'tx-claim-atomic'`);
    }
  });

  it('records the paying entity on the claim', async () => {
    const reg = new PostgresX402ReplayRegistry(pool);
    const key = v1PaymentKey('entity');
    const reserved = await reg.tryReserve([key], 'ent-helios-001');
    expect(reserved.ok).toBe(true);
    const row = await pool.query(`SELECT entity_id FROM x402_payment_claims WHERE payment_key = $1`, [key]);
    expect(row.rows[0]?.entity_id).toBe('ent-helios-001');
    if (reserved.ok) await reserved.reservation.release();
  });
});
