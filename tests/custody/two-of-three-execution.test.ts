/**
 * Custody execution submits through the Safe adapter — never a fabricated hash.
 *
 * An approved 2-of-3 proposal carries custody Approval signatures (escrow-bound
 * EIP-712), which are NOT SafeTx signatures. Execution therefore requires the
 * SafeTx + owner SafeTx signatures as explicit input, goes through the real
 * SafeProtocolAdapter exactly once, and returns only the hash its kit returns.
 * Unconfigured custody refuses with a typed CustodyExecutionError and leaves
 * the proposal `approved`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { privateKeyToAccount, signTypedData, type Hex, type TypedData } from 'viem/accounts';
import { LitMPCClient } from '../../src/mpc/lit-client.js';
import {
  CustodyExecutionError,
  SESSION_KEY_TRUST_ASSUMPTION,
  TwoOfThreeCustody,
  type CustodySafeExecutor,
} from '../../src/custody/two-of-three.js';
import {
  SafeProtocolAdapter,
  SafeProtocolError,
  buildSafeTxMessage,
  safeTxDomain,
  SAFE_TX_TYPES,
  type SafeKitHandle,
  type SafeTxMessage,
} from '../../src/payments/safe-protocol.js';

const OWNER_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706767c6168e20a0d4e9a8e7d7e2b8a2f2',
] as const;
const owners = OWNER_KEYS.map((k) => privateKeyToAccount(k as Hex));

const SAFE_ADDRESS = '0x30000000000000000000000000000000000000aa';
const KIT_HASH = `0x${'cd'.repeat(32)}` as const;

const APPROVAL_TYPES = {
  Approval: [
    { name: 'chainId', type: 'uint256' },
    { name: 'escrow', type: 'address' },
    { name: 'entityId', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

const signers = [
  { id: 's1', name: 'Sponsor', role: 'sponsoring_member' as const, walletAddress: owners[0]!.address, publicKey: '' },
  { id: 's2', name: 'Third Party', role: 'trusted_third_party' as const, walletAddress: owners[1]!.address, publicKey: '' },
  { id: 's3', name: 'Backup', role: 'backup_guardian' as const, walletAddress: owners[2]!.address, publicKey: '' },
];

async function signApproval(privateKey: Hex, proposal: { approvalDomain: unknown; approval: unknown }): Promise<string> {
  return (await signTypedData({
    privateKey,
    domain: proposal.approvalDomain as never,
    types: APPROVAL_TYPES as unknown as TypedData,
    primaryType: 'Approval',
    message: proposal.approval as never,
  } as never)) as string;
}

function custodyWith(executor?: CustodySafeExecutor): TwoOfThreeCustody {
  return new TwoOfThreeCustody(new LitMPCClient(), undefined, { safeExecutor: executor });
}

/** An approved kill-switch proposal (2 custody Approval signatures). */
async function approvedProposal(custody: TwoOfThreeCustody) {
  await custody.createPolicy({ entityId: 'ent-exec-test', signers });
  const proposal = await custody.proposeAction({
    entityId: 'ent-exec-test',
    action: 'kill_switch_toggle',
    payload: { killSwitchActive: true },
    proposedBy: owners[0]!.address,
  });
  await custody.signProposal({
    proposalId: proposal.id,
    signerId: 's1',
    signerWalletAddress: owners[0]!.address,
    signature: await signApproval(OWNER_KEYS[0], proposal),
  });
  await custody.signProposal({
    proposalId: proposal.id,
    signerId: 's2',
    signerWalletAddress: owners[1]!.address,
    signature: await signApproval(OWNER_KEYS[1], proposal),
  });
  return proposal;
}

type AnyProposal = Awaited<ReturnType<typeof approvedProposal>>;

function safeTxFor(proposal: AnyProposal): SafeTxMessage {
  return buildSafeTxMessage({
    to: proposal.approval.escrow,
    value: 0n,
    data: '0x',
    nonce: 7n,
  });
}

async function signSafeTx(ownerIndex: number, proposal: AnyProposal): Promise<{ signer: string; signature: string }> {
  const tx = safeTxFor(proposal);
  const signature = await owners[ownerIndex]!.signTypedData({
    domain: safeTxDomain({ chainId: proposal.approval.chainId, safeAddress: SAFE_ADDRESS }),
    types: SAFE_TX_TYPES,
    primaryType: 'SafeTx',
    message: tx,
  });
  return { signer: owners[ownerIndex]!.address, signature };
}

function fakeKit(): SafeKitHandle {
  return {
    getAddress: async () => SAFE_ADDRESS,
    getOwners: async () => owners.map((o) => o.address),
    getThreshold: async () => 2,
    createTransaction: vi.fn(async () => ({ sentinel: 'derived-kit-tx' })),
    signTransaction: async (tx) => tx,
    executeTransaction: vi.fn(async () => ({ hash: KIT_HASH })),
  };
}

describe('TwoOfThreeCustody.executeProposal — Safe adapter execution', () => {
  it('with a configured adapter, returns the adapter hash and calls it exactly once', async () => {
    const kit = fakeKit();
    const adapter = new SafeProtocolAdapter({
      safeAddress: SAFE_ADDRESS,
      chainId: 44005,
      owners: owners.map((o) => o.address),
      threshold: 2,
      kit,
    });
    const executeSpy = vi.spyOn(adapter, 'executeIfThresholdMet');

    const custody = custodyWith(adapter);
    const proposal = await approvedProposal(custody);

    const result = await custody.executeProposal(proposal.id, {
      safeTx: safeTxFor(proposal),
      signatures: [await signSafeTx(0, proposal), await signSafeTx(1, proposal)],
    });

    expect(result).toEqual({ executed: true, txHash: KIT_HASH });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(kit.executeTransaction).toHaveBeenCalledTimes(1);
    const stored = await custody.getProposal(proposal.id);
    expect(stored?.status).toBe('executed');
    expect(stored?.executionResult?.txHash).toBe(KIT_HASH);

    // A second execution is a no-op refusal, not a second adapter call.
    const again = await custody.executeProposal(proposal.id, {
      safeTx: safeTxFor(proposal),
      signatures: [await signSafeTx(0, proposal), await signSafeTx(1, proposal)],
    });
    expect(again.executed).toBe(false);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(kit.executeTransaction).toHaveBeenCalledTimes(1);
  });

  it('unconfigured custody refuses with a typed error and no fabricated hash', async () => {
    const custody = custodyWith(undefined);
    const proposal = await approvedProposal(custody);

    const err = await custody.executeProposal(proposal.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustodyExecutionError);
    expect((err as CustodyExecutionError).code).toBe('CUSTODY_SAFE_UNCONFIGURED');
    expect((err as Error).message).toMatch(/refusing to fabricate/);

    const stored = await custody.getProposal(proposal.id);
    expect(stored?.status).toBe('approved');
    expect(stored?.executionResult).toBeUndefined();
  });

  it('configured adapter without a SafeTx refuses typed, before any adapter call', async () => {
    const executor: CustodySafeExecutor = {
      executeIfThresholdMet: vi.fn(async () => {
        throw new Error('must not be called');
      }),
    };
    const custody = custodyWith(executor);
    const proposal = await approvedProposal(custody);

    const err = await custody.executeProposal(proposal.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustodyExecutionError);
    expect((err as CustodyExecutionError).code).toBe('CUSTODY_SAFE_EXECUTION_INPUT_REQUIRED');
    expect(executor.executeIfThresholdMet).not.toHaveBeenCalled();
    expect((await custody.getProposal(proposal.id))?.status).toBe('approved');
  });

  it('an unconfigured SafeProtocolAdapter (no kit, no rpcUrl) refuses SAFE_UNCONFIGURED through custody', async () => {
    const adapter = new SafeProtocolAdapter({
      safeAddress: SAFE_ADDRESS,
      chainId: 44005,
      owners: owners.map((o) => o.address),
      threshold: 2,
    });
    const custody = custodyWith(adapter);
    const proposal = await approvedProposal(custody);

    const err = await custody
      .executeProposal(proposal.id, {
        safeTx: safeTxFor(proposal),
        signatures: [await signSafeTx(0, proposal), await signSafeTx(1, proposal)],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SafeProtocolError);
    expect((err as SafeProtocolError).code).toBe('SAFE_UNCONFIGURED');
    expect((await custody.getProposal(proposal.id))?.status).toBe('approved');
  });

  it('below the Safe threshold the adapter refuses and the kit never executes', async () => {
    const kit = fakeKit();
    const adapter = new SafeProtocolAdapter({
      safeAddress: SAFE_ADDRESS,
      chainId: 44005,
      owners: owners.map((o) => o.address),
      threshold: 2,
      kit,
    });
    const custody = custodyWith(adapter);
    const proposal = await approvedProposal(custody);

    // Custody Approval threshold is met (2 approvals), but only one owner
    // signed the SafeTx — the adapter's recount is authoritative.
    const err = await custody
      .executeProposal(proposal.id, {
        safeTx: safeTxFor(proposal),
        signatures: [await signSafeTx(0, proposal)],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SafeProtocolError);
    expect((err as SafeProtocolError).code).toBe('SAFE_THRESHOLD_NOT_MET');
    expect(kit.executeTransaction).not.toHaveBeenCalled();
    expect((await custody.getProposal(proposal.id))?.status).toBe('approved');
  });
});

describe('session-key trust assumption is stated, not implied away', () => {
  it('the exported constant says caps are off-chain only', () => {
    expect(SESSION_KEY_TRUST_ASSUMPTION).toContain('off-chain only');
    expect(SESSION_KEY_TRUST_ASSUMPTION).toMatch(/future step/);
  });

  it('the session-keys guide carries the same statement', () => {
    const guide = readFileSync(
      fileURLToPath(new URL('../../docs/guides/session-keys.md', import.meta.url)),
      'utf8'
    );
    expect(guide).toContain('off-chain only');
    expect(guide).toMatch(/validateUserOp.*future step|future step/);
  });
});
