/**
 * T-282 (second half) / T-09 — property-based invariants for the Abundance
 * spend paths, over the real implementations (not re-derivations):
 *
 *   1. Daily-cap conservation + monotonic cumulative spend, through the
 *      real `SessionKeyStore.validateSessionKey` + `recordSpend` pair:
 *      recorded spend always equals the sum of accepted amounts, never
 *      exceeds the UTC-day cap, and never decreases.
 *   2. Split-payout rounding conservation through the real
 *      `compute702010Split`: shares are non-negative integers summing
 *      exactly to the amount, for every amount and every sequence.
 *   3. Session-key expiry/revocation monotonicity: an expired or revoked
 *      key is refused at every amount, with the precise code, and a
 *      revoked key stays revoked.
 *   4. Replay refusal: the x402 non-reuse registry refuses a committed
 *      key forever; the ERC-4337 client refuses a resubmitted nonce.
 *   5. Fail-closed bundler property: a client with no bundler configured
 *      refuses every submission, for every amount/entity.
 *
 * fast-check is a declared devDependency (already installed); every
 * property runs >= 200 cases and carries a non-vacuity counter where the
 * interesting outcome is a refusal.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { compute702010Split } from '../../src/bank/engine.js';
import { SessionKeyStore } from '../../src/account-abstraction/session-key-store.js';
import {
  SmartAccountClient,
  type BundlerFetch,
} from '../../src/account-abstraction/smart-account.js';
import {
  X402ReplayRegistry,
  v2PaymentKey,
} from '../../src/payments/x402-replay.js';
import type { LedgerService } from '../../src/db/ledger.js';
import type { Hex } from 'viem';

const RUNS = 200;

const ACCOUNT = '0x1000000000000000000000000000000000000001' as `0x${string}`;
const SIGNER = '0x2000000000000000000000000000000000000002' as `0x${string}`;
const TARGET = '0x3000000000000000000000000000000000000003' as `0x${string}`;
const USEROP_HASH = `0x${'ab'.repeat(32)}` as Hex;
const SIGNATURE = `0x${'11'.repeat(65)}` as Hex;

function makeStore(): SessionKeyStore {
  return new SessionKeyStore({} as unknown as LedgerService);
}

describe('T-282 — daily cap conservation & monotonic cumulative spend (SessionKeyStore)', () => {
  it('recorded spend always equals accepted sum, stays within cap, and never decreases', async () => {
    let sawAccept = 0;
    let sawRefuse = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 500, max: 5_000 }),
        fc.integer({ min: 400, max: 5_000 }),
        fc.array(fc.integer({ min: 1, max: 1_000 }), { minLength: 1, maxLength: 12 }),
        async (dailyLimitMicro, maxPerTxMicro, amounts) => {
          const store = makeStore();
          const key = await store.createSessionKey({
            entityId: 'ent-prop',
            agentId: 'agent-prop',
            sessionSigner: SIGNER,
            smartAccountAddress: ACCOUNT,
            role: 'compute_agent',
            maxPerTxMicro,
            dailyLimitMicro,
            expiresAt: Date.now() + 86_400_000,
            approvedTargets: [TARGET],
          });

          let acceptedSum = 0;
          let previousSpent = 0;
          for (const amount of amounts) {
            const validation = await store.validateSessionKey(
              SIGNER,
              TARGET,
              amount,
              'ent-prop'
            );
            if (validation.allowed) {
              await store.recordSpend(key.id, amount);
              acceptedSum += amount;
              sawAccept += 1;
            } else {
              sawRefuse += 1;
              // Every refusal on a live, in-policy-shape key is a cap refusal.
              expect(validation.code).toBe('CAP_EXCEEDED');
            }
            const spent = (await store.getSessionKey(key.id))!.dailySpentMicro;
            // Conservation: booked == accepted, to the micro-unit.
            expect(spent).toBe(acceptedSum);
            // Cap: never above the UTC-day limit.
            expect(spent).toBeLessThanOrEqual(dailyLimitMicro);
            // Monotonic cumulative spend.
            expect(spent).toBeGreaterThanOrEqual(previousSpent);
            previousSpent = spent;
          }
        }
      ),
      { numRuns: RUNS }
    );

    expect(sawAccept, 'generator never produced an accepted spend').toBeGreaterThan(0);
    expect(sawRefuse, 'generator never produced a cap refusal').toBeGreaterThan(0);
  });
});

describe('T-282 — split payout rounding conservation (compute702010Split)', () => {
  it('shares are non-negative integers summing exactly to any total and any sequence', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 1_000_000_000 }), {
          minLength: 1,
          maxLength: 16,
        }),
        (amounts) => {
          let total = 0;
          let splitTotal = 0;
          for (const amount of amounts) {
            const split = compute702010Split(amount);
            const shares = [split.workerMicro, split.protocolMicro, split.treasuryMicro];
            if (!shares.every((s) => Number.isInteger(s) && s >= 0)) return false;
            if (split.workerMicro + split.protocolMicro + split.treasuryMicro !== amount) {
              return false;
            }
            total += amount;
            splitTotal += split.workerMicro + split.protocolMicro + split.treasuryMicro;
          }
          return splitTotal === total;
        }
      ),
      { numRuns: RUNS }
    );
  });

  it('rounding dust always lands in treasury, never vanishes (small totals)', async () => {
    let sawDust = 0;
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 999 }), (total) => {
        const split = compute702010Split(total);
        if (split.treasuryMicro > Math.floor(total * 0.1)) sawDust += 1;
        return (
          split.workerMicro + split.protocolMicro + split.treasuryMicro === total &&
          split.workerMicro === Math.floor((total * 7000) / 10000) &&
          split.protocolMicro === Math.floor((total * 2000) / 10000)
        );
      }),
      { numRuns: RUNS }
    );
    expect(sawDust, 'no total produced rounding dust').toBeGreaterThan(0);
  });
});

describe('T-282 — session-key expiry/revocation monotonicity', () => {
  it('expired or revoked keys are always refused with the precise code; valid keys always pass', async () => {
    let sawValid = 0;
    let sawExpired = 0;
    let sawRevoked = 0;

    await fc.assert(
      fc.asyncProperty(
        // Offsets stay >=10s from "now" so the boundary cannot race the run.
        fc.oneof(
          fc.integer({ min: -100_000, max: -10_000 }),
          fc.integer({ min: 10_000, max: 100_000 })
        ),
        fc.boolean(),
        fc.integer({ min: 1, max: 1_000 }),
        async (offsetMs, revoke, amountMicro) => {
          const store = makeStore();
          const key = await store.createSessionKey({
            entityId: 'ent-prop',
            agentId: 'agent-prop',
            sessionSigner: SIGNER,
            smartAccountAddress: ACCOUNT,
            role: 'drone',
            maxPerTxMicro: 1_000,
            dailyLimitMicro: 10_000,
            expiresAt: Date.now() + offsetMs,
            approvedTargets: [TARGET],
          });
          if (revoke) await store.revokeSessionKey(key.id);

          const expectedAllowed = offsetMs > 0 && !revoke;
          const validation = await store.validateSessionKey(
            SIGNER,
            TARGET,
            amountMicro,
            'ent-prop'
          );
          expect(validation.allowed).toBe(expectedAllowed);
          if (expectedAllowed) {
            sawValid += 1;
            expect(validation.code).toBeUndefined();
          } else if (revoke) {
            sawRevoked += 1;
            expect(validation.code).toBe('SESSION_KEY_REVOKED');
          } else {
            sawExpired += 1;
            expect(validation.code).toBe('SESSION_KEY_EXPIRED');
          }

          if (revoke) {
            // Monotonicity: re-validation later (same run) still refuses,
            // and recording against the dead key throws the same code.
            const again = await store.validateSessionKey(
              SIGNER,
              TARGET,
              amountMicro,
              'ent-prop'
            );
            expect(again.allowed).toBe(false);
            expect(again.code).toBe('SESSION_KEY_REVOKED');
            await expect(store.recordSpend(key.id, amountMicro)).rejects.toMatchObject({
              code: 'SESSION_KEY_REVOKED',
            });
          }
        }
      ),
      { numRuns: RUNS }
    );

    expect(sawValid, 'generator never produced a live key').toBeGreaterThan(0);
    expect(sawExpired, 'generator never produced an expired key').toBeGreaterThan(0);
    expect(sawRevoked, 'generator never produced a revoked key').toBeGreaterThan(0);
  });
});

describe('T-282 — replay refusal', () => {
  it('a committed x402 payment key can never be reserved again', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 0xffff_ffff }), async (nonceInt) => {
        const nonce = `0x${nonceInt.toString(16).padStart(8, '0')}`;
        const registry = new X402ReplayRegistry();
        const key = v2PaymentKey({
          network: 'base-sepolia',
          asset: '0x0000000000000000000000000000000000000001',
          payer: SIGNER,
          nonce,
        });

        const first = await registry.tryReserve([key]);
        expect(first.ok).toBe(true);
        if (!first.ok) return;
        await first.reservation.commit();
        expect(await registry.isSettled(key)).toBe(true);

        const replay = await registry.tryReserve([key]);
        expect(replay.ok).toBe(false);
        if (!replay.ok) expect(replay.key).toBe(key);

        // A different nonce is unaffected.
        const other = await registry.tryReserve([`${key}:other`]);
        expect(other.ok).toBe(true);
        if (other.ok) await other.reservation.release();
      }),
      { numRuns: RUNS }
    );
  });

  it('the ERC-4337 client refuses to resubmit a nonce and releases the second spend', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000 }),
        async (amountMicro) => {
          const store = makeStore();
          const key = await store.createSessionKey({
            entityId: 'ent-prop',
            agentId: 'agent-prop',
            sessionSigner: SIGNER,
            smartAccountAddress: ACCOUNT,
            role: 'robot_amr',
            maxPerTxMicro: 1_000,
            dailyLimitMicro: 1_000_000,
            expiresAt: Date.now() + 86_400_000,
            approvedTargets: [TARGET],
          });

          let sendCount = 0;
          const fetchFn: BundlerFetch = async (_url, init) => {
            const body = JSON.parse(init.body) as { id: number; method: string };
            let result: unknown;
            if (body.method === 'eth_estimateUserOperationGas') {
              result = {
                callGasLimit: '0x5208',
                verificationGasLimit: '0x1234',
                preVerificationGas: '0x100',
                maxFeePerGas: '0x20',
                maxPriorityFeePerGas: '0x1',
              };
            } else if (body.method === 'eth_sendUserOperation') {
              sendCount += 1;
              result = USEROP_HASH;
            } else {
              result = null;
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({ jsonrpc: '2.0', id: body.id, result }),
            };
          };

          const client = new SmartAccountClient({
            accountAddress: ACCOUNT,
            sessionSigner: SIGNER,
            bundlerUrl: 'https://bundler.invalid.test/rpc',
            fetchFn,
            sessionKeyStore: store,
            signUserOperation: async () => SIGNATURE,
            getNonce: async () => 42n, // same nonce for every submission
          });

          const first = await client.executeTusd8Transfer({
            to: TARGET,
            amountMicro,
            entityId: 'ent-prop',
          });
          expect(first.success).toBe(true);

          const second = await client.executeTusd8Transfer({
            to: TARGET,
            amountMicro,
            entityId: 'ent-prop',
          });
          expect(second.success).toBe(false);
          expect(second.code).toBe('REPLAYED_NONCE');
          expect(sendCount).toBe(1);
          // Only the first (real) spend is booked.
          expect((await store.getSessionKey(key.id))!.dailySpentMicro).toBe(amountMicro);
        }
      ),
      { numRuns: RUNS }
    );
  });
});

describe('T-282 — fail-closed bundler property', () => {
  it('a client with no bundler configured refuses every submission', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.stringMatching(/^[a-z0-9-]{1,16}$/),
        async (amountMicro, entityId) => {
          const client = new SmartAccountClient({
            accountAddress: ACCOUNT,
            sessionSigner: SIGNER,
            // no bundlerUrl, no signer, no nonce source: nothing configured
          });
          await expect(
            client.sendUserOperation({
              target: TARGET,
              data: '0x',
              value: BigInt(amountMicro),
              entityId,
            })
          ).rejects.toMatchObject({ code: 'BUNDLER_UNCONFIGURED' });
        }
      ),
      { numRuns: RUNS }
    );
  });
});
