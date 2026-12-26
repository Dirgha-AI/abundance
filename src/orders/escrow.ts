/**
 * Job escrow: idempotent reservation, release, refund and partial release.
 *
 * Design rules (ARCHITECTURE.md §2.1, §2.3, §6.3):
 *   - No second ledger. Every money movement goes through the existing
 *     Abundance wallet/ledger via `WalletPort`; `BankWalletPort` wraps
 *     `AbundanceBankEngine` and records each movement once in the existing
 *     ledger (`protocol: 'job_escrow'`) with idempotency keys.
 *   - No silent settlement. Funds move only on an explicit authorized command;
 *     a pending or unknown rail result stays held (reserved/pending) and is
 *     never shown as paid or restored to available.
 *   - Zero rake. Beneficiary allocations sum exactly to the accepted amount,
 *     no platform/protocol/treasury/fee allocation is allowed, and
 *     `platform_fee_minor` is 0.
 *   - Fail closed. Missing wallet, wrong owner, wrong currency, kill switch,
 *     caps, insufficient balance, unknown beneficiary wallet, missing or
 *     replayed approvals all refuse without moving funds.
 */

import { AbundanceBankEngine } from '../bank/engine.js';
import {
  JobWalletError,
  type JobReservationRecord,
  type JobWalletBalance,
  type JobWalletOperationRecord,
  type JobWalletPolicyView,
} from '../bank/types.js';
import { canonicalEqual } from './canonical.js';
import {
  ALLOWED_BENEFICIARY_ROLES,
  OrderValidationError,
  allocateAmount,
  approvalBindingDigest,
  assertZeroRake,
  parseAmountMinor,
  type ApprovalBinding,
  type ApprovalDecision,
  type BeneficiaryAllocation,
  type BeneficiaryRole,
  type JobOrder,
  type MilestoneRecord,
} from './schema.js';

export interface WalletBalance {
  walletId: string;
  currency: string;
  availableMinor: string;
  reservedMinor: string;
  pendingMinor: string;
  asOf: string;
}

export interface WalletPolicy {
  walletId: string;
  ownerPrincipalId: string;
  currency: string;
  approvalPolicyId: string;
  policyRevision: number;
  killSwitchActive: boolean;
  perTransactionLimitMinor: string;
  dailyLimitMinor: string;
  dailySpentMinor: string;
  enforceAllowlist: boolean;
  allowlistedBeneficiaries: string[];
  approverIds: string[];
  fundingApprovalsRequired: number;
  releaseApprovalsRequired: number;
  approvalThresholdMinor: string;
  allowAutoReleaseOnReviewExpiry: boolean;
}

export interface ReservationRecord {
  reservationRef: string;
  walletId: string;
  jobId: string;
  amountMinor: string;
  currency: string;
  releasedMinor: string;
  refundedMinor: string;
  pendingMinor: string;
  remainingMinor: string;
  status: 'reserved' | 'partially-released' | 'released' | 'partially-refunded' | 'refunded';
  transactionRefs: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WalletAllocationRequest {
  beneficiaryId: string;
  walletId: string;
  role: BeneficiaryRole;
  amountMinor: string;
}

export interface WalletOperationRecord {
  operationKey: string;
  kind: 'reserve' | 'release' | 'refund';
  status: 'succeeded' | 'failed' | 'pending' | 'unknown';
  walletId: string;
  jobId: string;
  milestoneId: string | null;
  reservationRef: string | null;
  amountMinor: string;
  currency: string;
  allocations: WalletAllocationRequest[];
  transactionRefs: string[];
  externalRef: string | null;
  externalState: 'not-applicable' | 'pending' | 'confirmed' | 'failed' | 'unknown';
  reason: string | null;
  code: string | null;
  balanceAfter: WalletBalance | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReserveRequest {
  operationKey: string;
  walletId: string;
  jobId: string;
  amountMinor: string;
  currency: string;
  beneficiaryIds: string[];
  beneficiaryWallets: string[];
  description?: string;
}

export interface ReleaseRequest {
  operationKey: string;
  walletId: string;
  reservationRef: string;
  jobId: string;
  milestoneId: string;
  amountMinor: string;
  currency: string;
  allocations: WalletAllocationRequest[];
  description?: string;
}

export interface RefundRequest {
  operationKey: string;
  walletId: string;
  reservationRef: string;
  jobId: string;
  milestoneId: string | null;
  amountMinor: string;
  currency: string;
  description?: string;
}

export interface WalletPort {
  getBalance(walletId: string): Promise<WalletBalance | null>;
  getPolicy(walletId: string): Promise<WalletPolicy | null>;
  getReservation(reservationRef: string): Promise<ReservationRecord | null>;
  findOperation(operationKey: string): Promise<WalletOperationRecord | null>;
  reserve(request: ReserveRequest): Promise<WalletOperationRecord>;
  release(request: ReleaseRequest): Promise<WalletOperationRecord>;
  refund(request: RefundRequest): Promise<WalletOperationRecord>;
  reconcile(operationKey: string): Promise<WalletOperationRecord | null>;
}

export interface RailRequest {
  operationKey: string;
  kind: 'release' | 'refund';
  walletId: string;
  jobId: string;
  milestoneId: string | null;
  amountMinor: string;
  currency: string;
  allocations?: WalletAllocationRequest[];
}

export interface RailOutcome {
  operationKey: string;
  status: 'succeeded' | 'pending' | 'failed' | 'unknown';
  externalRef: string | null;
  reason?: string | null;
}

export interface SettlementRail {
  readonly railId: string;
  release(request: RailRequest): Promise<RailOutcome>;
  refund(request: RailRequest): Promise<RailOutcome>;
  lookup(operationKey: string): Promise<RailOutcome | null>;
}

/** Deterministic simulated rail for Phase 0–1; no live endpoint or credentials. */
export class SimulatedRail implements SettlementRail {
  readonly railId = 'simulated';
  private queued = new Map<string, RailOutcome>();
  private lookups = new Map<string, RailOutcome>();

  constructor(private readonly defaultStatus: RailOutcome['status'] = 'succeeded') {}

  queue(operationKey: string, outcome: Omit<RailOutcome, 'operationKey'>): void {
    this.queued.set(operationKey, { ...outcome, operationKey });
  }

  setLookup(operationKey: string, outcome: Omit<RailOutcome, 'operationKey'> | null): void {
    if (outcome === null) this.lookups.delete(operationKey);
    else this.lookups.set(operationKey, { ...outcome, operationKey });
  }

  private outcomeFor(request: RailRequest): RailOutcome {
    const queued = this.queued.get(request.operationKey);
    if (queued) {
      return {
        ...queued,
        externalRef: queued.externalRef ?? `sim_${request.operationKey}`,
      };
    }
    return {
      operationKey: request.operationKey,
      status: this.defaultStatus,
      externalRef: `sim_${request.operationKey}`,
      reason: this.defaultStatus === 'failed' ? 'Simulated rail failure' : null,
    };
  }

  async release(request: RailRequest): Promise<RailOutcome> {
    return this.outcomeFor(request);
  }

  async refund(request: RailRequest): Promise<RailOutcome> {
    return this.outcomeFor(request);
  }

  async lookup(operationKey: string): Promise<RailOutcome | null> {
    return this.lookups.get(operationKey) ?? null;
  }
}

function toMicroNumber(amountMinor: string): number | null {
  try {
    const n = BigInt(amountMinor);
    if (n <= 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(n);
  } catch {
    return null;
  }
}

function mapBalance(b: JobWalletBalance): WalletBalance {
  return {
    walletId: b.walletId,
    currency: b.currency,
    availableMinor: String(b.availableMicro),
    reservedMinor: String(b.reservedMicro),
    pendingMinor: String(b.pendingMicro),
    asOf: b.asOf,
  };
}

function mapPolicy(p: JobWalletPolicyView): WalletPolicy {
  return {
    walletId: p.walletId,
    ownerPrincipalId: p.ownerPrincipalId,
    currency: p.currency,
    approvalPolicyId: p.approvalPolicyId,
    policyRevision: p.policyRevision,
    killSwitchActive: p.killSwitchActive,
    perTransactionLimitMinor: p.perTransactionLimitMinor,
    dailyLimitMinor: p.dailyLimitMinor,
    dailySpentMinor: p.dailySpentMinor,
    enforceAllowlist: p.enforceAllowlist,
    allowlistedBeneficiaries: p.allowlistedBeneficiaries,
    approverIds: p.approverIds,
    fundingApprovalsRequired: p.fundingApprovalsRequired,
    releaseApprovalsRequired: p.releaseApprovalsRequired,
    approvalThresholdMinor: p.approvalThresholdMinor,
    allowAutoReleaseOnReviewExpiry: p.allowAutoReleaseOnReviewExpiry,
  };
}

function mapReservation(r: JobReservationRecord): ReservationRecord {
  return {
    reservationRef: r.reservationRef,
    walletId: r.entityId,
    jobId: r.jobId,
    amountMinor: String(r.amountMicro),
    currency: r.currency,
    releasedMinor: String(r.releasedMicro),
    refundedMinor: String(r.refundedMicro),
    pendingMinor: String(r.pendingMicro),
    remainingMinor: String(r.remainingMicro),
    status: r.status,
    transactionRefs: [...r.transactionRefs],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function mapOperation(o: JobWalletOperationRecord): WalletOperationRecord {
  return {
    operationKey: o.operationKey,
    kind: o.kind,
    status: o.status,
    walletId: o.entityId,
    jobId: o.jobId,
    milestoneId: o.milestoneId,
    reservationRef: o.reservationRef,
    amountMinor: String(o.amountMicro),
    currency: o.currency,
    allocations: o.allocations.map((a) => ({
      beneficiaryId: a.beneficiaryId,
      walletId: a.walletId,
      role: a.role as BeneficiaryRole,
      amountMinor: String(a.amountMicro),
    })),
    transactionRefs: [...o.transactionRefs],
    externalRef: o.externalRef,
    externalState: o.externalState,
    reason: o.reason,
    code: o.code,
    balanceAfter: o.balanceAfter ? mapBalance(o.balanceAfter) : null,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

/**
 * WalletPort over the existing Abundance bank engine. The engine owns the
 * balances and the ledger; this adapter only translates units and applies the
 * settlement rail's outcome (succeeded / pending / failed / unknown).
 */
export class BankWalletPort implements WalletPort {
  constructor(
    private readonly bank: AbundanceBankEngine,
    private readonly rail: SettlementRail = new SimulatedRail()
  ) {}

  async getBalance(walletId: string): Promise<WalletBalance | null> {
    if (!this.bank.hasEntity(walletId)) return null;
    return mapBalance(this.bank.getJobWalletBalance(walletId));
  }

  async getPolicy(walletId: string): Promise<WalletPolicy | null> {
    if (!this.bank.hasEntity(walletId)) return null;
    return mapPolicy(this.bank.getJobWalletPolicy(walletId));
  }

  async getReservation(reservationRef: string): Promise<ReservationRecord | null> {
    const r = this.bank.getJobReservation(reservationRef);
    return r ? mapReservation(r) : null;
  }

  async findOperation(operationKey: string): Promise<WalletOperationRecord | null> {
    const o = this.bank.findJobWalletOperation(operationKey);
    return o ? mapOperation(o) : null;
  }

  private failedRecord(input: {
    operationKey: string;
    kind: 'reserve' | 'release' | 'refund';
    walletId: string;
    jobId: string;
    milestoneId: string | null;
    reservationRef: string | null;
    amountMinor: string;
    currency: string;
    allocations: WalletAllocationRequest[];
    code: string;
    reason: string;
  }): WalletOperationRecord {
    const now = new Date().toISOString();
    return {
      operationKey: input.operationKey,
      kind: input.kind,
      status: 'failed',
      walletId: input.walletId,
      jobId: input.jobId,
      milestoneId: input.milestoneId,
      reservationRef: input.reservationRef,
      amountMinor: input.amountMinor,
      currency: input.currency,
      allocations: input.allocations,
      transactionRefs: [],
      externalRef: null,
      externalState: input.kind === 'reserve' ? 'not-applicable' : 'failed',
      reason: input.reason,
      code: input.code,
      balanceAfter: this.bank.hasEntity(input.walletId)
        ? mapBalance(this.bank.getJobWalletBalance(input.walletId))
        : null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async reserve(request: ReserveRequest): Promise<WalletOperationRecord> {
    const amountMicro = toMicroNumber(request.amountMinor);
    if (amountMicro === null) {
      return this.failedRecord({
        operationKey: request.operationKey,
        kind: 'reserve',
        walletId: request.walletId,
        jobId: request.jobId,
        milestoneId: null,
        reservationRef: null,
        amountMinor: request.amountMinor,
        currency: request.currency,
        allocations: [],
        code: 'AMOUNT_OUT_OF_RANGE',
        reason: 'Amount exceeds the wallet safe-integer range',
      });
    }
    try {
      const op = this.bank.reserveJobFunds({
        operationKey: request.operationKey,
        entityId: request.walletId,
        jobId: request.jobId,
        amountMicro,
        currency: request.currency,
        beneficiaryIds: request.beneficiaryIds,
        beneficiaryWallets: request.beneficiaryWallets,
        description: request.description,
      });
      return mapOperation(op);
    } catch (err) {
      if (err instanceof JobWalletError) {
        return this.failedRecord({
          operationKey: request.operationKey,
          kind: 'reserve',
          walletId: request.walletId,
          jobId: request.jobId,
          milestoneId: null,
          reservationRef: null,
          amountMinor: request.amountMinor,
          currency: request.currency,
          allocations: [],
          code: err.code,
          reason: err.message,
        });
      }
      throw err;
    }
  }

  async release(request: ReleaseRequest): Promise<WalletOperationRecord> {
    const existing = this.bank.findJobWalletOperation(request.operationKey);
    if (existing) {
      const samePayload =
        existing.kind === 'release' &&
        existing.entityId === request.walletId &&
        existing.jobId === request.jobId &&
        existing.milestoneId === request.milestoneId &&
        existing.reservationRef === request.reservationRef &&
        existing.amountMicro === Number(request.amountMinor) &&
        existing.currency === request.currency &&
        existing.allocations.length === request.allocations.length &&
        existing.allocations.every(
          (a, i) =>
            a.beneficiaryId === request.allocations[i].beneficiaryId &&
            a.walletId === request.allocations[i].walletId &&
            a.role === request.allocations[i].role &&
            a.amountMicro === Number(request.allocations[i].amountMinor)
        );
      if (samePayload) return mapOperation(existing);
      return this.failedRecord({
        operationKey: request.operationKey,
        kind: 'release',
        walletId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMinor: request.amountMinor,
        currency: request.currency,
        allocations: request.allocations,
        code: 'IDEMPOTENCY_KEY_REUSED',
        reason: `Wallet operation key ${request.operationKey} was already used with a different payload`,
      });
    }
    const amountMicro = toMicroNumber(request.amountMinor);
    const allocationsMicro = request.allocations.map((a) => ({
      beneficiaryId: a.beneficiaryId,
      walletId: a.walletId,
      role: a.role,
      amountMicro: toMicroNumber(a.amountMinor) ?? -1,
    }));
    if (amountMicro === null || allocationsMicro.some((a) => a.amountMicro <= 0)) {
      return this.failedRecord({
        operationKey: request.operationKey,
        kind: 'release',
        walletId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMinor: request.amountMinor,
        currency: request.currency,
        allocations: request.allocations,
        code: 'AMOUNT_OUT_OF_RANGE',
        reason: 'Amount exceeds the wallet safe-integer range',
      });
    }
    const validation = this.bank.validateJobRelease({
      entityId: request.walletId,
      reservationRef: request.reservationRef,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      amountMicro,
      currency: request.currency,
      allocations: allocationsMicro,
    });
    if (!validation.ok) {
      const op = this.bank.failJobOperation({
        operationKey: request.operationKey,
        kind: 'release',
        entityId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMicro,
        currency: request.currency,
        allocations: allocationsMicro,
        reason: validation.reason,
        code: validation.code,
      });
      return mapOperation(op);
    }
    const railOutcome = await this.rail.release({
      operationKey: request.operationKey,
      kind: 'release',
      walletId: request.walletId,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      amountMinor: request.amountMinor,
      currency: request.currency,
      allocations: request.allocations,
    });
    if (railOutcome.status === 'succeeded') {
      try {
        const op = this.bank.releaseJobFunds({
          operationKey: request.operationKey,
          entityId: request.walletId,
          reservationRef: request.reservationRef,
          jobId: request.jobId,
          milestoneId: request.milestoneId,
          amountMicro,
          currency: request.currency,
          allocations: allocationsMicro,
          description: request.description,
        });
        const mapped = mapOperation(op);
        if (mapped.status === 'succeeded' && railOutcome.externalRef) {
          mapped.externalRef = railOutcome.externalRef;
        }
        return mapped;
      } catch (err) {
        if (err instanceof JobWalletError) {
          return this.failedRecord({
            operationKey: request.operationKey,
            kind: 'release',
            walletId: request.walletId,
            jobId: request.jobId,
            milestoneId: request.milestoneId,
            reservationRef: request.reservationRef,
            amountMinor: request.amountMinor,
            currency: request.currency,
            allocations: request.allocations,
            code: err.code,
            reason: err.message,
          });
        }
        throw err;
      }
    }
    if (railOutcome.status === 'pending' || railOutcome.status === 'unknown') {
      const op = this.bank.holdJobFundsPending({
        operationKey: request.operationKey,
        kind: 'release',
        entityId: request.walletId,
        reservationRef: request.reservationRef,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        amountMicro,
        currency: request.currency,
        allocations: allocationsMicro,
        externalRef: railOutcome.externalRef,
        status: railOutcome.status,
        reason: railOutcome.reason ?? null,
      });
      return mapOperation(op);
    }
    const op = this.bank.failJobOperation({
      operationKey: request.operationKey,
      kind: 'release',
      entityId: request.walletId,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      reservationRef: request.reservationRef,
      amountMicro,
      currency: request.currency,
      allocations: allocationsMicro,
      reason: railOutcome.reason ?? 'Rail refused the release',
      code: 'RAIL_FAILED',
    });
    return mapOperation(op);
  }

  async refund(request: RefundRequest): Promise<WalletOperationRecord> {
    const existing = this.bank.findJobWalletOperation(request.operationKey);
    if (existing) {
      const samePayload =
        existing.kind === 'refund' &&
        existing.entityId === request.walletId &&
        existing.jobId === request.jobId &&
        existing.milestoneId === request.milestoneId &&
        existing.reservationRef === request.reservationRef &&
        existing.amountMicro === Number(request.amountMinor) &&
        existing.currency === request.currency;
      if (samePayload) return mapOperation(existing);
      return this.failedRecord({
        operationKey: request.operationKey,
        kind: 'refund',
        walletId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMinor: request.amountMinor,
        currency: request.currency,
        allocations: [],
        code: 'IDEMPOTENCY_KEY_REUSED',
        reason: `Wallet operation key ${request.operationKey} was already used with a different payload`,
      });
    }
    const amountMicro = toMicroNumber(request.amountMinor);
    if (amountMicro === null) {
      return this.failedRecord({
        operationKey: request.operationKey,
        kind: 'refund',
        walletId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMinor: request.amountMinor,
        currency: request.currency,
        allocations: [],
        code: 'AMOUNT_OUT_OF_RANGE',
        reason: 'Amount exceeds the wallet safe-integer range',
      });
    }
    const validation = this.bank.validateJobRefund({
      entityId: request.walletId,
      reservationRef: request.reservationRef,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      amountMicro,
      currency: request.currency,
    });
    if (!validation.ok) {
      const op = this.bank.failJobOperation({
        operationKey: request.operationKey,
        kind: 'refund',
        entityId: request.walletId,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        reservationRef: request.reservationRef,
        amountMicro,
        currency: request.currency,
        reason: validation.reason,
        code: validation.code,
      });
      return mapOperation(op);
    }
    const railOutcome = await this.rail.refund({
      operationKey: request.operationKey,
      kind: 'refund',
      walletId: request.walletId,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      amountMinor: request.amountMinor,
      currency: request.currency,
    });
    if (railOutcome.status === 'succeeded') {
      try {
        const op = this.bank.refundJobFunds({
          operationKey: request.operationKey,
          entityId: request.walletId,
          reservationRef: request.reservationRef,
          jobId: request.jobId,
          milestoneId: request.milestoneId,
          amountMicro,
          currency: request.currency,
          description: request.description,
        });
        const mapped = mapOperation(op);
        if (mapped.status === 'succeeded' && railOutcome.externalRef) {
          mapped.externalRef = railOutcome.externalRef;
        }
        return mapped;
      } catch (err) {
        if (err instanceof JobWalletError) {
          return this.failedRecord({
            operationKey: request.operationKey,
            kind: 'refund',
            walletId: request.walletId,
            jobId: request.jobId,
            milestoneId: request.milestoneId,
            reservationRef: request.reservationRef,
            amountMinor: request.amountMinor,
            currency: request.currency,
            allocations: [],
            code: err.code,
            reason: err.message,
          });
        }
        throw err;
      }
    }
    if (railOutcome.status === 'pending' || railOutcome.status === 'unknown') {
      const op = this.bank.holdJobFundsPending({
        operationKey: request.operationKey,
        kind: 'refund',
        entityId: request.walletId,
        reservationRef: request.reservationRef,
        jobId: request.jobId,
        milestoneId: request.milestoneId,
        amountMicro,
        currency: request.currency,
        allocations: [],
        externalRef: railOutcome.externalRef,
        status: railOutcome.status,
        reason: railOutcome.reason ?? null,
      });
      return mapOperation(op);
    }
    const op = this.bank.failJobOperation({
      operationKey: request.operationKey,
      kind: 'refund',
      entityId: request.walletId,
      jobId: request.jobId,
      milestoneId: request.milestoneId,
      reservationRef: request.reservationRef,
      amountMicro,
      currency: request.currency,
      reason: railOutcome.reason ?? 'Rail refused the refund',
      code: 'RAIL_FAILED',
    });
    return mapOperation(op);
  }

  async reconcile(operationKey: string): Promise<WalletOperationRecord | null> {
    const existing = this.bank.findJobWalletOperation(operationKey);
    if (!existing) return null;
    if (existing.status !== 'pending' && existing.status !== 'unknown') {
      return mapOperation(existing);
    }
    const outcome = await this.rail.lookup(operationKey);
    if (!outcome) return mapOperation(existing);
    if (outcome.status === 'succeeded') {
      return mapOperation(this.bank.settlePendingJobFunds(operationKey, 'succeeded'));
    }
    if (outcome.status === 'failed') {
      return mapOperation(
        this.bank.settlePendingJobFunds(operationKey, 'failed', outcome.reason ?? undefined)
      );
    }
    return mapOperation(existing);
  }
}

export interface EscrowPolicyCheck {
  rule: string;
  passed: boolean;
  detail: string;
}

export interface EscrowOutcome {
  status: 'succeeded' | 'failed' | 'pending' | 'unknown';
  code: string | null;
  reason: string | null;
  reservationRef: string | null;
  transactionRefs: string[];
  externalRef: string | null;
  externalState: 'not-applicable' | 'pending' | 'confirmed' | 'failed' | 'unknown';
  balanceAfter: WalletBalance | null;
  policyRevision: number | null;
  checks: EscrowPolicyCheck[];
  operation: WalletOperationRecord | null;
}

export interface ApprovalCheckResult {
  ok: boolean;
  code: string | null;
  reason: string | null;
  distinctApprovers: number;
}

export function requiredApprovalsFor(
  action: 'fund' | 'release',
  amountMinor: string,
  policy: WalletPolicy
): number {
  const base = action === 'fund' ? policy.fundingApprovalsRequired : policy.releaseApprovalsRequired;
  if (base <= 0) return 0;
  const threshold = parseAmountMinor(policy.approvalThresholdMinor);
  if (threshold > 0n && parseAmountMinor(amountMinor) < threshold) return 1;
  return base;
}

/**
 * Verify a wallet-policy approval set against the exact action binding.
 * Every supplied approval must be valid; distinct authorized approvers must
 * meet the required count; consumed, expired, replayed, stale-policy or
 * mismatched approvals refuse the whole set.
 */
export function verifyApprovalSet(input: {
  approvals: ApprovalDecision[];
  required: number;
  expected: ApprovalBinding;
  policy: WalletPolicy;
  now: Date;
  requesterPrincipalId: string;
}): ApprovalCheckResult {
  const expectedDigest = approvalBindingDigest(input.expected);
  const approvers = new Set<string>();
  for (const approval of input.approvals) {
    if (approval.decision !== 'approve') {
      return {
        ok: false,
        code: 'APPROVAL_REJECTED',
        reason: `Approval ${approval.approval_id} is a rejection`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.consumed_at !== null) {
      return {
        ok: false,
        code: 'APPROVAL_REPLAYED',
        reason: `Approval ${approval.approval_id} was already consumed by ${approval.consumed_by_operation ?? 'another operation'}`,
        distinctApprovers: approvers.size,
      };
    }
    if (Date.parse(approval.expires_at) <= input.now.getTime()) {
      return {
        ok: false,
        code: 'APPROVAL_EXPIRED',
        reason: `Approval ${approval.approval_id} has expired`,
        distinctApprovers: approvers.size,
      };
    }
    if (Date.parse(approval.issued_at) > input.now.getTime() + 60_000) {
      return {
        ok: false,
        code: 'APPROVAL_NOT_YET_VALID',
        reason: `Approval ${approval.approval_id} is issued in the future`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.binding.policy_revision !== input.policy.policyRevision) {
      return {
        ok: false,
        code: 'APPROVAL_STALE_POLICY',
        reason: `Approval ${approval.approval_id} binds policy revision ${approval.binding.policy_revision}; wallet is at ${input.policy.policyRevision}`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.input_digest !== expectedDigest || !canonicalEqual(approval.binding, input.expected)) {
      return {
        ok: false,
        code: 'APPROVAL_BINDING_MISMATCH',
        reason: `Approval ${approval.approval_id} does not bind this exact action`,
        distinctApprovers: approvers.size,
      };
    }
    if (!input.policy.approverIds.includes(approval.approver_id)) {
      return {
        ok: false,
        code: 'APPROVER_NOT_AUTHORIZED',
        reason: `Approver ${approval.approver_id} is not authorized by the wallet policy`,
        distinctApprovers: approvers.size,
      };
    }
    if ((approval.approver_kind as string) === 'model') {
      return {
        ok: false,
        code: 'MODEL_APPROVAL_FORBIDDEN',
        reason: 'A model signature is not a responsible person approval',
        distinctApprovers: approvers.size,
      };
    }
    approvers.add(approval.approver_id);
  }
  if (approvers.size < input.required) {
    return {
      ok: false,
      code: 'INSUFFICIENT_APPROVALS',
      reason: `Action requires ${input.required} distinct authorized approval(s); got ${approvers.size}`,
      distinctApprovers: approvers.size,
    };
  }
  return { ok: true, code: null, reason: null, distinctApprovers: approvers.size };
}

/** Verify party approvals (e.g. mutual refund/cancellation) bound to the exact action. */
export function verifyPartyApprovalSet(input: {
  approvals: ApprovalDecision[];
  requiredApproverIds: string[];
  expected: ApprovalBinding;
  policyRevision: number;
  now: Date;
}): ApprovalCheckResult {
  const expectedDigest = approvalBindingDigest(input.expected);
  const approvers = new Set<string>();
  for (const approval of input.approvals) {
    if (approval.decision !== 'approve') {
      return {
        ok: false,
        code: 'APPROVAL_REJECTED',
        reason: `Approval ${approval.approval_id} is a rejection`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.consumed_at !== null) {
      return {
        ok: false,
        code: 'APPROVAL_REPLAYED',
        reason: `Approval ${approval.approval_id} was already consumed`,
        distinctApprovers: approvers.size,
      };
    }
    if (Date.parse(approval.expires_at) <= input.now.getTime()) {
      return {
        ok: false,
        code: 'APPROVAL_EXPIRED',
        reason: `Approval ${approval.approval_id} has expired`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.binding.policy_revision !== input.policyRevision) {
      return {
        ok: false,
        code: 'APPROVAL_STALE_POLICY',
        reason: `Approval ${approval.approval_id} binds policy revision ${approval.binding.policy_revision}`,
        distinctApprovers: approvers.size,
      };
    }
    if (approval.input_digest !== expectedDigest || !canonicalEqual(approval.binding, input.expected)) {
      return {
        ok: false,
        code: 'APPROVAL_BINDING_MISMATCH',
        reason: `Approval ${approval.approval_id} does not bind this exact action`,
        distinctApprovers: approvers.size,
      };
    }
    if ((approval.approver_kind as string) === 'model') {
      return {
        ok: false,
        code: 'MODEL_APPROVAL_FORBIDDEN',
        reason: 'A model signature is not a responsible person approval',
        distinctApprovers: approvers.size,
      };
    }
    approvers.add(approval.approver_id);
  }
  const missing = input.requiredApproverIds.filter((id) => !approvers.has(id));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'INSUFFICIENT_APPROVALS',
      reason: `Missing required approval(s) from ${missing.join(', ')}`,
      distinctApprovers: approvers.size,
    };
  }
  return { ok: true, code: null, reason: null, distinctApprovers: approvers.size };
}

function refusal(code: string, reason: string, checks: EscrowPolicyCheck[]): EscrowOutcome {
  return {
    status: 'failed',
    code,
    reason,
    reservationRef: null,
    transactionRefs: [],
    externalRef: null,
    externalState: 'failed',
    balanceAfter: null,
    policyRevision: null,
    checks,
    operation: null,
  };
}

function outcomeFromOperation(
  op: WalletOperationRecord,
  checks: EscrowPolicyCheck[],
  policyRevision: number | null = null
): EscrowOutcome {
  return {
    status: op.status,
    code: op.code,
    reason: op.reason,
    reservationRef: op.reservationRef,
    transactionRefs: op.transactionRefs,
    externalRef: op.externalRef,
    externalState: op.externalState,
    balanceAfter: op.balanceAfter,
    policyRevision,
    checks,
    operation: op,
  };
}

export function escrowOutcomeFromOperation(op: WalletOperationRecord): EscrowOutcome {
  return outcomeFromOperation(op, []);
}

function codeForCheck(rule: string): string {
  switch (rule) {
    case 'Wallet Owner':
      return 'WALLET_NOT_OWNED';
    case 'Wallet Currency':
      return 'CURRENCY_MISMATCH';
    case 'Approval Policy':
      return 'APPROVAL_POLICY_MISMATCH';
    case 'Emergency Kill Switch':
      return 'KILL_SWITCH_ACTIVE';
    case 'Per-Transaction Cap':
      return 'PER_TX_CAP_EXCEEDED';
    case 'Daily Spend Cap':
      return 'DAILY_CAP_EXCEEDED';
    case 'Treasury Solvency':
      return 'INSUFFICIENT_FUNDS';
    case 'Approvals':
      return 'INSUFFICIENT_APPROVALS';
    default:
      return 'POLICY_DENIED';
  }
}

/**
 * Escrow policy layer: validates zero-rake conservation, wallet policy,
 * approvals and caps before delegating the actual movement to the wallet.
 */
export class OrderEscrow {
  constructor(
    private readonly wallet: WalletPort,
    private readonly clock: () => Date = () => new Date()
  ) {}

  async reserve(input: {
    operationKey: string;
    order: JobOrder;
    amountMinor: string;
    approvals: ApprovalDecision[];
  }): Promise<EscrowOutcome> {
    const checks: EscrowPolicyCheck[] = [];
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', checks);
    try {
      assertZeroRake(accepted);
    } catch (err) {
      return refusal(
        err instanceof OrderValidationError ? err.code : 'ZERO_RAKE_VIOLATION',
        (err as Error).message,
        checks
      );
    }
    if (input.amountMinor !== accepted.amount.amount_minor) {
      return refusal(
        'AMOUNT_MISMATCH',
        'Full reservation must equal the accepted job amount',
        checks
      );
    }
    const policy = await this.wallet.getPolicy(input.order.requester.wallet_id);
    if (!policy) {
      return refusal('WALLET_NOT_FOUND', `Wallet ${input.order.requester.wallet_id} not found`, checks);
    }
    const balance = await this.wallet.getBalance(input.order.requester.wallet_id);
    if (!balance) {
      return refusal('WALLET_NOT_FOUND', `Wallet ${input.order.requester.wallet_id} not found`, checks);
    }
    const amount = parseAmountMinor(input.amountMinor);
    const ownerOk = policy.ownerPrincipalId === input.order.requester.principal_id;
    checks.push({
      rule: 'Wallet Owner',
      passed: ownerOk,
      detail: ownerOk
        ? `Wallet owned by ${policy.ownerPrincipalId}`
        : `Wallet is owned by ${policy.ownerPrincipalId}, not ${input.order.requester.principal_id}`,
    });
    const currencyOk = policy.currency === accepted.amount.currency;
    checks.push({
      rule: 'Wallet Currency',
      passed: currencyOk,
      detail: `wallet ${policy.currency} / job ${accepted.amount.currency}`,
    });
    const policyRefOk = policy.approvalPolicyId === input.order.requester.approval_policy_id;
    checks.push({
      rule: 'Approval Policy',
      passed: policyRefOk,
      detail: policyRefOk
        ? `policy ${policy.approvalPolicyId}`
        : `expected ${policy.approvalPolicyId}, got ${input.order.requester.approval_policy_id}`,
    });
    checks.push({
      rule: 'Emergency Kill Switch',
      passed: !policy.killSwitchActive,
      detail: policy.killSwitchActive ? 'ACTIVE — job funding frozen' : 'Disarmed',
    });
    const perTxOk = amount <= parseAmountMinor(policy.perTransactionLimitMinor);
    checks.push({
      rule: 'Per-Transaction Cap',
      passed: perTxOk,
      detail: `${amount} <= ${policy.perTransactionLimitMinor}`,
    });
    const committed =
      parseAmountMinor(policy.dailySpentMinor) +
      parseAmountMinor(balance.reservedMinor) +
      parseAmountMinor(balance.pendingMinor) +
      amount;
    const dailyOk = committed <= parseAmountMinor(policy.dailyLimitMinor);
    checks.push({
      rule: 'Daily Spend Cap',
      passed: dailyOk,
      detail: `${committed} / ${policy.dailyLimitMinor} (includes reserved and pending)`,
    });
    const balanceOk = parseAmountMinor(balance.availableMinor) >= amount;
    checks.push({
      rule: 'Treasury Solvency',
      passed: balanceOk,
      detail: `available ${balance.availableMinor} >= ${amount}`,
    });
    const failed = checks.find((c) => !c.passed);
    if (failed) return refusal(codeForCheck(failed.rule), `${failed.rule}: ${failed.detail}`, checks);

    const expected: ApprovalBinding = {
      action: 'fund',
      job_id: input.order.job_id,
      milestone_id: null,
      amount_minor: input.amountMinor,
      currency: accepted.amount.currency,
      beneficiary_ids: accepted.beneficiary_allocations.map((a) => a.beneficiary_id).sort(),
      wallet_id: input.order.requester.wallet_id,
      terms_digest: accepted.accepted_terms_digest,
      policy_revision: policy.policyRevision,
    };
    const required = requiredApprovalsFor('fund', input.amountMinor, policy);
    const approvalCheck = verifyApprovalSet({
      approvals: input.approvals,
      required,
      expected,
      policy,
      now: this.clock(),
      requesterPrincipalId: input.order.requester.principal_id,
    });
    checks.push({
      rule: 'Approvals',
      passed: approvalCheck.ok,
      detail: approvalCheck.ok
        ? `${approvalCheck.distinctApprovers}/${required} distinct approval(s)`
        : approvalCheck.reason ?? 'Approvals insufficient',
    });
    if (!approvalCheck.ok) {
      return refusal(approvalCheck.code ?? 'INSUFFICIENT_APPROVALS', approvalCheck.reason ?? 'Approvals insufficient', checks);
    }
    const op = await this.wallet.reserve({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      jobId: input.order.job_id,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      beneficiaryIds: accepted.beneficiary_allocations.map((a) => a.beneficiary_id),
      beneficiaryWallets: accepted.beneficiary_allocations.map((a) => a.wallet_id),
      description: `Reserved for job ${input.order.job_id}`,
    });
    return outcomeFromOperation(op, checks, policy.policyRevision);
  }

  async release(input: {
    operationKey: string;
    order: JobOrder;
    milestone: MilestoneRecord;
    amountMinor: string;
    approvals: ApprovalDecision[];
  }): Promise<EscrowOutcome> {
    const checks: EscrowPolicyCheck[] = [];
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', checks);
    try {
      assertZeroRake(accepted);
    } catch (err) {
      return refusal(
        err instanceof OrderValidationError ? err.code : 'ZERO_RAKE_VIOLATION',
        (err as Error).message,
        checks
      );
    }
    const milestoneAmount = parseAmountMinor(input.milestone.amount.amount_minor);
    const already =
      parseAmountMinor(input.milestone.released_amount_minor) +
      parseAmountMinor(input.milestone.refunded_amount_minor);
    const remaining = milestoneAmount - already;
    const amount = parseAmountMinor(input.amountMinor);
    if (amount <= 0n) return refusal('INVALID_AMOUNT', 'Release amount must be greater than zero', checks);
    if (amount > remaining) {
      return refusal(
        'MILESTONE_OVER_ALLOCATED',
        `Release ${amount} exceeds milestone remaining ${remaining}`,
        checks
      );
    }
    if (!input.order.escrow_ref) {
      return refusal('NOT_RESERVED', 'Order has no escrow reservation', checks);
    }
    let allocations: BeneficiaryAllocation[];
    try {
      allocations = allocateAmount(
        accepted.beneficiary_allocations,
        amount,
        parseAmountMinor(accepted.amount.amount_minor)
      );
    } catch (err) {
      return refusal(
        err instanceof OrderValidationError ? err.code : 'ALLOCATION_SUM_MISMATCH',
        (err as Error).message,
        checks
      );
    }
    const allocationSum = allocations.reduce(
      (sum, a) => sum + parseAmountMinor(a.amount.amount_minor),
      0n
    );
    if (allocationSum !== amount) {
      return refusal('ALLOCATION_SUM_MISMATCH', 'Release allocations do not sum to the release amount', checks);
    }
    if (allocations.some((a) => !(ALLOWED_BENEFICIARY_ROLES as readonly string[]).includes(a.role))) {
      return refusal('PLATFORM_ALLOCATION_FORBIDDEN', 'Release contains a non-beneficiary allocation', checks);
    }
    const policy = await this.wallet.getPolicy(input.order.requester.wallet_id);
    if (!policy) {
      return refusal('WALLET_NOT_FOUND', `Wallet ${input.order.requester.wallet_id} not found`, checks);
    }
    const ownerOk = policy.ownerPrincipalId === input.order.requester.principal_id;
    checks.push({
      rule: 'Wallet Owner',
      passed: ownerOk,
      detail: ownerOk ? `Wallet owned by ${policy.ownerPrincipalId}` : 'Wallet owner mismatch',
    });
    const currencyOk = policy.currency === accepted.amount.currency;
    checks.push({
      rule: 'Wallet Currency',
      passed: currencyOk,
      detail: `wallet ${policy.currency} / job ${accepted.amount.currency}`,
    });
    checks.push({
      rule: 'Emergency Kill Switch',
      passed: !policy.killSwitchActive,
      detail: policy.killSwitchActive ? 'ACTIVE — job settlement frozen' : 'Disarmed',
    });
    const failed = checks.find((c) => !c.passed);
    if (failed) return refusal(codeForCheck(failed.rule), `${failed.rule}: ${failed.detail}`, checks);

    const expected: ApprovalBinding = {
      action: 'release',
      job_id: input.order.job_id,
      milestone_id: input.milestone.milestone_id,
      amount_minor: input.amountMinor,
      currency: accepted.amount.currency,
      beneficiary_ids: allocations.map((a) => a.beneficiary_id).sort(),
      wallet_id: input.order.requester.wallet_id,
      terms_digest: accepted.accepted_terms_digest,
      policy_revision: policy.policyRevision,
    };
    const required = requiredApprovalsFor('release', input.amountMinor, policy);
    const approvalCheck = verifyApprovalSet({
      approvals: input.approvals,
      required,
      expected,
      policy,
      now: this.clock(),
      requesterPrincipalId: input.order.requester.principal_id,
    });
    checks.push({
      rule: 'Approvals',
      passed: approvalCheck.ok,
      detail: approvalCheck.ok
        ? `${approvalCheck.distinctApprovers}/${required} distinct approval(s)`
        : approvalCheck.reason ?? 'Approvals insufficient',
    });
    if (!approvalCheck.ok) {
      return refusal(approvalCheck.code ?? 'INSUFFICIENT_APPROVALS', approvalCheck.reason ?? 'Approvals insufficient', checks);
    }
    const op = await this.wallet.release({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      reservationRef: input.order.escrow_ref,
      jobId: input.order.job_id,
      milestoneId: input.milestone.milestone_id,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      allocations: allocations.map((a) => ({
        beneficiaryId: a.beneficiary_id,
        walletId: a.wallet_id,
        role: a.role,
        amountMinor: a.amount.amount_minor,
      })),
      description: `Released for job ${input.order.job_id} milestone ${input.milestone.milestone_id}`,
    });
    return outcomeFromOperation(op, checks, policy.policyRevision);
  }

  async refund(input: {
    operationKey: string;
    order: JobOrder;
    milestone: MilestoneRecord | null;
    amountMinor: string;
  }): Promise<EscrowOutcome> {
    const checks: EscrowPolicyCheck[] = [];
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', checks);
    const amount = parseAmountMinor(input.amountMinor);
    if (amount <= 0n) return refusal('INVALID_AMOUNT', 'Refund amount must be greater than zero', checks);
    if (!input.order.escrow_ref) {
      return refusal('NOT_RESERVED', 'Order has no escrow reservation', checks);
    }
    if (input.milestone) {
      const milestoneAmount = parseAmountMinor(input.milestone.amount.amount_minor);
      const already =
        parseAmountMinor(input.milestone.released_amount_minor) +
        parseAmountMinor(input.milestone.refunded_amount_minor);
      const remaining = milestoneAmount - already;
      if (amount > remaining) {
        return refusal(
          'MILESTONE_OVER_ALLOCATED',
          `Refund ${amount} exceeds milestone remaining ${remaining}`,
          checks
        );
      }
    } else {
      const reservation = await this.wallet.getReservation(input.order.escrow_ref);
      if (!reservation) return refusal('RESERVATION_NOT_FOUND', 'Reservation not found', checks);
      if (amount > parseAmountMinor(reservation.remainingMinor)) {
        return refusal(
          'INSUFFICIENT_RESERVED',
          `Refund ${amount} exceeds reservation remaining ${reservation.remainingMinor}`,
          checks
        );
      }
    }
    const op = await this.wallet.refund({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      reservationRef: input.order.escrow_ref,
      jobId: input.order.job_id,
      milestoneId: input.milestone ? input.milestone.milestone_id : null,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      description: `Refunded for job ${input.order.job_id} milestone ${input.milestone ? input.milestone.milestone_id : 'job'}`,
    });
    return outcomeFromOperation(op, checks);
  }

  /**
   * Release under an explicit pre-authorization recorded in the accepted terms
   * (auto-release on review expiry) or in a resolver's dispute resolution.
   * Still enforces zero-rake conservation, wallet ownership, currency and the
   * kill switch; only the approval-set check is replaced by that authorization.
   */
  async releasePreAuthorized(input: {
    operationKey: string;
    order: JobOrder;
    milestone: MilestoneRecord;
    amountMinor: string;
  }): Promise<EscrowOutcome> {
    const checks: EscrowPolicyCheck[] = [];
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', checks);
    try {
      assertZeroRake(accepted);
    } catch (err) {
      return refusal(
        err instanceof OrderValidationError ? err.code : 'ZERO_RAKE_VIOLATION',
        (err as Error).message,
        checks
      );
    }
    const milestoneAmount = parseAmountMinor(input.milestone.amount.amount_minor);
    const already =
      parseAmountMinor(input.milestone.released_amount_minor) +
      parseAmountMinor(input.milestone.refunded_amount_minor);
    const remaining = milestoneAmount - already;
    const amount = parseAmountMinor(input.amountMinor);
    if (amount <= 0n) return refusal('INVALID_AMOUNT', 'Release amount must be greater than zero', checks);
    if (amount > remaining) {
      return refusal(
        'MILESTONE_OVER_ALLOCATED',
        `Release ${amount} exceeds milestone remaining ${remaining}`,
        checks
      );
    }
    if (!input.order.escrow_ref) {
      return refusal('NOT_RESERVED', 'Order has no escrow reservation', checks);
    }
    let allocations: BeneficiaryAllocation[];
    try {
      allocations = allocateAmount(
        accepted.beneficiary_allocations,
        amount,
        parseAmountMinor(accepted.amount.amount_minor)
      );
    } catch (err) {
      return refusal(
        err instanceof OrderValidationError ? err.code : 'ALLOCATION_SUM_MISMATCH',
        (err as Error).message,
        checks
      );
    }
    const allocationSum = allocations.reduce(
      (sum, a) => sum + parseAmountMinor(a.amount.amount_minor),
      0n
    );
    if (allocationSum !== amount) {
      return refusal('ALLOCATION_SUM_MISMATCH', 'Release allocations do not sum to the release amount', checks);
    }
    if (allocations.some((a) => !(ALLOWED_BENEFICIARY_ROLES as readonly string[]).includes(a.role))) {
      return refusal('PLATFORM_ALLOCATION_FORBIDDEN', 'Release contains a non-beneficiary allocation', checks);
    }
    const policy = await this.wallet.getPolicy(input.order.requester.wallet_id);
    if (!policy) {
      return refusal('WALLET_NOT_FOUND', `Wallet ${input.order.requester.wallet_id} not found`, checks);
    }
    const ownerOk = policy.ownerPrincipalId === input.order.requester.principal_id;
    checks.push({
      rule: 'Wallet Owner',
      passed: ownerOk,
      detail: ownerOk ? `Wallet owned by ${policy.ownerPrincipalId}` : 'Wallet owner mismatch',
    });
    const currencyOk = policy.currency === accepted.amount.currency;
    checks.push({
      rule: 'Wallet Currency',
      passed: currencyOk,
      detail: `wallet ${policy.currency} / job ${accepted.amount.currency}`,
    });
    checks.push({
      rule: 'Emergency Kill Switch',
      passed: !policy.killSwitchActive,
      detail: policy.killSwitchActive ? 'ACTIVE — job settlement frozen' : 'Disarmed',
    });
    const failed = checks.find((c) => !c.passed);
    if (failed) return refusal(codeForCheck(failed.rule), `${failed.rule}: ${failed.detail}`, checks);
    const op = await this.wallet.release({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      reservationRef: input.order.escrow_ref,
      jobId: input.order.job_id,
      milestoneId: input.milestone.milestone_id,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      allocations: allocations.map((a) => ({
        beneficiaryId: a.beneficiary_id,
        walletId: a.wallet_id,
        role: a.role,
        amountMinor: a.amount.amount_minor,
      })),
      description: `Released for job ${input.order.job_id} milestone ${input.milestone.milestone_id}`,
    });
    return outcomeFromOperation(op, checks, policy.policyRevision);
  }

  /** Resume an already-authorized reservation after a crash (same operation key). */
  async resumeReserve(input: {
    operationKey: string;
    order: JobOrder;
    amountMinor: string;
  }): Promise<EscrowOutcome> {
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', []);
    const op = await this.wallet.reserve({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      jobId: input.order.job_id,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      beneficiaryIds: accepted.beneficiary_allocations.map((a) => a.beneficiary_id),
      beneficiaryWallets: accepted.beneficiary_allocations.map((a) => a.wallet_id),
      description: `Reserved for job ${input.order.job_id}`,
    });
    return outcomeFromOperation(op, []);
  }

  /** Resume an already-authorized release after a crash (same operation key). */
  async resumeRelease(input: {
    operationKey: string;
    order: JobOrder;
    milestone: MilestoneRecord;
    amountMinor: string;
  }): Promise<EscrowOutcome> {
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', []);
    if (!input.order.escrow_ref) return refusal('NOT_RESERVED', 'Order has no escrow reservation', []);
    const allocations = allocateAmount(
      accepted.beneficiary_allocations,
      parseAmountMinor(input.amountMinor),
      parseAmountMinor(accepted.amount.amount_minor)
    );
    const op = await this.wallet.release({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      reservationRef: input.order.escrow_ref,
      jobId: input.order.job_id,
      milestoneId: input.milestone.milestone_id,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      allocations: allocations.map((a) => ({
        beneficiaryId: a.beneficiary_id,
        walletId: a.wallet_id,
        role: a.role,
        amountMinor: a.amount.amount_minor,
      })),
      description: `Released for job ${input.order.job_id} milestone ${input.milestone.milestone_id}`,
    });
    return outcomeFromOperation(op, []);
  }

  /** Resume an already-authorized refund after a crash (same operation key). */
  async resumeRefund(input: {
    operationKey: string;
    order: JobOrder;
    milestoneId: string | null;
    amountMinor: string;
  }): Promise<EscrowOutcome> {
    const accepted = input.order.accepted_terms;
    if (!accepted) return refusal('NOT_ACCEPTED', 'Order has no accepted terms', []);
    if (!input.order.escrow_ref) return refusal('NOT_RESERVED', 'Order has no escrow reservation', []);
    const op = await this.wallet.refund({
      operationKey: input.operationKey,
      walletId: input.order.requester.wallet_id,
      reservationRef: input.order.escrow_ref,
      jobId: input.order.job_id,
      milestoneId: input.milestoneId,
      amountMinor: input.amountMinor,
      currency: accepted.amount.currency,
      description: `Refunded for job ${input.order.job_id} milestone ${input.milestoneId ?? 'job'}`,
    });
    return outcomeFromOperation(op, []);
  }

  async reconcile(operationKey: string): Promise<WalletOperationRecord | null> {
    return this.wallet.reconcile(operationKey);
  }
}
