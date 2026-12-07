/**
 * SafeProtocolAdapter tests (offline).
 *
 * Owner signatures are real: three well-known test accounts sign the
 * canonical SafeTx EIP-712 digest with viem, and the adapter counts them
 * the way the Safe contract would. Execution is exercised against a fake
 * kit handle — the adapter must refuse below threshold without ever
 * calling execute, and must only ever return a hash the kit returned.
 */
import { describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import {
  SafeProtocolAdapter,
  SafeProtocolError,
  assertCustodySafeConfig,
  buildSafeTxMessage,
  countValidOwnerSignatures,
  hashSafeTransaction,
  loadSafeProtocolKit,
  normalizeSafeSignature,
  safeTxDomain,
  validateRoleCall,
  validateSafePolicyConfig,
  SAFE_TX_TYPES,
  type SafeKitHandle,
  type SafePolicyConfig,
  type SafeTxMessage,
} from '../../src/payments/safe-protocol.js';

const OWNER_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706767c6168e20a0d4e9a8e7d7e2b8a2f2',
] as const;
const owners = OWNER_KEYS.map((k) => privateKeyToAccount(k as Hex));
const outsider = privateKeyToAccount(generatePrivateKey());

const SAFE_ADDRESS = '0x30000000000000000000000000000000000000aa';
const TARGET = '0x40000000000000000000000000000000000000bb' as `0x${string}`;
const CHAIN_ID = 84532;

const CONFIG: SafePolicyConfig = {
  safeAddress: SAFE_ADDRESS,
  chainId: CHAIN_ID,
  owners: owners.map((o) => o.address),
  threshold: 2,
};

const TX: SafeTxMessage = buildSafeTxMessage({
  to: TARGET,
  value: 123n,
  data: '0xdeadbeef',
  nonce: 9n,
});

async function signTx(
  account: ReturnType<typeof privateKeyToAccount>,
  tx: SafeTxMessage = TX,
  config: SafePolicyConfig = CONFIG
): Promise<string> {
  return account.signTypedData({
    domain: safeTxDomain(config),
    types: SAFE_TX_TYPES,
    primaryType: 'SafeTx',
    message: tx,
  });
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SafeProtocolError);
    return (err as SafeProtocolError).code;
  }
  throw new Error('expected function to throw');
}

async function errorCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SafeProtocolError);
    return (err as SafeProtocolError).code;
  }
  throw new Error('expected function to throw');
}

function fakeKit(overrides: Partial<SafeKitHandle> = {}): SafeKitHandle {
  return {
    getAddress: async () => SAFE_ADDRESS,
    getOwners: async () => owners.map((o) => o.address),
    getThreshold: async () => 2,
    createTransaction: vi.fn(async () => ({ sentinel: 'derived-kit-tx' })),
    signTransaction: async (tx) => tx,
    executeTransaction: vi.fn(async () => ({ hash: `0x${'cd'.repeat(32)}` })),
    ...overrides,
  };
}

describe('validateSafePolicyConfig / assertCustodySafeConfig', () => {
  it('normalizes a valid 2-of-3 config', () => {
    const normalized = validateSafePolicyConfig(CONFIG);
    expect(normalized.threshold).toBe(2);
    expect(normalized.owners).toHaveLength(3);
    expect(normalized.safeAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(() => assertCustodySafeConfig(CONFIG)).not.toThrow();
  });

  it('rejects duplicate owners differing only by case', () => {
    const dup = owners[0]!.address.toLowerCase();
    const code = errorCode(() =>
      validateSafePolicyConfig({ ...CONFIG, owners: [dup, owners[0]!.address, owners[1]!.address] })
    );
    expect(code).toBe('SAFE_POLICY_INVALID');
  });

  it('rejects threshold 0 and threshold above the owner count', () => {
    expect(errorCode(() => validateSafePolicyConfig({ ...CONFIG, threshold: 0 }))).toBe(
      'SAFE_POLICY_INVALID'
    );
    expect(errorCode(() => validateSafePolicyConfig({ ...CONFIG, threshold: 4 }))).toBe(
      'SAFE_POLICY_INVALID'
    );
  });

  it('assertCustodySafeConfig rejects 2-of-2 and 3-of-3', () => {
    expect(
      errorCode(() =>
        assertCustodySafeConfig({ ...CONFIG, owners: CONFIG.owners.slice(0, 2) })
      )
    ).toBe('SAFE_POLICY_INVALID');
    expect(errorCode(() => assertCustodySafeConfig({ ...CONFIG, threshold: 3 }))).toBe(
      'SAFE_POLICY_INVALID'
    );
  });
});

describe('SafeTx digest + signature counting', () => {
  it('hash is deterministic and bound to chain, Safe and nonce', () => {
    const hash = hashSafeTransaction(CONFIG, TX);
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hashSafeTransaction(CONFIG, TX)).toBe(hash);
    expect(hashSafeTransaction({ ...CONFIG, chainId: CHAIN_ID + 1 }, TX)).not.toBe(hash);
    expect(
      hashSafeTransaction(CONFIG, buildSafeTxMessage({ to: TARGET, nonce: 10n }))
    ).not.toBe(hash);
  });

  it('counts two distinct owners as threshold-met', async () => {
    const signatures = [
      { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
      { signer: owners[1]!.address, signature: await signTx(owners[1]!) },
    ];
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures,
    });
    expect(verdict.validCount).toBe(2);
    expect(verdict.thresholdMet).toBe(true);
    expect(new Set(verdict.validSigners)).toEqual(
      new Set([owners[0]!.address.toLowerCase(), owners[1]!.address.toLowerCase()])
    );
  });

  it('one owner is below the 2-of-3 threshold', async () => {
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [{ signer: owners[0]!.address, signature: await signTx(owners[0]!) }],
    });
    expect(verdict.validCount).toBe(1);
    expect(verdict.thresholdMet).toBe(false);
  });

  it('a valid signature from a non-owner does not count', async () => {
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [
        { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
        { signer: outsider.address, signature: await signTx(outsider) },
      ],
    });
    expect(verdict.validCount).toBe(1);
    expect(verdict.counted.find((c) => c.signer === outsider.address)?.reason).toBe(
      'not an owner'
    );
  });

  it('the same owner twice counts once', async () => {
    const sig = await signTx(owners[0]!);
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [
        { signer: owners[0]!.address, signature: sig },
        { signer: owners[0]!.address, signature: sig },
      ],
    });
    expect(verdict.validCount).toBe(1);
    expect(verdict.counted[1]?.reason).toBe('duplicate signer');
  });

  it('a signature over a different transaction does not count', async () => {
    const otherTx = buildSafeTxMessage({ to: TARGET, value: 999n, nonce: 9n });
    const foreign = await signTx(owners[1]!, otherTx);
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [
        { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
        { signer: owners[1]!.address, signature: foreign },
      ],
    });
    expect(verdict.validCount).toBe(1);
    expect(verdict.thresholdMet).toBe(false);
  });

  it('accepts eth_sign-style v=31/32 signatures after normalization', async () => {
    const raw = await signTx(owners[0]!); // v is 27 or 28
    const v = Number.parseInt(raw.slice(-2), 16);
    const ethSignV = (v - 27 + 31).toString(16).padStart(2, '0');
    const ethSignSig = `${raw.slice(0, -2)}${ethSignV}`;
    expect(normalizeSafeSignature(ethSignSig)).toBe(raw);

    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [{ signer: owners[0]!.address, signature: ethSignSig }],
    });
    expect(verdict.validCount).toBe(1);
  });

  it('malformed signatures are invalid, never a throw', async () => {
    const verdict = await countValidOwnerSignatures({
      ...CONFIG,
      tx: TX,
      signatures: [{ signer: owners[0]!.address, signature: '0x1234' }],
    });
    expect(verdict.validCount).toBe(0);
    expect(() => normalizeSafeSignature('0x1234')).toThrow(SafeProtocolError);
  });
});

describe('SafeProtocolAdapter execution gate', () => {
  it('refuses below threshold and never calls create or execute', async () => {
    const kit = fakeKit();
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    const code = await errorCodeAsync(async () =>
      adapter.executeIfThresholdMet({
        safeTx: TX,
        signatures: [
          { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
        ],
      })
    );
    expect(code).toBe('SAFE_THRESHOLD_NOT_MET');
    expect(kit.createTransaction).not.toHaveBeenCalled();
    expect(kit.executeTransaction).not.toHaveBeenCalled();
  });

  it('executes at threshold and returns the kit-returned hash', async () => {
    const kit = fakeKit();
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    const result = await adapter.executeIfThresholdMet({
      safeTx: TX,
      signatures: [
        { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
        { signer: owners[2]!.address, signature: await signTx(owners[2]!) },
      ],
    });
    // The executed transaction is DERIVED from the signed safeTx:
    // createTransaction receives exactly TX's to/value/data/operation
    // and signed gas/nonce options, and execute runs what create made.
    expect(kit.createTransaction).toHaveBeenCalledWith({
      transactions: [
        { to: TX.to, value: TX.value.toString(), data: TX.data, operation: TX.operation },
      ],
      options: {
        safeTxGas: TX.safeTxGas.toString(),
        baseGas: TX.baseGas.toString(),
        gasPrice: TX.gasPrice.toString(),
        gasToken: TX.gasToken,
        refundReceiver: TX.refundReceiver,
        nonce: TX.nonce.toString(),
      },
    });
    expect(kit.executeTransaction).toHaveBeenCalledWith({ sentinel: 'derived-kit-tx' });
    expect(result.hash).toBe(`0x${'cd'.repeat(32)}`);
    expect(result.validSigners).toHaveLength(2);
  });

  it('refuses a caller-supplied unrelated kitTransaction and executes nothing', async () => {
    const kit = fakeKit();
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    const code = await errorCodeAsync(async () =>
      adapter.executeIfThresholdMet({
        safeTx: TX,
        signatures: [
          { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
          { signer: owners[1]!.address, signature: await signTx(owners[1]!) },
        ],
        kitTransaction: { sentinel: 'unrelated-tx' },
      })
    );
    expect(code).toBe('SAFE_POLICY_INVALID');
    expect(kit.createTransaction).not.toHaveBeenCalled();
    expect(kit.executeTransaction).not.toHaveBeenCalled();
  });

  it('refuses a malformed hash from the kit instead of returning it', async () => {
    const kit = fakeKit({ executeTransaction: async () => ({ hash: 'junk' }) });
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    const code = await errorCodeAsync(async () =>
      adapter.executeIfThresholdMet({
        safeTx: TX,
        signatures: [
          { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
          { signer: owners[1]!.address, signature: await signTx(owners[1]!) },
        ],
      })
    );
    expect(code).toBe('SAFE_RPC_ERROR');
  });

  it('getOnChainPolicy refuses when on-chain owners/threshold differ from config', async () => {
    const kit = fakeKit({
      getOwners: async () => [owners[0]!.address, owners[1]!.address, outsider.address],
    });
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    expect(await errorCodeAsync(() => adapter.getOnChainPolicy())).toBe(
      'SAFE_POLICY_INVALID'
    );

    const matching = new SafeProtocolAdapter({ ...CONFIG, kit: fakeKit() });
    const policy = await matching.getOnChainPolicy();
    expect(policy.threshold).toBe(2);
    expect(policy.owners).toHaveLength(3);
  });

  it('refuses when the kit address differs from config.safeAddress (policy read and execution)', async () => {
    const wrongSafe = '0x90000000000000000000000000000000000000cc';
    const kit = fakeKit({ getAddress: async () => wrongSafe });
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });

    expect(await errorCodeAsync(() => adapter.getOnChainPolicy())).toBe(
      'SAFE_POLICY_INVALID'
    );

    const code = await errorCodeAsync(async () =>
      adapter.executeIfThresholdMet({
        safeTx: TX,
        signatures: [
          { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
          { signer: owners[1]!.address, signature: await signTx(owners[1]!) },
        ],
      })
    );
    expect(code).toBe('SAFE_POLICY_INVALID');
    expect(kit.createTransaction).not.toHaveBeenCalled();
    expect(kit.executeTransaction).not.toHaveBeenCalled();
  });

  it('accepts a kit address that matches config only by case', async () => {
    const kit = fakeKit({ getAddress: async () => SAFE_ADDRESS.toUpperCase().replace('0X', '0x') });
    const adapter = new SafeProtocolAdapter({ ...CONFIG, kit });
    const policy = await adapter.getOnChainPolicy();
    expect(policy.address.toLowerCase()).toBe(SAFE_ADDRESS.toLowerCase());
  });

  it('without kit or rpcUrl, on-chain access is SAFE_UNCONFIGURED (offline checks still work)', async () => {
    const adapter = new SafeProtocolAdapter(CONFIG);
    expect(await errorCodeAsync(() => adapter.getOnChainPolicy())).toBe(
      'SAFE_UNCONFIGURED'
    );
    const verdict = await adapter.countSignatures(TX, [
      { signer: owners[0]!.address, signature: await signTx(owners[0]!) },
      { signer: owners[1]!.address, signature: await signTx(owners[1]!) },
    ]);
    expect(verdict.thresholdMet).toBe(true);
  });

  it('loadSafeProtocolKit fails closed without rpcUrl/safeAddress (no guessing)', async () => {
    expect(await errorCodeAsync(() => loadSafeProtocolKit({}))).toBe('SAFE_UNCONFIGURED');
    expect(
      await errorCodeAsync(() => loadSafeProtocolKit({ rpcUrl: 'http://127.0.0.1:1' }))
    ).toBe('SAFE_UNCONFIGURED');
  });
});

describe('Zodiac role scopes', () => {
  const scopes = [
    { target: TARGET, selector: '0xdeadbeef', maxValue: 100n },
    { target: '0x5000000000000000000000000000000000000005', maxValue: 0n },
  ];

  it('allows a call inside a scope', () => {
    const verdict = validateRoleCall(scopes, {
      to: TARGET.toLowerCase(),
      data: '0xdeadbeefcafe',
      value: 100n,
    });
    expect(verdict.allowed).toBe(true);
    expect(verdict.matchedScopeIndex).toBe(0);
  });

  it('denies wrong selector, over-value, and unknown target', () => {
    expect(
      validateRoleCall(scopes, { to: TARGET, data: '0xbadc0ffe', value: 0n }).allowed
    ).toBe(false);
    expect(
      validateRoleCall(scopes, { to: TARGET, data: '0xdeadbeef', value: 101n }).allowed
    ).toBe(false);
    expect(
      validateRoleCall(scopes, {
        to: '0x6000000000000000000000000000000000000006',
        data: '0xdeadbeef',
        value: 0n,
      }).allowed
    ).toBe(false);
  });

  it('denies everything when no scopes are configured', () => {
    const verdict = validateRoleCall([], { to: TARGET, data: '0xdeadbeef', value: 0n });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/no role scopes/);
  });

  it('a scope without selector permits any calldata to that target', () => {
    const verdict = validateRoleCall(scopes, {
      to: '0x5000000000000000000000000000000000000005',
      data: '0xaabbccdd',
      value: 0n,
    });
    expect(verdict.allowed).toBe(true);
  });
});
