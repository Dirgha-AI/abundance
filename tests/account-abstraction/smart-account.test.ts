/**
 * Fail-closed ERC-4337 SmartAccountClient tests.
 *
 * The seam under test is offline: the bundler is an injected mock `fetch`
 * (no network), the signer and nonce source are injected functions, and the
 * session-key store is a real in-memory `SessionKeyStore`. What is asserted
 * is the production contract:
 *
 *   - unconfigured bundler/signer/nonce -> typed refusal, zero RPC calls
 *   - over-cap / expired / revoked keys -> typed refusal, zero RPC calls,
 *     and no spend recorded
 *   - bundler refusals mid-flight       -> the daily-cap reservation made
 *     before submission is released again
 *   - a successful submission           -> the bundler's own userOpHash,
 *     with the estimate->(sponsor)->send RPC sequence intact
 *   - a reused nonce                    -> REPLAYED_NONCE
 */
import { describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import {
  SmartAccountClient,
  ENTRYPOINT_V07_ADDRESS,
  type BundlerFetch,
  type SmartAccountConfig,
} from '../../src/account-abstraction/smart-account.js';
import {
  AccountAbstractionError,
  type SessionKey,
} from '../../src/account-abstraction/types.js';
import { SessionKeyStore } from '../../src/account-abstraction/session-key-store.js';
import type { LedgerService } from '../../src/db/ledger.js';

const ACCOUNT = '0x1000000000000000000000000000000000000001' as `0x${string}`;
const SIGNER = '0x2000000000000000000000000000000000000002' as `0x${string}`;
const TARGET = '0x3000000000000000000000000000000000000003' as `0x${string}`;
const BUNDLER_URL = 'https://bundler.invalid.test/rpc';
const USEROP_HASH = `0x${'ab'.repeat(32)}` as Hex;
const SIGNATURE = `0x${'11'.repeat(65)}` as Hex;

const DEFAULT_ESTIMATE = {
  callGasLimit: '0x5208',
  verificationGasLimit: '0x1234',
  preVerificationGas: '0x100',
  maxFeePerGas: '0x20',
  maxPriorityFeePerGas: '0x1',
};

interface BundlerCall {
  method: string;
  params: unknown[];
}

interface MockBundlerOptions {
  estimateResult?: Record<string, unknown>;
  sponsorResult?: Record<string, unknown>;
  sendResult?: unknown;
  rpcErrorFor?: string;
}

function mockBundler(options: MockBundlerOptions = {}) {
  const calls: BundlerCall[] = [];
  const fetchFn: BundlerFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    calls.push({ method: body.method, params: body.params });
    if (body.method === options.rpcErrorFor) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32603, message: 'bundler boom' },
        }),
      };
    }
    let result: unknown;
    if (body.method === 'eth_estimateUserOperationGas') {
      result = options.estimateResult ?? DEFAULT_ESTIMATE;
    } else if (body.method === 'pm_sponsorUserOperation') {
      result = options.sponsorResult ?? {
        paymasterAndData: `0x${'99'.repeat(20)}`,
        ...DEFAULT_ESTIMATE,
      };
    } else if (body.method === 'eth_sendUserOperation') {
      result = options.sendResult ?? USEROP_HASH;
    } else {
      result = null;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: body.id, result }),
    };
  };
  return { calls, fetchFn };
}

function makeStore(): SessionKeyStore {
  // No `usePostgres` on the stub ledger -> in-memory mode.
  return new SessionKeyStore({} as unknown as LedgerService);
}

async function createKey(
  store: SessionKeyStore,
  overrides: Partial<Parameters<SessionKeyStore['createSessionKey']>[0]> = {}
): Promise<SessionKey> {
  return store.createSessionKey({
    entityId: 'ent-1',
    agentId: 'agent-1',
    sessionSigner: SIGNER,
    smartAccountAddress: ACCOUNT,
    role: 'robot_amr',
    maxPerTxMicro: 1_000_000,
    dailyLimitMicro: 5_000_000,
    expiresAt: Date.now() + 86_400_000,
    approvedTargets: [TARGET],
    ...overrides,
  });
}

function makeClient(
  overrides: Partial<SmartAccountConfig> = {}
): SmartAccountClient {
  return new SmartAccountClient({
    accountAddress: ACCOUNT,
    sessionSigner: SIGNER,
    ...overrides,
  });
}

/** Client wired for the happy path; each test overrides one piece. */
function happyClient(
  fetchFn: BundlerFetch,
  store: SessionKeyStore,
  overrides: Partial<SmartAccountConfig> = {}
): SmartAccountClient {
  let nonce = 0n;
  return makeClient({
    bundlerUrl: BUNDLER_URL,
    fetchFn,
    sessionKeyStore: store,
    signUserOperation: async () => SIGNATURE,
    getNonce: async () => nonce++,
    ...overrides,
  });
}

describe('SmartAccountClient — fail-closed configuration', () => {
  it('refuses with BUNDLER_UNCONFIGURED when no bundler URL is set, and makes no RPC call', async () => {
    const { calls, fetchFn } = mockBundler();
    const client = makeClient({
      bundlerUrl: undefined,
      fetchFn,
      signUserOperation: async () => SIGNATURE,
      getNonce: async () => 0n,
    });
    const err = await client
      .sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountAbstractionError);
    expect((err as AccountAbstractionError).code).toBe('BUNDLER_UNCONFIGURED');
    expect(calls).toHaveLength(0);
  });

  it('refuses with SIGNER_UNCONFIGURED when no signer is set, before any RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const client = makeClient({
      bundlerUrl: BUNDLER_URL,
      fetchFn,
      getNonce: async () => 0n,
      // signUserOperation deliberately absent
    });
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'SIGNER_UNCONFIGURED' });
    expect(calls).toHaveLength(0);
  });

  it('refuses with NONCE_UNAVAILABLE when the nonce provider throws', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store);
    const client = makeClient({
      bundlerUrl: BUNDLER_URL,
      fetchFn,
      sessionKeyStore: store,
      signUserOperation: async () => SIGNATURE,
      getNonce: async () => {
        throw new Error('nonce store down');
      },
    });
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'NONCE_UNAVAILABLE' });
    expect(calls).toHaveLength(0);
  });

  it('executeTusd8Transfer reports BUNDLER_UNCONFIGURED and records no spend', async () => {
    const store = makeStore();
    const key = await createKey(store);
    const client = makeClient({
      sessionKeyStore: store,
      signUserOperation: async () => SIGNATURE,
      getNonce: async () => 0n,
      // no bundlerUrl
    });
    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('BUNDLER_UNCONFIGURED');
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
  });
});

describe('SmartAccountClient — bundler RPC round-trip (mock transport)', () => {
  it('estimates, signs and submits; result hash is the bundler-returned one', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store, { getNonce: async () => 5n });

    const result = await client.sendUserOperation({
      target: TARGET,
      data: '0xdeadbeef',
      entityId: 'ent-1',
    });

    expect(result.success).toBe(true);
    expect(result.hash).toBe(USEROP_HASH);
    expect(result.nonce).toBe(5n);
    // Submission is not inclusion: no receipt is fabricated.
    expect('receipt' in result).toBe(false);

    expect(calls.map((c) => c.method)).toEqual([
      'eth_estimateUserOperationGas',
      'eth_sendUserOperation',
    ]);
    const [estimateOp, entryPoint] = calls[0]!.params as [
      Record<string, string>,
      string,
    ];
    expect(entryPoint).toBe(ENTRYPOINT_V07_ADDRESS);
    expect(estimateOp.sender).toBe(ACCOUNT);
    expect(estimateOp.nonce).toBe('0x5');
    expect(estimateOp.callData).toBe('0xdeadbeef');

    const [sentOp, sentEntryPoint] = calls[1]!.params as [
      Record<string, string>,
      string,
    ];
    expect(sentEntryPoint).toBe(ENTRYPOINT_V07_ADDRESS);
    expect(sentOp.callGasLimit).toBe(DEFAULT_ESTIMATE.callGasLimit);
    expect(sentOp.verificationGasLimit).toBe(DEFAULT_ESTIMATE.verificationGasLimit);
    expect(sentOp.preVerificationGas).toBe(DEFAULT_ESTIMATE.preVerificationGas);
    expect(sentOp.maxFeePerGas).toBe(DEFAULT_ESTIMATE.maxFeePerGas);
    expect(sentOp.signature).toBe(SIGNATURE);
  });

  it('sponsors via pm_sponsorUserOperation when a paymaster is configured', async () => {
    const sponsorResult = {
      paymasterAndData: `0x${'77'.repeat(20)}`,
      callGasLimit: '0x9999',
      verificationGasLimit: '0x8888',
      preVerificationGas: '0x777',
      maxFeePerGas: '0x30',
      maxPriorityFeePerGas: '0x2',
    };
    const { calls, fetchFn } = mockBundler({ sponsorResult });
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store, {
      paymasterAddress: '0x4000000000000000000000000000000000000004' as `0x${string}`,
    });

    const result = await client.sendUserOperation({
      target: TARGET,
      data: '0x',
      entityId: 'ent-1',
    });
    expect(result.success).toBe(true);
    expect(calls.map((c) => c.method)).toEqual([
      'eth_estimateUserOperationGas',
      'pm_sponsorUserOperation',
      'eth_sendUserOperation',
    ]);
    const [sentOp] = calls[2]!.params as [Record<string, string>, string];
    expect(sentOp.paymasterAndData).toBe(sponsorResult.paymasterAndData);
    expect(sentOp.callGasLimit).toBe(sponsorResult.callGasLimit);
    expect(sentOp.maxFeePerGas).toBe(sponsorResult.maxFeePerGas);
  });

  it('refuses when a configured paymaster returns no paymasterAndData (no unsponsored fallback)', async () => {
    const { calls, fetchFn } = mockBundler({
      sponsorResult: { callGasLimit: '0x1' },
    });
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store, {
      paymasterAddress: '0x4000000000000000000000000000000000000004' as `0x${string}`,
    });
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'BUNDLER_RPC_ERROR' });
    expect(calls.map((c) => c.method)).not.toContain('eth_sendUserOperation');
  });

  it('refuses with BUNDLER_RPC_ERROR when gas estimation errors, and never reaches send', async () => {
    const { calls, fetchFn } = mockBundler({
      rpcErrorFor: 'eth_estimateUserOperationGas',
    });
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store);
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'BUNDLER_RPC_ERROR' });
    expect(calls.map((c) => c.method)).toEqual(['eth_estimateUserOperationGas']);
  });

  it('refuses when the bundler returns no fee fields and none are configured', async () => {
    const { calls, fetchFn } = mockBundler({
      estimateResult: {
        callGasLimit: '0x5208',
        verificationGasLimit: '0x1234',
        preVerificationGas: '0x100',
        // no maxFeePerGas / maxPriorityFeePerGas
      },
    });
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store);
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'BUNDLER_RPC_ERROR' });
    expect(calls.map((c) => c.method)).not.toContain('eth_sendUserOperation');
  });

  it('refuses when eth_sendUserOperation returns a malformed hash', async () => {
    const { fetchFn } = mockBundler({ sendResult: 'not-a-hash' });
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store);
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'BUNDLER_RPC_ERROR' });
  });

  it('refuses to submit the same nonce twice (REPLAYED_NONCE)', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store, { getNonce: async () => 7n });

    const first = await client.sendUserOperation({
      target: TARGET,
      data: '0x',
      entityId: 'ent-1',
    });
    expect(first.success).toBe(true);
    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' })
    ).rejects.toMatchObject({ code: 'REPLAYED_NONCE' });
    expect(
      calls.filter((c) => c.method === 'eth_sendUserOperation')
    ).toHaveLength(1);
  });
});

describe('sendUserOperation — session-key validation before any RPC', () => {
  const OTHER_TARGET = '0x6000000000000000000000000000000000000006' as `0x${string}`;

  it('refuses with SESSION_KEY_NOT_FOUND when no key exists, before nonce or bundler RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore(); // no key created
    const getNonce = vi.fn(async (): Promise<bigint> => 0n);
    const client = happyClient(fetchFn, store, { getNonce });

    await expect(
      client.sendUserOperation({
        target: TARGET,
        data: '0x',
        value: 100_000n,
        entityId: 'ent-1',
      })
    ).rejects.toMatchObject({ code: 'SESSION_KEY_NOT_FOUND' });
    expect(calls).toHaveLength(0);
    expect(getNonce).not.toHaveBeenCalled();
  });

  it('refuses an unapproved target with TARGET_NOT_APPROVED, before any RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store); // approvedTargets: [TARGET] only
    const client = happyClient(fetchFn, store);

    await expect(
      client.sendUserOperation({
        target: OTHER_TARGET,
        data: '0x',
        value: 100_000n,
        entityId: 'ent-1',
      })
    ).rejects.toMatchObject({ code: 'TARGET_NOT_APPROVED' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a value over the per-tx cap with CAP_EXCEEDED, before any RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store, { maxPerTxMicro: 100_000 });
    const client = happyClient(fetchFn, store);

    await expect(
      client.sendUserOperation({
        target: TARGET,
        data: '0x',
        value: 100_001n,
        entityId: 'ent-1',
      })
    ).rejects.toMatchObject({ code: 'CAP_EXCEEDED' });
    expect(calls).toHaveLength(0);
  });

  it('refuses an expired key with SESSION_KEY_EXPIRED, before any RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store, { expiresAt: Date.now() - 1_000 });
    const client = happyClient(fetchFn, store);

    await expect(
      client.sendUserOperation({
        target: TARGET,
        data: '0x',
        value: 100_000n,
        entityId: 'ent-1',
      })
    ).rejects.toMatchObject({ code: 'SESSION_KEY_EXPIRED' });
    expect(calls).toHaveLength(0);
  });

  it('two concurrent sends with the same nonce: exactly one succeeds', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    await createKey(store);
    const client = happyClient(fetchFn, store, { getNonce: async () => 42n });

    const results = await Promise.allSettled([
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' }),
      client.sendUserOperation({ target: TARGET, data: '0x', entityId: 'ent-1' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (fulfilled[0]?.status === 'fulfilled') {
      expect(fulfilled[0].value.success).toBe(true);
      expect(fulfilled[0].value.nonce).toBe(42n);
    }
    if (rejected[0]?.status === 'rejected') {
      expect(rejected[0].reason).toMatchObject({ code: 'REPLAYED_NONCE' });
    }
    expect(
      calls.filter((c) => c.method === 'eth_sendUserOperation')
    ).toHaveLength(1);
  });

  // Red-team A1 regression: direct sends must BOOK spend, or the daily
  // cap validation is a snapshot that never moves and every send at the
  // limit passes.
  it('books daily spend on direct sends; the next send over the remaining cap is refused before RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store, {
      maxPerTxMicro: 1_000_000,
      dailyLimitMicro: 1_000_000,
    });
    const client = happyClient(fetchFn, store);

    await client.sendUserOperation({ target: TARGET, data: '0x', value: 400_000n, entityId: 'ent-1' });
    await client.sendUserOperation({ target: TARGET, data: '0x', value: 400_000n, entityId: 'ent-1' });
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(800_000);

    await expect(
      client.sendUserOperation({ target: TARGET, data: '0x', value: 400_000n, entityId: 'ent-1' })
    ).rejects.toBeInstanceOf(AccountAbstractionError);
    expect(
      calls.filter((c) => c.method === 'eth_sendUserOperation')
    ).toHaveLength(2);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(800_000);
  });

  it('releases the daily-cap reservation when submission fails, so a retry is legitimate', async () => {
    const { fetchFn } = mockBundler({ rpcErrorFor: 'eth_sendUserOperation' });
    const store = makeStore();
    const key = await createKey(store);
    const failing = happyClient(fetchFn, store);

    await expect(
      failing.sendUserOperation({ target: TARGET, data: '0x', value: 300_000n, entityId: 'ent-1' })
    ).rejects.toBeInstanceOf(AccountAbstractionError);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);

    const { fetchFn: goodFetch } = mockBundler();
    const retry = happyClient(goodFetch, store);
    await retry.sendUserOperation({ target: TARGET, data: '0x', value: 300_000n, entityId: 'ent-1' });
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(300_000);
  });
});

describe('executeTusd8Transfer — session-key enforcement', () => {
  it('records the spend exactly once on success', async () => {
    const { fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store);
    const client = happyClient(fetchFn, store);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 250_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(true);
    expect(result.userOpResult?.hash).toBe(USEROP_HASH);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(250_000);
  });

  it('refuses over the per-tx cap before any RPC and records nothing', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store, { maxPerTxMicro: 100_000 });
    const client = happyClient(fetchFn, store);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_001,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('CAP_EXCEEDED');
    expect(calls).toHaveLength(0);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
  });

  it('refuses over the remaining daily cap before any RPC', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store, {
      maxPerTxMicro: 1_000_000,
      dailyLimitMicro: 1_000_000,
    });
    await store.recordSpend(key.id, 900_000);
    const client = happyClient(fetchFn, store);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 200_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('CAP_EXCEEDED');
    expect(calls).toHaveLength(0);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(900_000);
  });

  it('refuses an expired key with SESSION_KEY_EXPIRED', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store, { expiresAt: Date.now() - 1_000 });
    const client = happyClient(fetchFn, store);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('SESSION_KEY_EXPIRED');
    expect(calls).toHaveLength(0);
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
  });

  it('refuses a revoked key with SESSION_KEY_REVOKED (not a bare not-found)', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store);
    await store.revokeSessionKey(key.id);
    const client = happyClient(fetchFn, store);

    const validation = await store.validateSessionKey(SIGNER, TARGET, 100_000, 'ent-1');
    expect(validation.allowed).toBe(false);
    expect(validation.code).toBe('SESSION_KEY_REVOKED');
    expect(
      validation.checks.find((c) => c.rule === 'Session Key Active')?.passed
    ).toBe(false);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('SESSION_KEY_REVOKED');
    expect(calls).toHaveLength(0);
  });

  it('releases the daily-cap reservation when the bundler refuses mid-flight', async () => {
    const { fetchFn } = mockBundler({
      rpcErrorFor: 'eth_estimateUserOperationGas',
    });
    const store = makeStore();
    const key = await createKey(store);
    const client = happyClient(fetchFn, store);

    const result = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(result.success).toBe(false);
    expect(result.code).toBe('BUNDLER_RPC_ERROR');
    // Reservation was made, then released: a refused submission must not
    // burn the robot's daily allowance.
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(0);
  });

  it('a replayed nonce via executeTusd8Transfer is refused and the spend released', async () => {
    const { calls, fetchFn } = mockBundler();
    const store = makeStore();
    const key = await createKey(store, { dailyLimitMicro: 5_000_000 });
    const client = happyClient(fetchFn, store, { getNonce: async () => 3n });

    const first = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(first.success).toBe(true);

    const second = await client.executeTusd8Transfer({
      to: TARGET,
      amountMicro: 100_000,
      entityId: 'ent-1',
    });
    expect(second.success).toBe(false);
    expect(second.code).toBe('REPLAYED_NONCE');
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(100_000);
    expect(
      calls.filter((c) => c.method === 'eth_sendUserOperation')
    ).toHaveLength(1);
  });
});

describe('SessionKeyStore.recordSpend — atomic cap enforcement', () => {
  it('throws CAP_EXCEEDED and records nothing when the daily cap would break', async () => {
    const store = makeStore();
    const key = await createKey(store, { dailyLimitMicro: 500_000 });
    await store.recordSpend(key.id, 400_000);
    await expect(store.recordSpend(key.id, 200_000)).rejects.toMatchObject({
      code: 'CAP_EXCEEDED',
    });
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(400_000);
  });

  it('throws SESSION_KEY_REVOKED when recording against a revoked key', async () => {
    const store = makeStore();
    const key = await createKey(store);
    await store.revokeSessionKey(key.id);
    await expect(store.recordSpend(key.id, 1)).rejects.toMatchObject({
      code: 'SESSION_KEY_REVOKED',
    });
  });

  it('releaseSpend refuses to release more than was recorded', async () => {
    const store = makeStore();
    const key = await createKey(store);
    await store.recordSpend(key.id, 100);
    await expect(store.releaseSpend(key.id, 101)).rejects.toMatchObject({
      code: 'INVALID_AMOUNT',
    });
    expect((await store.getSessionKey(key.id))?.dailySpentMicro).toBe(100);
  });
});
