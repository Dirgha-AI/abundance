/**
 * Two-of-Three Multisig Custody for Abundance Protocol 2.0.
 *
 * Protects the sponsoring member's Kill Switch and wind-down beneficiary
 * with a 2-of-3 threshold signer (Turnkey, Fireblocks, or Lit Protocol).
 *
 * Three signers:
 *   1. Sponsoring Member (entity owner)
 *   2. Trusted Third Party (e.g., registered agent, law firm)
 *   3. Backup Guardian (e.g., hardware key, secondary entity)
 *
 * Any 2 of 3 can authorize:
 *   - Emergency Kill Switch toggle
 *   - Wind-Down Beneficiary change
 *   - Session key rotation for treasury
 */

import { LitMPCClient, MPCOperationType } from '../mpc/lit-client.js';
import { createHash } from 'crypto';
import { isAddress, verifyTypedData, type Hex, type TypedData } from 'viem';
import { CHAINS, DEFAULT_CHAIN_KEY, type ChainConfig } from '../config/chains.js';

export type MultisigSigner = {
  id: string;
  name: string;
  role: 'sponsoring_member' | 'trusted_third_party' | 'backup_guardian';
  walletAddress: `0x${string}`;
  publicKey: string; // hex-encoded public key for signature verification
};

export type MultisigPolicy = {
  id: string;
  entityId: string;
  signers: MultisigSigner[];
  threshold: number; // minimum signatures required (2 for 2-of-3)
  total: number;     // total signers (3)
  protectedActions: string[]; // e.g., ['kill_switch_toggle', 'wind_down_beneficiary_change']
  createdAt: number;
  active: boolean;
};

export type MultisigApprovalDomain = {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: `0x${string}`;
};

/** EIP-712 typed Approval struct every signer signs (A0.4). */
export type MultisigApprovalMessage = {
  chainId: number;
  escrow: `0x${string}`;
  entityId: string;
  action: string;
  nonce: number;
  deadline: number;
};

export const MULTISIG_APPROVAL_TYPES: TypedData = {
  Approval: [
    { name: 'chainId', type: 'uint256' },
    { name: 'escrow', type: 'address' },
    { name: 'entityId', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export type MultisigProposal = {
  id: string;
  policyId: string;
  entityId: string;
  action: 'kill_switch_toggle' | 'wind_down_beneficiary_change' | 'session_key_rotate';
  payload: Record<string, unknown>;
  proposedBy: string;
  proposedAt: number;
  expiresAt: number;
  signatures: Map<string, { signerId: string; signature: string; signedAt: number }>;
  /** EIP-712 domain binding signatures to this chain and escrow deployment. */
  approvalDomain: MultisigApprovalDomain;
  /** The typed Approval message signers sign. */
  approval: MultisigApprovalMessage;
  /** Underlying MPC operation collecting threshold signature shares. */
  mpcOperationId: string;
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'expired';
  executionResult?: { success: boolean; txHash?: string; reason?: string };
};

/** EIP-712 domain name and version for custody approvals. */
export const CUSTODY_DOMAIN_NAME = 'Abundance 2-of-3 Custody';
export const CUSTODY_DOMAIN_VERSION = '1';

/**
 * The chain a proposal binds to when the caller names none: the settlement
 * chain if its escrow is deployed, otherwise the escrow-bearing chain. The
 * guard in resolveCustodyTarget still refuses a chain without an escrow.
 */
function defaultCustodyChain(): ChainConfig | undefined {
  const settlement = CHAINS[DEFAULT_CHAIN_KEY];
  if (settlement?.escrow) return settlement;
  return Object.values(CHAINS).find((c) => c.escrow && isAddress(c.escrow)) ?? settlement;
}

/**
 * Resolve the chain id and escrow contract a proposal's approvals bind to.
 * The chain registry is the only source of truth: a chain without a deployed
 * escrow cannot host custody operations, and the escrow address is the EIP-712
 * verifying contract, so a signature for another deployment cannot be replayed.
 */
export function resolveCustodyTarget(input?: {
  chainId?: number;
  escrow?: `0x${string}`;
}): { chainId: number; escrow: `0x${string}` } {
  const requestedChainId = input?.chainId;
  const chain =
    requestedChainId === undefined
      ? defaultCustodyChain()
      : Object.values(CHAINS).find((c) => c.chainId === requestedChainId);

  if (!chain) {
    throw new Error(`Unknown custody chain id: ${requestedChainId}`);
  }

  const escrow = input?.escrow ?? chain.escrow;
  if (!escrow || !isAddress(escrow)) {
    throw new Error(
      `No escrow contract configured for chain ${chain.chainId} (${chain.key}); ` +
        'deploy the escrow and record it in src/config/chains.ts'
    );
  }

  return { chainId: chain.chainId, escrow };
}

/** Typed-data payload (domain, types, message) a signer hands to their wallet. */
export function custodyApprovalTypedData(proposal: {
  approvalDomain: MultisigApprovalDomain;
  approval: MultisigApprovalMessage;
}) {
  return {
    domain: proposal.approvalDomain,
    types: MULTISIG_APPROVAL_TYPES,
    primaryType: 'Approval' as const,
    message: proposal.approval,
  };
}

/**
 * TwoOfThreeCustody manages 2-of-3 multisig policies for high-value
 * treasury operations. It integrates with LitMPCClient for threshold
 * signature collection.
 */
export class TwoOfThreeCustody {
  private readonly mpcClient: LitMPCClient;

  // In-memory stores (PostgreSQL in production)
  private policies = new Map<string, MultisigPolicy>();
  private proposals = new Map<string, MultisigProposal>();
  private policyByEntity = new Map<string, string>(); // entityId -> policyId
  private nonces = new Map<string, number>(); // entityId -> next Approval.nonce

  constructor(mpcClient: LitMPCClient) {
    this.mpcClient = mpcClient;
  }

  /**
   * Create a new 2-of-3 multisig policy for an entity.
   * The sponsoring member designates two additional signers.
   */
  createPolicy(input: {
    entityId: string;
    signers: MultisigSigner[];
    protectedActions?: string[];
  }): MultisigPolicy {
    if (input.signers.length !== 3) {
      throw new Error('2-of-3 multisig requires exactly 3 signers');
    }

    // Validate signer roles
    const roles = input.signers.map((s) => s.role);
    const hasSponsor = roles.includes('sponsoring_member');
    const hasThirdParty = roles.includes('trusted_third_party');
    const hasBackup = roles.includes('backup_guardian');
    if (!hasSponsor || !hasThirdParty || !hasBackup) {
      throw new Error('Signers must include: sponsoring_member, trusted_third_party, backup_guardian');
    }

    const signerIds = new Set<string>();
    const walletAddresses = new Set<string>();
    for (const signer of input.signers) {
      if (!signer.id?.trim()) {
        throw new Error('Every signer must have an id');
      }
      if (!isAddress(signer.walletAddress)) {
        throw new Error(`Invalid signer wallet address: ${signer.walletAddress}`);
      }
      if (signerIds.has(signer.id)) {
        throw new Error(`Duplicate signer id: ${signer.id}`);
      }
      if (walletAddresses.has(signer.walletAddress.toLowerCase())) {
        throw new Error(`Duplicate signer wallet address: ${signer.walletAddress}`);
      }
      signerIds.add(signer.id);
      walletAddresses.add(signer.walletAddress.toLowerCase());
    }

    const id = `policy-${this.entityIdHash(input.entityId)}-${Date.now()}`;
    const now = Date.now();

    const policy: MultisigPolicy = {
      id,
      entityId: input.entityId,
      signers: input.signers,
      threshold: 2,
      total: 3,
      protectedActions: input.protectedActions ?? [
        'kill_switch_toggle',
        'wind_down_beneficiary_change',
        'session_key_rotate',
      ],
      createdAt: now,
      active: true,
    };

    this.policies.set(id, policy);
    this.policyByEntity.set(input.entityId, id);

    return policy;
  }

  /** Get a policy by ID. */
  getPolicy(policyId: string): MultisigPolicy | null {
    return this.policies.get(policyId) ?? null;
  }

  /** Get the active policy for an entity. */
  getPolicyByEntity(entityId: string): MultisigPolicy | null {
    const policyId = this.policyByEntity.get(entityId);
    if (!policyId) return null;
    return this.policies.get(policyId) ?? null;
  }

  /**
   * Propose a high-value action requiring 2-of-3 multisig approval.
   * Creates an MPC operation and returns the proposal ID.
   */
  async proposeAction(input: {
    entityId: string;
    action: MultisigProposal['action'];
    payload: Record<string, unknown>;
    proposedBy: string;
    ttlMs?: number;
    /** Chain the escrow lives on; defaults to the registry's settlement chain. */
    chainId?: number;
    /** Escrow contract (the EIP-712 verifying contract); defaults to the chain's registry entry. */
    escrow?: `0x${string}`;
    /** Unix-seconds deadline for approvals; defaults to the proposal expiry. */
    deadline?: number;
  }): Promise<MultisigProposal> {
    const policy = this.getPolicyByEntity(input.entityId);
    if (!policy || !policy.active) {
      throw new Error(`No active 2-of-3 policy for entity ${input.entityId}`);
    }

    if (!policy.protectedActions.includes(input.action)) {
      throw new Error(`Action ${input.action} is not protected by this policy`);
    }

    // Verify the proposer is one of the signers
    const signer = policy.signers.find((s) => s.walletAddress.toLowerCase() === input.proposedBy.toLowerCase());
    if (!signer) {
      throw new Error(`Proposer ${input.proposedBy} is not a signer on this policy`);
    }

    const { chainId, escrow } = resolveCustodyTarget(input);

    const id = `proposal-${this.entityIdHash(input.entityId)}-${Date.now()}`;
    const now = Date.now();
    const expiresAt = now + (input.ttlMs ?? 1000 * 60 * 60 * 24);
    const deadline = input.deadline ?? Math.floor(expiresAt / 1000);
    if (!Number.isInteger(deadline) || deadline <= Math.floor(now / 1000)) {
      throw new Error('Approval deadline must be an integer unix timestamp in the future');
    }

    // Create the underlying MPC operation
    const mpcOp = await this.mpcClient.createOperation({
      type: input.action as MPCOperationType,
      entityId: input.entityId,
      payload: input.payload,
      requiredSignatures: policy.threshold,
      totalSignatures: policy.total,
      ttlMs: input.ttlMs,
    });

    const nonce = this.nonces.get(input.entityId) ?? 0;
    this.nonces.set(input.entityId, nonce + 1);

    const proposal: MultisigProposal = {
      id,
      policyId: policy.id,
      entityId: input.entityId,
      action: input.action,
      payload: input.payload,
      proposedBy: input.proposedBy,
      proposedAt: now,
      expiresAt,
      approvalDomain: {
        name: CUSTODY_DOMAIN_NAME,
        version: CUSTODY_DOMAIN_VERSION,
        chainId,
        verifyingContract: escrow,
      },
      approval: {
        chainId,
        escrow,
        entityId: input.entityId,
        action: input.action,
        nonce,
        deadline,
      },
      mpcOperationId: mpcOp.id,
      signatures: new Map(),
      status: 'pending',
    };

    this.proposals.set(id, proposal);
    return proposal;
  }

  /**
   * Sign a proposal as one of the 3 signers.
   * Requires 2 of 3 signatures to approve.
   */
  async signProposal(input: {
    proposalId: string;
    signerId: string;
    signerWalletAddress: `0x${string}`;
    signature: string;
  }): Promise<{ accepted: boolean; signatureCount: number; thresholdReached: boolean }> {
    const proposal = this.proposals.get(input.proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${input.proposalId}`);
    }

    if (proposal.status !== 'pending') {
      throw new Error(`Proposal ${input.proposalId} is ${proposal.status}`);
    }

    if (Date.now() > proposal.expiresAt) {
      proposal.status = 'expired';
      throw new Error(`Proposal ${input.proposalId} has expired`);
    }

    if (Math.floor(Date.now() / 1000) > proposal.approval.deadline) {
      proposal.status = 'expired';
      throw new Error(`Proposal ${input.proposalId} approval deadline has passed`);
    }

    // Verify the signer is part of the policy
    const policy = this.policies.get(proposal.policyId);
    if (!policy) {
      throw new Error(`Policy not found for proposal`);
    }

    const signer = policy.signers.find((s) => s.id === input.signerId);
    if (!signer) {
      throw new Error(`Signer ${input.signerId} is not part of this policy`);
    }

    if (signer.walletAddress.toLowerCase() !== input.signerWalletAddress.toLowerCase()) {
      throw new Error('Signer wallet address mismatch');
    }

    if (typeof input.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(input.signature)) {
      throw new Error('A valid 65-byte ECDSA signature is required');
    }

    let signatureValid = false;
    try {
      signatureValid = await verifyTypedData({
        address: signer.walletAddress,
        ...custodyApprovalTypedData(proposal),
        signature: input.signature as Hex,
      });
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      throw new Error('Invalid signer signature for this chain, escrow and approval');
    }

    // Prevent double-signing
    if (proposal.signatures.has(input.signerId)) {
      throw new Error(`Signer ${input.signerId} has already signed this proposal`);
    }

    // Record the signature
    proposal.signatures.set(input.signerId, {
      signerId: input.signerId,
      signature: input.signature,
      signedAt: Date.now(),
    });

    // Also submit to MPC client for Lit network threshold tracking
    try {
      await this.mpcClient.submitSignatureShare({
        operationId: proposal.mpcOperationId,
        signerId: input.signerId,
        signatureShare: input.signature,
      });
    } catch {
      // MPC client failure is non-fatal; local signatures are authoritative
    }

    const signatureCount = proposal.signatures.size;
    const thresholdReached = signatureCount >= policy.threshold;

    if (thresholdReached) {
      proposal.status = 'approved';
    }

    return {
      accepted: true,
      signatureCount,
      thresholdReached,
    };
  }

  /**
   * Execute an approved 2-of-3 proposal.
   * In production, this submits the combined threshold signature on-chain.
   */
  async executeProposal(proposalId: string): Promise<{ executed: boolean; reason?: string; txHash?: string }> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }

    if (proposal.status !== 'approved') {
      return {
        executed: false,
        reason: `Proposal not approved (status: ${proposal.status})`,
      };
    }

    if (Date.now() > proposal.expiresAt) {
      proposal.status = 'expired';
      return { executed: false, reason: 'Proposal has expired' };
    }

    // In production, combine the 2+ signature shares using Lit Protocol's
    // combineShares and submit the threshold signature to the target
    // contract (e.g., AbundanceTreasuryEscrow.setKillSwitch).
    proposal.status = 'executed';
    proposal.executionResult = {
      success: true,
      txHash: `0x${createHash('sha256').update(`${proposalId}${Date.now()}`).digest('hex')}`,
    };

    return {
      executed: true,
      txHash: proposal.executionResult.txHash,
    };
  }

  /** Get a proposal by ID (for the engine to apply its payload after execution). */
  getProposal(proposalId: string): MultisigProposal | null {
    return this.proposals.get(proposalId) ?? null;
  }

  /** Reject a proposal (any signer can reject before threshold is reached). */
  rejectProposal(proposalId: string, rejectedBy: string): boolean {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== 'pending') {
      return false;
    }

    const policy = this.policies.get(proposal.policyId);
    if (!policy) return false;

    const signer = policy.signers.find((s) => s.id === rejectedBy);
    if (!signer) return false;

    proposal.status = 'rejected';
    return true;
  }

  /** List pending proposals for an entity. */
  listPendingProposals(entityId: string): MultisigProposal[] {
    return Array.from(this.proposals.values()).filter(
      (p) => p.entityId === entityId && p.status === 'pending'
    );
  }

  /** Expire old proposals (call via cron worker). */
  expireOldProposals(): number {
    let count = 0;
    const now = Date.now();
    for (const p of this.proposals.values()) {
      if (p.status === 'pending' && now > p.expiresAt) {
        p.status = 'expired';
        count += 1;
      }
    }
    return count;
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private entityIdHash(entityId: string): string {
    return createHash('sha256').update(entityId).digest('hex').slice(0, 8);
  }
}

/**
 * Default signers for a new 2-of-3 policy.
 * In production, these would be configured per-entity by the sponsoring member.
 */
export function defaultSigners(
  sponsoringMemberAddress: `0x${string}`,
  trustedThirdPartyAddress: `0x${string}`,
  backupGuardianAddress: `0x${string}`
): MultisigSigner[] {
  return [
    {
      id: 'signer-1',
      name: 'Sponsoring Member',
      role: 'sponsoring_member',
      walletAddress: sponsoringMemberAddress,
      publicKey: '', // populated during registration
    },
    {
      id: 'signer-2',
      name: 'Trusted Third Party (Registered Agent)',
      role: 'trusted_third_party',
      walletAddress: trustedThirdPartyAddress,
      publicKey: '',
    },
    {
      id: 'signer-3',
      name: 'Backup Guardian',
      role: 'backup_guardian',
      walletAddress: backupGuardianAddress,
      publicKey: '',
    },
  ];
}
