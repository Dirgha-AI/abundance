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
 *
 * Execution (Safe peer teardown GAPS #1): an approved proposal is NOT
 * executed by inventing a hash. `executeProposal` submits through the
 * injected Safe executor (the {@link SafeProtocolAdapter} in
 * `src/payments/safe-protocol.ts`, or any object with the same
 * `executeIfThresholdMet` shape) and returns only the hash that adapter
 * returns. With no executor configured — or without the SafeTx and its
 * owner signatures — it throws a typed {@link CustodyExecutionError} and
 * the proposal stays `approved`. Custody Approval signatures are over the
 * custody EIP-712 Approval digest, not over a SafeTx, so they are never
 * forwarded to the adapter as SafeTx signatures: the owners must sign the
 * SafeTx itself (via the Protocol Kit flow), and the adapter re-counts
 * those signatures over that exact transaction before executing.
 *
 * Trust assumption (GAPS #2/#3) — see SESSION_KEY_TRUST_ASSUMPTION below:
 * session-key caps are enforced off-chain only. Nobody should believe the
 * chain enforces them today.
 */

import { LitMPCClient, MPCOperationType } from '../mpc/lit-client.js';
import { createHash } from 'crypto';
import { isAddress, verifyTypedData, type Hex, type TypedData } from 'viem';
import { CHAINS, DEFAULT_CHAIN_KEY, type ChainConfig } from '../config/chains.js';
import { MultisigStore, type StoredSignature } from '../db/multisig-store.js';
import type { OwnerSignature, SafeTxMessage } from '../payments/safe-protocol.js';

/**
 * Trust assumption, stated once so docs, code and tests cannot drift apart:
 * session-key spend caps (per-tx, daily, target allowlist, expiry) are
 * enforced off-chain only — the PostgreSQL session-key store plus the
 * pre-RPC gate in `src/account-abstraction/smart-account.ts`. There is no
 * on-chain session validator and no Safe transaction guard enforcing them
 * yet (a future step: an ERC-4337 `validateUserOp` session validator
 * and/or a Safe `checkTransaction` guard), so a compromised host holding
 * the raw session key can bypass the caps by skipping this server.
 */
export const SESSION_KEY_TRUST_ASSUMPTION =
  'Session-key caps are enforced off-chain only (PostgreSQL store + pre-RPC gate); ' +
  'no on-chain validator or Safe guard enforces them yet, so a compromised host ' +
  'holding the raw session key can bypass the caps. On-chain enforcement ' +
  '(validateUserOp session validator / Safe transaction guard) is a future step.';

export type CustodyExecutionErrorCode =
  | 'CUSTODY_SAFE_UNCONFIGURED'
  | 'CUSTODY_SAFE_EXECUTION_INPUT_REQUIRED'
  | 'CUSTODY_SAFE_HASH_INVALID';

/** Typed, fail-closed refusal from custody execution. Never a fabricated hash. */
export class CustodyExecutionError extends Error {
  readonly code: CustodyExecutionErrorCode;

  constructor(code: CustodyExecutionErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'CustodyExecutionError';
    this.code = code;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * The slice of `SafeProtocolAdapter` custody execution needs. The real
 * adapter satisfies this structurally; tests may inject a fake kit-backed
 * adapter. Custody never constructs kit transactions itself.
 */
export interface CustodySafeExecutor {
  executeIfThresholdMet(args: {
    safeTx: SafeTxMessage;
    signatures: OwnerSignature[];
  }): Promise<{ hash: Hex; validSigners: string[] }>;
}

/** The SafeTx + owner SafeTx signatures an approved proposal executes with. */
export interface CustodyExecutionInput {
  safeTx: SafeTxMessage;
  signatures: OwnerSignature[];
}

export interface TwoOfThreeCustodyOptions {
  /**
   * Safe executor for `executeProposal`. Absent = custody can propose and
   * collect approvals, but execution refuses with
   * CUSTODY_SAFE_UNCONFIGURED instead of fabricating a hash.
   */
  safeExecutor?: CustodySafeExecutor;
}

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
  /**
   * Policies, proposals and approval nonces live in the shared store (A4.1f):
   * a proposal raised on one daemon must be signable and executable on another,
   * and two daemons must never hand out the same Approval.nonce.
   */
  private readonly store: MultisigStore;
  private readonly safeExecutor?: CustodySafeExecutor;

  constructor(
    mpcClient: LitMPCClient,
    store: MultisigStore = new MultisigStore(),
    options: TwoOfThreeCustodyOptions = {}
  ) {
    this.mpcClient = mpcClient;
    this.store = store;
    this.safeExecutor = options.safeExecutor;
  }

  /**
   * Create a new 2-of-3 multisig policy for an entity.
   * The sponsoring member designates two additional signers.
   */
  async createPolicy(input: {
    entityId: string;
    signers: MultisigSigner[];
    protectedActions?: string[];
  }): Promise<MultisigPolicy> {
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

    await this.store.savePolicy(policy);

    return policy;
  }

  /** Get a policy by ID. */
  getPolicy(policyId: string): Promise<MultisigPolicy | null> {
    return this.store.getPolicy(policyId);
  }

  /** Get the active policy for an entity. */
  getPolicyByEntity(entityId: string): Promise<MultisigPolicy | null> {
    return this.store.getPolicyByEntity(entityId);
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
    const policy = await this.getPolicyByEntity(input.entityId);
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

    const nonce = await this.store.allocateNonce(input.entityId);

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

    await this.store.saveProposal(proposal);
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
    const proposal = await this.store.getProposal(input.proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${input.proposalId}`);
    }

    if (proposal.status !== 'pending') {
      throw new Error(`Proposal ${input.proposalId} is ${proposal.status}`);
    }

    if (Date.now() > proposal.expiresAt) {
      await this.store.setStatus(proposal.id, 'expired');
      throw new Error(`Proposal ${input.proposalId} has expired`);
    }

    if (Math.floor(Date.now() / 1000) > proposal.approval.deadline) {
      await this.store.setStatus(proposal.id, 'expired');
      throw new Error(`Proposal ${input.proposalId} approval deadline has passed`);
    }

    // Verify the signer is part of the policy
    const policy = await this.store.getPolicy(proposal.policyId);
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

    // Record the signature. The store only records it if this signer has not
    // signed yet, so two daemons signing at once count the approval once.
    const recorded = await this.store.addSignature(
      proposal.id,
      {
        signerId: input.signerId,
        signature: input.signature,
        signedAt: Date.now(),
      },
      policy.threshold
    );
    if (!recorded.accepted) {
      throw new Error(`Signer ${input.signerId} has already signed this proposal`);
    }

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

    return {
      accepted: true,
      signatureCount: recorded.signatureCount,
      thresholdReached: recorded.thresholdReached,
    };
  }

  /**
   * Execute an approved 2-of-3 proposal through the configured Safe
   * executor (`SafeProtocolAdapter.executeIfThresholdMet`).
   *
   * The custody Approval threshold (status `approved`) is the off-chain
   * policy gate; it is not a SafeTx signature set. The caller supplies the
   * SafeTx the owners signed and those SafeTx signatures, the adapter
   * re-counts them over that exact transaction, verifies the on-chain Safe
   * policy, derives the kit transaction and executes it — and custody
   * returns the adapter's own hash, marking the proposal `executed` only
   * after that success.
   *
   * Fail-closed: no executor configured, or no SafeTx/signatures supplied,
   * throws a typed {@link CustodyExecutionError} (the proposal stays
   * `approved`); adapter refusals (unconfigured, below threshold, policy
   * mismatch, RPC error) propagate as the adapter's typed
   * `SafeProtocolError`. This method never fabricates a hash.
   */
  async executeProposal(
    proposalId: string,
    execution?: CustodyExecutionInput
  ): Promise<{ executed: boolean; reason?: string; txHash?: string }> {
    const proposal = await this.store.getProposal(proposalId);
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
      await this.store.setStatus(proposalId, 'expired');
      return { executed: false, reason: 'Proposal has expired' };
    }

    if (!this.safeExecutor) {
      throw new CustodyExecutionError(
        'CUSTODY_SAFE_UNCONFIGURED',
        'Custody execution refused (CUSTODY_SAFE_UNCONFIGURED): no Safe executor ' +
          '(SafeProtocolAdapter) is configured for this TwoOfThreeCustody, and ' +
          'refusing to fabricate a transaction hash. Configure one via ' +
          'TwoOfThreeCustodyOptions.safeExecutor (src/payments/safe-protocol.ts).'
      );
    }

    if (
      !execution?.safeTx ||
      !isAddress(execution.safeTx.to) ||
      typeof execution.safeTx.nonce !== 'bigint' ||
      !Array.isArray(execution.signatures) ||
      execution.signatures.length === 0
    ) {
      throw new CustodyExecutionError(
        'CUSTODY_SAFE_EXECUTION_INPUT_REQUIRED',
        'Custody execution refused (CUSTODY_SAFE_EXECUTION_INPUT_REQUIRED): the ' +
          'approved SafeTx and its owner SafeTx signatures are required. Custody ' +
          'Approval signatures sign a different digest and are never forwarded ' +
          'as SafeTx signatures; collect owner signatures over the SafeTx via ' +
          'the Safe Protocol Kit flow and pass them in.'
      );
    }

    // Exactly one adapter submission. If the adapter refuses, its typed
    // error propagates and the proposal remains `approved` for a retry.
    const result = await this.safeExecutor.executeIfThresholdMet({
      safeTx: execution.safeTx,
      signatures: execution.signatures,
    });

    if (!result || typeof result.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result.hash)) {
      throw new CustodyExecutionError(
        'CUSTODY_SAFE_HASH_INVALID',
        `Custody execution refused (CUSTODY_SAFE_HASH_INVALID): Safe executor returned a malformed transaction hash: ${String(result?.hash)}`
      );
    }

    const executionResult = { success: true, txHash: result.hash };
    await this.store.setStatus(proposalId, 'executed', executionResult);

    return {
      executed: true,
      txHash: executionResult.txHash,
    };
  }

  /** Get a proposal by ID (for the engine to apply its payload after execution). */
  getProposal(proposalId: string): Promise<MultisigProposal | null> {
    return this.store.getProposal(proposalId);
  }

  /** Reject a proposal (any signer can reject before threshold is reached). */
  async rejectProposal(proposalId: string, rejectedBy: string): Promise<boolean> {
    const proposal = await this.store.getProposal(proposalId);
    if (!proposal || proposal.status !== 'pending') {
      return false;
    }

    const policy = await this.store.getPolicy(proposal.policyId);
    if (!policy) return false;

    const signer = policy.signers.find((s) => s.id === rejectedBy);
    if (!signer) return false;

    await this.store.setStatus(proposalId, 'rejected');
    return true;
  }

  /** List pending proposals for an entity. */
  listPendingProposals(entityId: string): Promise<MultisigProposal[]> {
    return this.store.listPending(entityId);
  }

  /** Expire old proposals (call via cron worker). */
  expireOldProposals(): Promise<number> {
    return this.store.expireOld(Date.now());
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
