/**
 * A4.1f — custody policies, proposals and approval nonces are shared by every
 * daemon.
 *
 * All three lived in process memory: a policy created on one daemon was unknown
 * to the next, a proposal raised on one could not be signed or executed on
 * another, and two daemons each starting their nonce counter at zero could emit
 * two approvals carrying the same Approval.nonce. The tables are now the source
 * of truth and the nonce is one atomic allocation.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount, signTypedData, type Hex, type TypedData } from 'viem/accounts';
import { TwoOfThreeCustody, type CustodySafeExecutor } from '../../src/custody/two-of-three.js';
import { LitMPCClient } from '../../src/mpc/lit-client.js';
import { buildSafeTxMessage } from '../../src/payments/safe-protocol.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const pool = durable ? new Pool({ connectionString: url }) : null;

const sponsorPrivateKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const thirdPartyPrivateKey = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const sponsor = privateKeyToAccount(sponsorPrivateKey);
const thirdParty = privateKeyToAccount(thirdPartyPrivateKey);

const signers = [
  { id: 's1', name: 'Sponsor', role: 'sponsoring_member' as const, walletAddress: sponsor.address, publicKey: '' },
  { id: 's2', name: 'Third Party', role: 'trusted_third_party' as const, walletAddress: thirdParty.address, publicKey: '' },
  {
    id: 's3',
    name: 'Backup',
    role: 'backup_guardian' as const,
    walletAddress: '0x00000000000000000000000000000000000000d3' as `0x${string}`,
    publicKey: '',
  },
];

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

async function signAs(privateKey: Hex, proposal: { approvalDomain: unknown; approval: unknown }): Promise<string> {
  return (await signTypedData({
    privateKey,
    domain: proposal.approvalDomain as any,
    types: APPROVAL_TYPES as unknown as TypedData,
    primaryType: 'Approval',
    message: proposal.approval as any,
  } as any)) as string;
}

function daemon(safeExecutor?: CustodySafeExecutor): TwoOfThreeCustody {
  return new TwoOfThreeCustody(new LitMPCClient(), undefined, { safeExecutor });
}

describe.skipIf(!durable)('A4.1f — custody state is shared by every daemon', () => {
  beforeEach(async () => {
    const path = fileURLToPath(new URL('../../src/db/migrations/014_multisig.sql', import.meta.url));
    await pool!.query(readFileSync(path, 'utf8'));
    await pool!.query('TRUNCATE multisig_proposals, multisig_policies, multisig_approval_nonces');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('creates a policy on one daemon and proposes against it on another', async () => {
    const alpha = daemon();
    const beta = daemon();

    const policy = await alpha.createPolicy({ entityId: 'ent-shared', signers });
    const seen = await beta.getPolicyByEntity('ent-shared');
    expect(seen?.id).toBe(policy.id);

    const proposal = await beta.proposeAction({
      entityId: 'ent-shared',
      action: 'kill_switch_toggle',
      payload: { reason: 'shared-state' },
      proposedBy: sponsor.address,
    });
    expect(proposal.policyId).toBe(policy.id);
  });

  it('signs on one daemon a proposal another daemon raised', async () => {
    const alpha = daemon();
    const beta = daemon();
    await alpha.createPolicy({ entityId: 'ent-sign', signers });

    const proposal = await alpha.proposeAction({
      entityId: 'ent-sign',
      action: 'kill_switch_toggle',
      payload: { reason: 'cross-daemon' },
      proposedBy: sponsor.address,
    });

    const result = await beta.signProposal({
      proposalId: proposal.id,
      signerId: 's1',
      signerWalletAddress: sponsor.address,
      signature: await signAs(sponsorPrivateKey, proposal),
    });
    expect(result.accepted).toBe(true);

    const stored = await alpha.getProposal(proposal.id);
    expect(stored?.signatures.size).toBe(1);
  });

  it('counts a signer once even when two daemons record it at once', async () => {
    const alpha = daemon();
    const beta = daemon();
    await alpha.createPolicy({ entityId: 'ent-race', signers });

    const proposal = await alpha.proposeAction({
      entityId: 'ent-race',
      action: 'kill_switch_toggle',
      payload: { reason: 'race' },
      proposedBy: sponsor.address,
    });
    const signature = await signAs(sponsorPrivateKey, proposal);

    const results = await Promise.allSettled([
      alpha.signProposal({ proposalId: proposal.id, signerId: 's1', signerWalletAddress: sponsor.address, signature }),
      beta.signProposal({ proposalId: proposal.id, signerId: 's1', signerWalletAddress: sponsor.address, signature }),
    ]);

    const accepted = results.filter((r) => r.status === 'fulfilled').length;
    expect(accepted).toBe(1);
    expect((await alpha.getProposal(proposal.id))?.signatures.size).toBe(1);
  });

  it('allocates a distinct nonce to each daemon and refuses a reused one', async () => {
    const alpha = daemon();
    const beta = daemon();
    await alpha.createPolicy({ entityId: 'ent-nonce', signers });

    const first = await alpha.proposeAction({
      entityId: 'ent-nonce',
      action: 'kill_switch_toggle',
      payload: { seq: 1 },
      proposedBy: sponsor.address,
    });
    const second = await beta.proposeAction({
      entityId: 'ent-nonce',
      action: 'kill_switch_toggle',
      payload: { seq: 2 },
      proposedBy: sponsor.address,
    });

    expect(first.approval.nonce).not.toBe(second.approval.nonce);

    // The database, not just the allocator, refuses a proposal that reuses a
    // nonce: this is what a second daemon starting its own counter at zero did.
    await expect(
      pool!.query(
        `INSERT INTO multisig_proposals
           (id, policy_id, entity_id, action, payload, proposed_by, proposed_at, expires_at,
            approval_domain, approval, nonce, mpc_operation_id, signatures, status)
         SELECT $1, policy_id, entity_id, action, payload, proposed_by, proposed_at, expires_at,
                approval_domain, approval, nonce, mpc_operation_id, '{}'::jsonb, status
           FROM multisig_proposals WHERE id = $2`,
        [`${second.id}-replay`, second.id]
      )
    ).rejects.toThrow(/multisig_proposals_entity_id_nonce_key|duplicate key/);
  });

  it('executes on one daemon a proposal approved and raised on others', async () => {
    // Execution submits through the Safe executor exactly once; unconfigured
    // custody refuses instead of fabricating a hash (see custody tests).
    const executorHash = `0x${'ab'.repeat(32)}` as const;
    const executor: CustodySafeExecutor = {
      executeIfThresholdMet: async () => ({ hash: executorHash, validSigners: [] }),
    };
    const alpha = daemon(executor);
    const beta = daemon();
    const gamma = daemon();
    await alpha.createPolicy({ entityId: 'ent-exec', signers });

    const proposal = await beta.proposeAction({
      entityId: 'ent-exec',
      action: 'kill_switch_toggle',
      payload: { reason: 'execute-elsewhere' },
      proposedBy: sponsor.address,
    });

    await gamma.signProposal({
      proposalId: proposal.id,
      signerId: 's1',
      signerWalletAddress: sponsor.address,
      signature: await signAs(sponsorPrivateKey, proposal),
    });
    await gamma.signProposal({
      proposalId: proposal.id,
      signerId: 's2',
      signerWalletAddress: thirdParty.address,
      signature: await signAs(thirdPartyPrivateKey, proposal),
    });

    const pending = await alpha.listPendingProposals('ent-exec');
    expect(pending.length).toBe(0);

    const executed = await alpha.executeProposal(proposal.id, {
      safeTx: buildSafeTxMessage({
        to: proposal.approval.escrow,
        value: 0n,
        data: '0x',
        nonce: 1n,
      }),
      signatures: [{ signer: sponsor.address, signature: `0x${'00'.repeat(65)}` }],
    });
    expect(executed.executed).toBe(true);
    expect(executed.txHash).toBe(executorHash);
    expect((await beta.getProposal(proposal.id))?.status).toBe('executed');
  });
});
