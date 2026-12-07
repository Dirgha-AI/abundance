/**
 * SessionKeyStore.resetDailySpending day-bucket tests.
 *
 * Regression probe (red-team blocker 2): a key created before today,
 * reset at the day boundary, spending today, then reset AGAIN the same
 * day (restart + cron, or manual reconciliation) must keep today's
 * spend. The old heuristic (`createdAt < today`) wiped it on every
 * repeat call, reopening the full daily cap.
 */
import { describe, expect, it } from 'vitest';
import { SessionKeyStore } from '../../src/account-abstraction/session-key-store.js';
import type { LedgerService } from '../../src/db/ledger.js';

const ACCOUNT = '0x1000000000000000000000000000000000000001' as `0x${string}`;
const SIGNER = '0x2000000000000000000000000000000000000002' as `0x${string}`;
const TARGET = '0x3000000000000000000000000000000000000003' as `0x${string}`;

function makeStore(): SessionKeyStore {
  // No `usePostgres` on the stub ledger -> in-memory mode.
  return new SessionKeyStore({} as unknown as LedgerService);
}

function utcDayOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

describe('SessionKeyStore.resetDailySpending — day bucket', () => {
  it('same-day repeat resets keep today\'s spend; a next-day reset clears it', async () => {
    const store = makeStore();
    const key = await store.createSessionKey({
      entityId: 'ent-1',
      agentId: 'agent-1',
      sessionSigner: SIGNER,
      smartAccountAddress: ACCOUNT,
      role: 'robot_amr',
      maxPerTxMicro: 5_000_000,
      dailyLimitMicro: 5_000_000,
      expiresAt: Date.now() + 86_400_000 * 30,
      approvedTargets: [TARGET],
    });

    // Spend, then backdate the key to "created yesterday, spend bucket
    // yesterday" — the state a long-lived key is in at the first reset
    // of a new UTC day.
    await store.recordSpend(key.id, 300_000);
    const yesterday = new Date(Date.now() - 86_400_000);
    key.createdAt = yesterday.toISOString();
    key.lastResetDay = utcDayOf(yesterday);

    // First reset of the new day: yesterday's spend clears, bucket = today.
    expect(await store.resetDailySpending()).toBe(1);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
    expect((await store.getSessionKey(key.id))?.lastResetDay).toBe(utcDayOf(new Date()));

    // Today's spend...
    await store.recordSpend(key.id, 200_000);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(200_000);

    // ...survives repeat same-day resets (the probe: old code wiped it
    // because createdAt < today). Twice, as restart+cron would fire.
    expect(await store.resetDailySpending()).toBe(0);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(200_000);
    expect(await store.resetDailySpending()).toBe(0);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(200_000);

    // Next-day reset: bucket is an earlier day again -> clears once more.
    key.lastResetDay = utcDayOf(yesterday);
    expect(await store.resetDailySpending()).toBe(1);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
    expect((await store.getSessionKey(key.id))?.lastResetDay).toBe(utcDayOf(new Date()));
  });

  it('a stale bucket does not count against today\'s cap on validate/record', async () => {
    const store = makeStore();
    const key = await store.createSessionKey({
      entityId: 'ent-1',
      agentId: 'agent-1',
      sessionSigner: SIGNER,
      smartAccountAddress: ACCOUNT,
      role: 'robot_amr',
      maxPerTxMicro: 1_000_000,
      dailyLimitMicro: 1_000_000,
      expiresAt: Date.now() + 86_400_000 * 30,
      approvedTargets: [TARGET],
    });
    await store.recordSpend(key.id, 900_000);

    // Bucket now belongs to yesterday: the full daily cap is available
    // today even before any reset cron runs.
    key.lastResetDay = utcDayOf(new Date(Date.now() - 86_400_000));
    const validation = await store.validateSessionKey(SIGNER, TARGET, 1_000_000, 'ent-1');
    expect(validation.allowed).toBe(true);
    await store.recordSpend(key.id, 1_000_000);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(1_000_000);
  });
});
