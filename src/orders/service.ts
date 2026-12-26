/**
 * Order service: the typed application layer over the event-sourced store,
 * the pinned `dirgha.job.v1` validator, the lifecycle state machine and the
 * escrow/wallet port.
 *
 * Every command:
 *   - authenticates an actor principal (the route layer resolves it),
 *   - requires an Idempotency-Key and refuses reuse with a different payload,
 *   - requires an explicit expected revision for state transitions,
 *   - emits immutable events (and public events only for public projections),
 *   - returns the full state envelope (job/funds/execution states, operation
 *     handle, external state, receipt refs, next allowed actions) — never a
 *     bare `{ ok: true }`.
 */

import { randomUUID } from 'node:crypto';
import {
  canonicalDigest,
  verifyCanonicalSignature,
} from './canonical.js';
import {
  BankWalletPort,
  OrderEscrow,
  escrowOutcomeFromOperation,
  requiredApprovalsFor,
  verifyPartyApprovalSet,
  type EscrowOutcome,
  type WalletOperationRecord,
  type WalletPort,
} from './escrow.js';
import {
  DEFAULT_PAGE_LIMIT,
  MAX_APPROVALS,
  MAX_EVIDENCE_REFS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_PAGE_LIMIT,
  ORDER_SCHEMA_VERSION,
  OrderValidationError,
  RECEIPT_SCHEMA,
  allocateAmount,
  approvalBindingDigest,
  approvalSigningPayload,
  assertZeroRake,
  bidDigest,
  bidSigningPayload,
  buildAcceptedTerms,
  buildJobDocument,
  computeAcceptedTermsDigest,
  jobTermsDigest,
  parseAmountMinor,
  validateAcceptedTerms,
  validateApprovalInput,
  validateBeneficiaryAllocations,
  validateBid,
  validateDeliveryInput,
  validateDisputeInput,
  validateJobDraft,
  validatePrincipalInput,
  validatePublicSummary,
  type AcceptedTerms,
  type ApprovalBinding,
  type ApprovalDecision,
  type Bid,
  type BidInput,
  type DeliveryRecord,
  type DisputeRecord,
  type FundingObligation,
  type IdempotencyRecord,
  type JobDocument,
  type JobOrder,
  type JsonObject,
  type MilestoneRecord,
  type OperationRecord,
  type OrderEvent,
  type Principal,
  type PrincipalInput,
  type PublicJobProjection,
  type PublicOrderEvent,
  type ReceiptBundle,
} from './schema.js';
import { OrderStore, OrderStoreError, paginateOrders, type Page } from './store.js';
import {
  TransitionError,
  assertJobTransition,
  assertMilestoneTransition,
  assertOrderInvariants,
  computeFundsState,
  nextJobStateAfterRefund,
  nextJobStateAfterRelease,
  type ActorRole,
  type ExecutionState,
  type ExternalState,
  type FundsState,
  type JobState,
  type OperationStatus,
} from './transitions.js';

export interface Actor {
  principalId: string;
}

export interface CommandResponse {
  job_id: string;
  revision: number;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  operation_id: string | null;
  operation_status: OperationStatus;
  external_state: ExternalState;
  receipt_refs: string[];
  next_allowed_actions: string[];
  [key: string]: unknown;
}

export interface CommandResult {
  status: number;
  body: CommandResponse;
}

export class OrderError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    reason: string,
    public readonly extra: Record<string, unknown> = {}
  ) {
    super(reason);
    this.name = 'OrderError';
  }

  toBody(): Record<string, unknown> {
    return { error: { code: this.code, reason: this.message }, ...this.extra };
  }
}

export interface OrderServiceOptions {
  store?: OrderStore;
  wallet: WalletPort;
  clock?: () => Date;
  idGenerator?: (prefix: string) => string;
}

export interface JobView {
  order: JobOrder;
  bids: Bid[];
  approvals: ApprovalDecision[];
  deliveries: DeliveryRecord[];
  obligations: FundingObligation[];
  operations: OperationRecord[];
  disputes: DisputeRecord[];
  chain_valid: boolean;
  next_allowed_actions: string[];
}

export interface JobSummary {
  job_id: string;
  revision: number;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  visibility: JobOrder['visibility'];
  requester_principal_id: string;
  worker_principal_id: string | null;
  amount_minor: string;
  currency: string;
  milestone_count: number;
  terms_digest: string;
  accepted_terms_digest: string | null;
  created_at: string;
  updated_at: string;
  next_allowed_actions: string[];
}

export interface ListJobsFilter {
  role?: 'buyer' | 'seller' | 'any';
  state?: JobState;
  visibility?: JobOrder['visibility'];
  limit?: number;
  cursor?: string | null;
}

export interface PublicJobsFilter {
  kind?: string;
  jurisdiction?: string;
  party_type?: string;
  limit?: number;
  cursor?: string | null;
}

export interface SubmitBidRequest extends BidInput {}

export interface RecordApprovalRequest {
  approval_id: string;
  action: ApprovalDecision['action'];
  job_id: string;
  milestone_id?: string | null;
  amount_minor: string | number;
  currency: string;
  beneficiary_ids: string[];
  wallet_id: string;
  terms_digest: string;
  policy_revision: number;
  approver_id: string;
  approver_kind: ApprovalDecision['approver_kind'];
  decision: 'approve' | 'reject';
  issued_at: string;
  expires_at: string;
  nonce: string;
  signature: string;
}

export interface FundJobRequest {
  expected_revision: number;
  approval_ids?: string[];
}

export interface SubmitDeliveryRequest {
  expected_revision: number;
  milestone_id: string;
  evidence_refs: string[];
  evidence_digests: string[];
  execution_receipt_digest?: string | null;
  attestation_refs?: string[];
}

export interface VerifyMilestoneRequest {
  expected_revision: number;
  decision: 'accepted' | 'rejected';
  reasons?: string | null;
  evidence_refs?: string[];
}

export interface ReleaseMilestoneRequest {
  expected_revision: number;
  approval_ids?: string[];
  amount_minor?: string | number;
}

export type RefundAuthorization =
  | { kind: 'mutual'; approval_ids: string[] }
  | { kind: 'cancellation' }
  | { kind: 'dispute-resolution'; dispute_id: string };

export interface RefundMilestoneRequest {
  expected_revision: number;
  amount_minor?: string | number;
  authorization: RefundAuthorization;
}

export interface OpenDisputeRequest {
  expected_revision: number;
  reason: string;
  evidence_refs: string[];
  resolver_id: string;
}

export interface ResolveDisputeRequest {
  expected_revision: number;
  release_minor: string | number;
  refund_minor: string | number;
  rationale_ref: string;
}

export interface CancelJobRequest {
  expected_revision: number;
  authorization?: { kind: 'mutual'; approval_ids: string[] };
}

export interface ReconcileRequest {
  expected_revision: number;
}

export function normalizeIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new OrderError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new OrderError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      `Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`
    );
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new OrderError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key contains unsupported characters');
  }
  return key;
}

export function walletOperationKey(
  jobId: string,
  command: 'fund' | 'release' | 'refund' | 'resolve-release' | 'resolve-refund' | 'auto-release',
  milestoneId: string | null,
  idempotencyKey: string
): string {
  return `job:${jobId}:${command}:${milestoneId ?? '-'}:${idempotencyKey}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function asJson(value: unknown): JsonObject {
  return value as unknown as JsonObject;
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripUndefined);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) out[key] = stripUndefined(entry);
    }
    return out;
  }
  return value;
}

function parseOptionalAmount(value: unknown, path: string): bigint | null {
  if (value === undefined || value === null) return null;
  return parseAmountMinor(value, path);
}

export class OrderService {
  readonly store: OrderStore;
  private readonly wallet: WalletPort;
  private readonly escrow: OrderEscrow;
  private readonly clock: () => Date;
  private readonly idGenerator: (prefix: string) => string;

  constructor(options: OrderServiceOptions) {
    this.store = options.store ?? new OrderStore({ clock: options.clock });
    this.wallet = options.wallet;
    this.clock = options.clock ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? ((prefix) => `${prefix}_${randomUUID()}`);
    this.escrow = new OrderEscrow(this.wallet, this.clock);
  }

  private newId(prefix: string): string {
    return this.idGenerator(prefix);
  }

  private nowIso(): string {
    return this.clock().toISOString();
  }

  // -------------------------------------------------------------------------
  // Principals
  // -------------------------------------------------------------------------

  registerPrincipal(input: PrincipalInput | unknown): Principal {
    const now = this.clock();
    let principal: Principal;
    try {
      principal = validatePrincipalInput(input, now);
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (this.store.getPrincipal(principal.principal_id)) {
      throw new OrderError(409, 'DUPLICATE_PRINCIPAL', `Principal ${principal.principal_id} already exists`);
    }
    this.store.append({
      type: 'principal.registered',
      job_id: null,
      actor_id: principal.principal_id,
      actor_role: 'system',
      revision: null,
      payload: { principal: asJson(principal) },
    });
    return principal;
  }

  getPrincipal(principalId: string): Principal | null {
    return this.store.getPrincipal(principalId) ?? null;
  }

  private requirePrincipal(actor: Actor): Principal {
    if (!actor || typeof actor.principalId !== 'string' || actor.principalId.length === 0) {
      throw new OrderError(401, 'UNAUTHENTICATED', 'An authenticated actor principal is required');
    }
    const principal = this.store.getPrincipal(actor.principalId);
    if (!principal) {
      throw new OrderError(403, 'UNKNOWN_PRINCIPAL', `Principal ${actor.principalId} is not registered`);
    }
    return principal;
  }

  // -------------------------------------------------------------------------
  // Error helpers
  // -------------------------------------------------------------------------

  private fromValidationError(err: unknown): OrderError {
    if (err instanceof OrderValidationError) {
      return new OrderError(422, err.code, err.message);
    }
    if (err instanceof TransitionError) {
      return new OrderError(409, err.code, err.message);
    }
    if (err instanceof OrderStoreError) {
      return new OrderError(422, err.code, err.message);
    }
    if (err instanceof OrderError) return err;
    return new OrderError(500, 'INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
  }

  private stateExtra(order: JobOrder): Record<string, unknown> {
    return {
      job_id: order.job_id,
      revision: order.revision,
      job_state: order.job_state,
      funds_state: order.funds_state,
      execution_state: order.execution_state,
    };
  }

  private forbidden(order: JobOrder, reason: string, code = 'FORBIDDEN'): OrderError {
    return new OrderError(403, code, reason, this.stateExtra(order));
  }

  private conflict(order: JobOrder, code: string, reason: string): OrderError {
    return new OrderError(409, code, reason, this.stateExtra(order));
  }

  private requireOrder(jobId: string): JobOrder {
    const order = this.store.getOrder(jobId);
    if (!order) throw new OrderError(404, 'JOB_NOT_FOUND', `Job ${jobId} not found`);
    return order;
  }

  private requireMilestone(order: JobOrder, milestoneId: string): MilestoneRecord {
    const milestone = order.milestones.find((m) => m.milestone_id === milestoneId);
    if (!milestone) {
      throw new OrderError(404, 'MILESTONE_NOT_FOUND', `Milestone ${milestoneId} not found`, this.stateExtra(order));
    }
    return milestone;
  }

  private requireExpectedRevision(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new OrderError(422, 'EXPECTED_REVISION_REQUIRED', 'expected_revision must be a positive integer');
    }
    return value;
  }

  private assertRevision(order: JobOrder, expected: number): void {
    if (order.revision !== expected) {
      throw new OrderError(
        409,
        'STALE_REVISION',
        `Expected revision ${expected} but order ${order.job_id} is at revision ${order.revision}`,
        this.stateExtra(order)
      );
    }
  }

  private requireParty(order: JobOrder, actor: Actor): 'requester' | 'worker' {
    if (actor.principalId === order.requester.principal_id) return 'requester';
    if (order.worker && actor.principalId === order.worker.principal_id) return 'worker';
    throw this.forbidden(order, 'Actor is not a party to this order');
  }

  private normalizeApprovalIds(ids: unknown): string[] {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids)) {
      throw new OrderError(422, 'INVALID_APPROVAL_IDS', 'approval_ids must be an array');
    }
    if (ids.length > MAX_APPROVALS) {
      throw new OrderError(422, 'TOO_MANY_APPROVALS', `At most ${MAX_APPROVALS} approvals are allowed`);
    }
    const out: string[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
        throw new OrderError(422, 'INVALID_APPROVAL_IDS', 'approval_ids must contain non-empty strings');
      }
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  private loadApprovals(order: JobOrder, ids: string[]): ApprovalDecision[] {
    const approvals: ApprovalDecision[] = [];
    for (const id of ids) {
      const approval = this.store.getApproval(id);
      if (!approval) {
        throw new OrderError(404, 'APPROVAL_NOT_FOUND', `Approval ${id} not found`, this.stateExtra(order));
      }
      if (approval.binding.job_id !== order.job_id) {
        throw new OrderError(
          422,
          'APPROVAL_BINDING_MISMATCH',
          `Approval ${id} belongs to a different job`,
          this.stateExtra(order)
        );
      }
      approvals.push(approval);
    }
    return approvals;
  }

  private consumeApprovals(
    approvals: ApprovalDecision[],
    operationId: string,
    actor: Actor,
    revision: number
  ): void {
    const now = this.nowIso();
    for (const approval of approvals) {
      if (approval.consumed_at !== null) continue;
      const consumed: ApprovalDecision = {
        ...approval,
        consumed_at: now,
        consumed_by_operation: operationId,
      };
      this.store.append({
        type: 'approval.consumed',
        job_id: approval.binding.job_id,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision,
        payload: { approval: asJson(consumed) },
      });
    }
  }

  // -------------------------------------------------------------------------
  // Idempotency and response helpers
  // -------------------------------------------------------------------------

  private checkIdempotency(
    actor: Actor,
    key: string,
    command: string,
    jobId: string | null,
    payload: unknown
  ): { existing?: IdempotencyRecord; key: string; requestHash: string } {
    const normalizedKey = normalizeIdempotencyKey(key);
    const requestHash = canonicalDigest(stripUndefined({ command, job_id: jobId, payload }));
    const existing = this.store.getIdempotency(actor.principalId, normalizedKey);
    if (existing && existing.request_hash !== requestHash) {
      throw new OrderError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
        jobId ? { job_id: jobId } : {}
      );
    }
    return { existing, key: normalizedKey, requestHash };
  }

  private recordIdempotency(
    actor: Actor,
    key: string,
    requestHash: string,
    command: string,
    jobId: string | null,
    operationId: string | null,
    status: number,
    body: CommandResponse
  ): void {
    const existing = this.store.getIdempotency(actor.principalId, key);
    const now = this.nowIso();
    const record: IdempotencyRecord = {
      scope: actor.principalId,
      key,
      request_hash: requestHash,
      command,
      job_id: jobId,
      operation_id: operationId,
      response_status: status,
      response_body: asJson(body),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    this.store.append({
      type: 'idempotency.recorded',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: null,
      payload: { record: asJson(record) },
    });
  }

  private replayStored(existing: IdempotencyRecord): CommandResult {
    if (existing.operation_id && existing.job_id) {
      const op = this.store.getOperation(existing.operation_id);
      const order = this.store.getOrder(existing.job_id);
      if (op && order && (op.status === 'pending' || op.status === 'unknown')) {
        const body = (existing.response_body ?? {}) as unknown as CommandResponse;
        return {
          status: 202,
          body: {
            ...body,
            job_id: order.job_id,
            revision: order.revision,
            job_state: order.job_state,
            funds_state: order.funds_state,
            execution_state: order.execution_state,
            operation_id: op.operation_id,
            operation_status: op.status,
            external_state: op.external_state,
          },
        };
      }
    }
    return {
      status: existing.response_status,
      body: (existing.response_body ?? {}) as unknown as CommandResponse,
    };
  }

  private receiptRefsFor(order: JobOrder): string[] {
    const refs = new Set<string>();
    refs.add(`terms:${order.terms_digest}`);
    if (order.accepted_terms_digest) refs.add(`accepted:${order.accepted_terms_digest}`);
    for (const op of this.store.listOperations(order.job_id)) {
      for (const tx of op.transaction_refs) refs.add(`ledger:${tx}`);
    }
    return [...refs];
  }

  private nextAllowedActions(order: JobOrder, actor: Actor): string[] {
    const isRequester = actor.principalId === order.requester.principal_id;
    const isWorker = order.worker?.principal_id === actor.principalId;
    const actions: string[] = [];
    const state = order.job_state;
    if (isRequester) {
      switch (state) {
        case 'draft':
          actions.push('publish', 'revise', 'cancel');
          break;
        case 'published':
          actions.push('accept-bid', 'revise', 'cancel');
          break;
        case 'accepted':
        case 'funding-failed':
          actions.push('fund', 'cancel');
          break;
        case 'funding-pending':
          actions.push('reconcile', 'cancel');
          break;
        case 'funded':
          actions.push('cancel');
          break;
        case 'active':
          actions.push('dispute', 'cancel');
          break;
        case 'milestone-submitted':
        case 'review':
          actions.push('verify', 'dispute');
          break;
        case 'changes-requested':
          actions.push('dispute', 'cancel');
          break;
        case 'review-overdue':
          actions.push('dispute', 'reconcile');
          break;
        case 'release-pending':
          actions.push('release', 'refund', 'dispute');
          break;
        case 'disputed':
          actions.push('withdraw-dispute');
          break;
        case 'unknown':
          actions.push('reconcile');
          break;
        default:
          break;
      }
    }
    if (isWorker) {
      switch (state) {
        case 'active':
        case 'changes-requested':
          actions.push('submit-delivery', 'dispute');
          break;
        case 'milestone-submitted':
        case 'review':
        case 'review-overdue':
        case 'release-pending':
          actions.push('dispute');
          break;
        case 'disputed':
          actions.push('withdraw-dispute');
          break;
        case 'unknown':
          actions.push('reconcile');
          break;
        default:
          break;
      }
    }
    if (state === 'disputed' || state === 'resolution-pending') {
      const disputes = this.store.listDisputes(order.job_id);
      if (disputes.some((d) => d.resolver_id === actor.principalId && d.status !== 'resolved')) {
        actions.push('resolve-dispute');
      }
    }
    return [...new Set(actions)];
  }

  private buildResult(
    order: JobOrder,
    actor: Actor,
    extra: Record<string, unknown>,
    status: number,
    operation?: OperationRecord | null
  ): CommandResult {
    const op =
      operation ??
      (order.last_operation ? this.store.getOperation(order.last_operation.operation_id) : undefined);
    const body: CommandResponse = {
      job_id: order.job_id,
      revision: order.revision,
      job_state: order.job_state,
      funds_state: order.funds_state,
      execution_state: order.execution_state,
      operation_id: op?.operation_id ?? null,
      operation_status: op?.status ?? 'none',
      external_state: op?.external_state ?? 'not-applicable',
      receipt_refs: this.receiptRefsFor(order),
      next_allowed_actions: this.nextAllowedActions(order, actor),
      ...extra,
    };
    return { status, body };
  }

  private persistOrder(
    order: JobOrder,
    actor: Actor,
    role: ActorRole,
    type: 'job.created' | 'job.updated',
    extra: Record<string, unknown> = {}
  ): void {
    assertOrderInvariants(order);
    this.store.append({
      type,
      job_id: order.job_id,
      actor_id: actor.principalId,
      actor_role: role,
      revision: order.revision,
      payload: { order: asJson(order), ...extra },
    });
  }

  private emitPublicUpdate(order: JobOrder): void {
    if (!order.public_projection || !order.public_job_id) return;
    this.store.append({
      type: 'public.job-updated',
      job_id: order.job_id,
      actor_id: 'system',
      actor_role: 'system',
      revision: order.revision,
      public: true,
      payload: { public_job_id: order.public_job_id, projection: asJson(order.public_projection) },
    });
  }

  private closePublicProjection(order: JobOrder): void {
    if (!order.public_projection) return;
    order.public_projection = { ...order.public_projection, status: 'closed' };
  }

  private async syncReservation(order: JobOrder): Promise<void> {
    if (!order.escrow_ref) return;
    const reservation = await this.wallet.getReservation(order.escrow_ref);
    if (!reservation) return;
    order.reservation = {
      reservation_ref: reservation.reservationRef,
      amount_minor: reservation.amountMinor,
      currency: reservation.currency,
      released_minor: reservation.releasedMinor,
      refunded_minor: reservation.refundedMinor,
      pending_minor: reservation.pendingMinor,
      remaining_minor: reservation.remainingMinor,
    };
  }

  private updateObligation(
    order: JobOrder,
    actor: Actor,
    status: FundingObligation['status'],
    transactionRefs: string[],
    failureReason: string | null = null
  ): void {
    const obligations = this.store.listObligations(order.job_id);
    const existing = obligations[0];
    const now = this.nowIso();
    if (!existing) return;
    const updated: FundingObligation = {
      ...existing,
      status,
      transaction_refs: [...new Set([...existing.transaction_refs, ...transactionRefs])],
      failure_reason: failureReason,
      updated_at: now,
    };
    this.store.append({
      type: 'obligation.updated',
      job_id: order.job_id,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: order.revision,
      payload: { obligation: asJson(updated) },
    });
  }

  // -------------------------------------------------------------------------
  // Create / revise / publish
  // -------------------------------------------------------------------------

  async createJob(actor: Actor, input: unknown, idempotencyKey: string): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'create-job', null, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const now = this.clock();
    let draft;
    try {
      draft = validateJobDraft(input, { now });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (draft.requester.principal_id !== actor.principalId) {
      throw new OrderError(403, 'REQUESTER_MISMATCH', 'requester.principal_id must be the authenticated actor');
    }
    const policy = await this.wallet.getPolicy(draft.requester.wallet_id);
    if (!policy) {
      throw new OrderError(422, 'WALLET_NOT_FOUND', `Wallet ${draft.requester.wallet_id} not found`);
    }
    if (policy.ownerPrincipalId !== draft.requester.principal_id) {
      throw new OrderError(
        403,
        'WALLET_NOT_OWNED',
        `Wallet ${draft.requester.wallet_id} is owned by ${policy.ownerPrincipalId}, not ${draft.requester.principal_id}`
      );
    }
    if (policy.approvalPolicyId !== draft.requester.approval_policy_id) {
      throw new OrderError(
        422,
        'APPROVAL_POLICY_MISMATCH',
        `Expected approval_policy_id ${policy.approvalPolicyId}`
      );
    }
    if (policy.currency !== draft.worker_constraints.max_price.currency) {
      throw new OrderError(
        422,
        'CURRENCY_MISMATCH',
        `Wallet settles in ${policy.currency}, job is priced in ${draft.worker_constraints.max_price.currency}`
      );
    }
    const jobId = this.newId('job');
    let doc: JobDocument;
    try {
      doc = buildJobDocument(draft, {
        jobId,
        revision: 1,
        createdAt: now,
        previousRevisionDigest: null,
      });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const termsDigest = jobTermsDigest(doc);
    const order: JobOrder = {
      schema_version: ORDER_SCHEMA_VERSION,
      job_id: jobId,
      revision: 1,
      terms_revision: 1,
      created_at: now.toISOString(),
      created_by: actor.principalId,
      updated_at: now.toISOString(),
      requester: doc.requester,
      terms: doc,
      terms_digest: termsDigest,
      visibility: doc.discovery.visibility,
      job_state: 'draft',
      funds_state: 'unfunded',
      execution_state: 'not-started',
      accepted_bid_id: null,
      accepted_terms: null,
      accepted_terms_digest: null,
      worker: null,
      milestones: [],
      escrow_ref: null,
      dispute_ref: null,
      reservation: null,
      public_projection: null,
      public_job_id: null,
      revision_history: [
        {
          revision: 1,
          terms_digest: termsDigest,
          previous_revision_digest: null,
          created_at: now.toISOString(),
          created_by: actor.principalId,
        },
      ],
      last_operation: null,
    };
    assertOrderInvariants(order);
    this.store.append({
      type: 'job.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'requester',
      revision: 1,
      payload: { order: asJson(order) },
    });
    const result = this.buildResult(
      order,
      actor,
      { terms_digest: termsDigest, terms_revision: 1, visibility: order.visibility },
      201
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'create-job', jobId, null, 201, result.body);
    return result;
  }

  async reviseJob(
    actor: Actor,
    jobId: string,
    input: { expected_revision: number; terms: unknown },
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'revise-job', jobId, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (actor.principalId !== order.requester.principal_id) {
      throw this.forbidden(order, 'Only the requester can revise job terms');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'draft' && order.job_state !== 'published') {
      throw this.conflict(
        order,
        'TERMS_IMMUTABLE_AFTER_ACCEPTANCE',
        `Terms cannot be revised in state ${order.job_state}; a post-acceptance change needs dual agreement`
      );
    }
    const now = this.clock();
    let draft;
    try {
      draft = validateJobDraft(input.terms, { now });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (draft.requester.principal_id !== order.requester.principal_id) {
      throw new OrderError(422, 'REQUESTER_IMMUTABLE', 'requester.principal_id cannot change on revision');
    }
    if (draft.requester.wallet_id !== order.requester.wallet_id) {
      throw new OrderError(422, 'REQUESTER_IMMUTABLE', 'requester.wallet_id cannot change on revision');
    }
    if (draft.discovery.visibility !== order.visibility) {
      throw new OrderError(
        422,
        'VISIBILITY_CHANGE_REQUIRES_PUBLISH',
        'visibility cannot change on revision; publish a new listing instead'
      );
    }
    const nextRevision = order.terms_revision + 1;
    let doc: JobDocument;
    try {
      doc = buildJobDocument(draft, {
        jobId,
        revision: nextRevision,
        createdAt: now,
        previousRevisionDigest: order.terms_digest,
      });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const termsDigest = jobTermsDigest(doc);
    const updated = clone(order);
    assertJobTransition(updated.job_state, updated.job_state, 'revise');
    updated.terms = doc;
    updated.terms_digest = termsDigest;
    updated.terms_revision = nextRevision;
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    updated.revision_history.push({
      revision: nextRevision,
      terms_digest: termsDigest,
      previous_revision_digest: order.terms_digest,
      created_at: now.toISOString(),
      created_by: actor.principalId,
    });
    // Bids bound to the previous terms digest are stale and cannot be accepted.
    for (const bid of this.store.listBids(jobId)) {
      if (bid.status === 'submitted' && bid.terms_digest !== termsDigest) {
        const superseded: Bid = { ...bid, status: 'superseded' };
        this.store.append({
          type: 'bid.status-changed',
          job_id: jobId,
          actor_id: actor.principalId,
          actor_role: 'requester',
          revision: updated.revision,
          payload: { bid: asJson(superseded) },
        });
      }
    }
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'revise',
      terms_digest: termsDigest,
      terms_revision: nextRevision,
    });
    const result = this.buildResult(
      updated,
      actor,
      { terms_digest: termsDigest, terms_revision: nextRevision, previous_revision_digest: order.terms_digest },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'revise-job', jobId, null, 200, result.body);
    return result;
  }

  async publishJob(
    actor: Actor,
    jobId: string,
    input: { expected_revision: number; public_summary?: { title: string; summary: string } | null },
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'publish-job', jobId, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (actor.principalId !== order.requester.principal_id) {
      throw this.forbidden(order, 'Only the requester can publish this job');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'draft') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot publish a job in state ${order.job_state}`);
    }
    const now = this.clock();
    if (Date.parse(order.terms.expires_at) <= now.getTime()) {
      throw this.conflict(order, 'JOB_EXPIRED', 'Job expires_at has passed');
    }
    const updated = clone(order);
    assertJobTransition(updated.job_state, 'published', 'publish');
    updated.job_state = 'published';
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    let publicJobId: string | null = null;
    if (updated.visibility === 'public') {
      if (!input.public_summary) {
        throw new OrderError(
          422,
          'PUBLIC_SUMMARY_REQUIRED',
          'Publishing a public job requires an approved public_summary { title, summary }'
        );
      }
      let summary;
      try {
        summary = validatePublicSummary(input.public_summary);
      } catch (err) {
        throw this.fromValidationError(err);
      }
      publicJobId = this.newId('pub');
      const projection: PublicJobProjection = {
        public_job_id: publicJobId,
        title: summary.title,
        summary: summary.summary,
        fulfillment_kind: updated.terms.fulfillment.kind,
        budget: {
          max_amount_minor: updated.terms.worker_constraints.max_price.amount_minor,
          currency: updated.terms.worker_constraints.max_price.currency,
        },
        jurisdictions: [...updated.terms.worker_constraints.jurisdictions],
        party_types: [...updated.terms.worker_constraints.party_types],
        milestone_count: updated.terms.milestones.length,
        delivery_deadline: updated.terms.fulfillment.delivery_deadline,
        review_deadline: updated.terms.acceptance.review_deadline,
        zero_rake: true,
        platform_fee_minor: '0',
        payment_rail: updated.terms.payment.rail,
        visibility: 'public',
        published_at: now.toISOString(),
        expires_at: updated.terms.expires_at,
        status: 'open',
      };
      updated.public_job_id = publicJobId;
      updated.public_projection = projection;
    } else if (input.public_summary) {
      throw new OrderError(
        422,
        'PUBLIC_SUMMARY_NOT_ALLOWED',
        'public_summary is only allowed when discovery.visibility is public'
      );
    }
    this.persistOrder(updated, actor, 'requester', 'job.updated', { action: 'publish' });
    if (updated.public_projection && publicJobId) {
      this.store.append({
        type: 'public.job-published',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'requester',
        revision: updated.revision,
        public: true,
        payload: { public_job_id: publicJobId, projection: asJson(updated.public_projection) },
      });
    }
    const result = this.buildResult(
      updated,
      actor,
      { visibility: updated.visibility, public_job_id: publicJobId },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'publish-job', jobId, null, 200, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Bids and acceptance
  // -------------------------------------------------------------------------

  async submitBid(
    actor: Actor,
    jobId: string,
    input: unknown,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'submit-bid', jobId, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (order.job_state !== 'published') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Bids are only accepted while the job is published (state ${order.job_state})`);
    }
    const now = this.clock();
    if (Date.parse(order.terms.expires_at) <= now.getTime()) {
      throw this.conflict(order, 'JOB_EXPIRED', 'Job expires_at has passed');
    }
    let bid: Bid;
    try {
      bid = validateBid(input, order.terms, { now, createdBy: actor.principalId });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (bid.worker.principal_id !== actor.principalId) {
      throw this.forbidden(order, 'Bid worker.principal_id must be the authenticated actor', 'BID_ACTOR_MISMATCH');
    }
    if (this.store.getBid(bid.bid_id)) {
      throw new OrderError(409, 'DUPLICATE_BID_ID', `Bid ${bid.bid_id} already exists`, this.stateExtra(order));
    }
    const principal = this.store.getPrincipal(bid.worker.principal_id);
    if (!principal) {
      throw new OrderError(403, 'UNKNOWN_PRINCIPAL', `Principal ${bid.worker.principal_id} is not registered`);
    }
    if (principal.kind !== bid.worker.party_type) {
      throw new OrderError(
        403,
        'PARTY_TYPE_MISMATCH',
        `Principal ${principal.principal_id} is registered as ${principal.kind}, not ${bid.worker.party_type}`
      );
    }
    if (!principal.public_key_pem) {
      throw new OrderError(403, 'SIGNING_KEY_MISSING', `Principal ${principal.principal_id} has no signing key`);
    }
    if (!verifyCanonicalSignature(bidSigningPayload(bid), bid.signature, principal.public_key_pem)) {
      throw new OrderError(422, 'SIGNATURE_INVALID', 'Bid signature does not verify against the worker principal key');
    }
    const workerWallet = await this.wallet.getPolicy(bid.worker.wallet_id);
    if (!workerWallet) {
      throw new OrderError(422, 'WALLET_NOT_FOUND', `Worker wallet ${bid.worker.wallet_id} not found`);
    }
    if (workerWallet.ownerPrincipalId !== bid.worker.principal_id) {
      throw new OrderError(
        403,
        'WALLET_NOT_OWNED',
        `Worker wallet ${bid.worker.wallet_id} is not owned by ${bid.worker.principal_id}`
      );
    }
    if (workerWallet.currency !== bid.amount.currency) {
      throw new OrderError(422, 'CURRENCY_MISMATCH', `Worker wallet settles in ${workerWallet.currency}`);
    }
    for (const allocation of bid.beneficiary_allocations) {
      const wallet = await this.wallet.getPolicy(allocation.wallet_id);
      if (!wallet) {
        throw new OrderError(
          422,
          'UNKNOWN_BENEFICIARY_WALLET',
          `Beneficiary wallet ${allocation.wallet_id} not found`
        );
      }
      if (wallet.currency !== bid.amount.currency) {
        throw new OrderError(
          422,
          'CURRENCY_MISMATCH',
          `Beneficiary wallet ${allocation.wallet_id} settles in ${wallet.currency}`
        );
      }
    }
    this.store.append({
      type: 'bid.submitted',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'worker',
      revision: order.revision,
      payload: { bid: asJson(bid) },
    });
    const result = this.buildResult(
      order,
      actor,
      {
        bid_id: bid.bid_id,
        bid_digest: bidDigest(bid),
        terms_digest: bid.terms_digest,
        amount: bid.amount,
        bid_status: bid.status,
      },
      201
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'submit-bid', jobId, null, 201, result.body);
    return result;
  }

  async acceptBid(
    actor: Actor,
    jobId: string,
    bidId: string,
    input: { expected_revision: number },
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'accept-bid', jobId, { bid_id: bidId, ...input });
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (actor.principalId !== order.requester.principal_id) {
      throw this.forbidden(order, 'Only the requester can accept a bid');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'published') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot accept a bid in state ${order.job_state}`);
    }
    const now = this.clock();
    if (Date.parse(order.terms.expires_at) <= now.getTime()) {
      throw this.conflict(order, 'JOB_EXPIRED', 'Job expires_at has passed');
    }
    const bid = this.store.getBid(bidId);
    if (!bid || bid.job_id !== jobId) {
      throw new OrderError(404, 'BID_NOT_FOUND', `Bid ${bidId} not found for job ${jobId}`, this.stateExtra(order));
    }
    if (bid.status !== 'submitted') {
      throw this.conflict(order, 'BID_NOT_ACTIVE', `Bid ${bidId} is ${bid.status}, not submitted`);
    }
    if (Date.parse(bid.validity.valid_until) <= now.getTime()) {
      throw this.conflict(order, 'BID_EXPIRED', `Bid ${bidId} expired at ${bid.validity.valid_until}`);
    }
    if (bid.terms_digest !== order.terms_digest || bid.job_revision !== order.terms_revision) {
      throw this.conflict(order, 'BID_STALE_TERMS', `Bid ${bidId} binds different job terms`);
    }
    const principal = this.store.getPrincipal(bid.worker.principal_id);
    if (!principal?.public_key_pem) {
      throw new OrderError(403, 'SIGNING_KEY_MISSING', `Worker principal ${bid.worker.principal_id} has no signing key`);
    }
    if (!verifyCanonicalSignature(bidSigningPayload(bid), bid.signature, principal.public_key_pem)) {
      throw new OrderError(422, 'SIGNATURE_INVALID', 'Bid signature does not verify');
    }
    let accepted: AcceptedTerms;
    try {
      accepted = buildAcceptedTerms(order.terms, bid, actor.principalId, now);
      validateAcceptedTerms(accepted);
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const updated = clone(order);
    assertJobTransition(updated.job_state, 'accepted', 'accept-bid');
    updated.job_state = 'accepted';
    updated.accepted_bid_id = bid.bid_id;
    updated.accepted_terms = accepted;
    updated.accepted_terms_digest = accepted.accepted_terms_digest;
    updated.worker = accepted.worker;
    updated.milestones = accepted.milestones.map((m) => ({
      milestone_id: m.milestone_id,
      title: m.title,
      amount: m.amount,
      verification: m.verification,
      deadline: m.deadline,
      review_deadline: m.review_deadline,
      required_evidence_schema: m.required_evidence_schema,
      state: 'pending',
      delivery_id: null,
      delivery_digest: null,
      verification_result: null,
      released_amount_minor: '0',
      refunded_amount_minor: '0',
      dispute_id: null,
      release_operation_id: null,
      refund_operation_id: null,
      updated_at: now.toISOString(),
    }));
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    this.closePublicProjection(updated);
    // One active acceptance per order: every other submitted bid is rejected.
    for (const other of this.store.listBids(jobId)) {
      if (other.bid_id === bid.bid_id) {
        const acceptedBid: Bid = { ...other, status: 'accepted' };
        this.store.append({
          type: 'bid.status-changed',
          job_id: jobId,
          actor_id: actor.principalId,
          actor_role: 'requester',
          revision: updated.revision,
          payload: { bid: asJson(acceptedBid) },
        });
      } else if (other.status === 'submitted') {
        const rejected: Bid = { ...other, status: 'rejected' };
        this.store.append({
          type: 'bid.status-changed',
          job_id: jobId,
          actor_id: actor.principalId,
          actor_role: 'requester',
          revision: updated.revision,
          payload: { bid: asJson(rejected) },
        });
      }
    }
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'accept-bid',
      bid_id: bid.bid_id,
      accepted_terms_digest: accepted.accepted_terms_digest,
    });
    this.emitPublicUpdate(updated);
    const result = this.buildResult(
      updated,
      actor,
      {
        bid_id: bid.bid_id,
        accepted_terms_digest: accepted.accepted_terms_digest,
        bid_digest: accepted.bid_digest,
        amount: accepted.amount,
        worker: accepted.worker,
        funding_required: true,
      },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'accept-bid', jobId, null, 200, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------

  private authorizedApprovers(order: JobOrder, action: ApprovalDecision['action'], policy: { approverIds: string[] }): string[] {
    const parties = new Set<string>([order.requester.principal_id]);
    if (order.worker) parties.add(order.worker.principal_id);
    if (action === 'fund' || action === 'release') return [...policy.approverIds];
    if (action === 'refund') return [...new Set([...policy.approverIds, ...parties])];
    if (action === 'cancel') return [...parties];
    return [...policy.approverIds];
  }

  async recordApproval(
    actor: Actor,
    jobId: string,
    input: unknown,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'record-approval', jobId, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const now = this.clock();
    let normalized;
    try {
      normalized = validateApprovalInput(input, { now });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (normalized.job_id !== jobId) {
      throw new OrderError(422, 'JOB_MISMATCH', 'Approval job_id does not match the route');
    }
    if (normalized.approver_id !== actor.principalId) {
      throw this.forbidden(order, 'An approval must be recorded by the approver it names', 'APPROVAL_ACTOR_MISMATCH');
    }
    const accepted = order.accepted_terms;
    if (!accepted) {
      throw this.conflict(order, 'NOT_ACCEPTED', 'Approvals bind accepted terms; accept a bid first');
    }
    const policy = await this.wallet.getPolicy(order.requester.wallet_id);
    if (!policy) {
      throw new OrderError(422, 'WALLET_NOT_FOUND', `Wallet ${order.requester.wallet_id} not found`);
    }
    const authorized = this.authorizedApprovers(order, normalized.action, policy);
    if (!authorized.includes(normalized.approver_id)) {
      throw this.forbidden(
        order,
        `Approver ${normalized.approver_id} is not authorized for ${normalized.action}`,
        'APPROVER_NOT_AUTHORIZED'
      );
    }
    const approverPrincipal = this.store.getPrincipal(normalized.approver_id);
    if (!approverPrincipal) {
      throw new OrderError(403, 'UNKNOWN_PRINCIPAL', `Principal ${normalized.approver_id} is not registered`);
    }
    if (!approverPrincipal.public_key_pem) {
      throw new OrderError(403, 'SIGNING_KEY_MISSING', `Approver ${normalized.approver_id} has no signing key`);
    }
    const signingPayload = approvalSigningPayload({
      approval_id: normalized.approval_id,
      action: normalized.action,
      job_id: normalized.job_id,
      milestone_id: normalized.milestone_id,
      amount_minor: normalized.amount_minor,
      currency: normalized.currency,
      beneficiary_ids: normalized.beneficiary_ids,
      wallet_id: normalized.wallet_id,
      terms_digest: normalized.terms_digest,
      policy_revision: normalized.policy_revision,
      approver_id: normalized.approver_id,
      approver_kind: normalized.approver_kind,
      decision: normalized.decision,
      issued_at: normalized.issued_at,
      expires_at: normalized.expires_at,
      nonce: normalized.nonce,
    });
    if (!verifyCanonicalSignature(signingPayload, normalized.signature, approverPrincipal.public_key_pem)) {
      throw new OrderError(422, 'SIGNATURE_INVALID', 'Approval signature does not verify against the approver key');
    }
    if (normalized.terms_digest !== accepted.accepted_terms_digest) {
      throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Approval binds a different accepted terms digest');
    }
    if (normalized.wallet_id !== order.requester.wallet_id) {
      throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Approval binds a different wallet');
    }
    if (normalized.currency !== accepted.amount.currency) {
      throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Approval binds a different currency');
    }
    if (normalized.policy_revision !== policy.policyRevision) {
      throw new OrderError(
        409,
        'APPROVAL_STALE_POLICY',
        `Approval binds policy revision ${normalized.policy_revision}; wallet is at ${policy.policyRevision}`,
        this.stateExtra(order)
      );
    }
    const binding = normalized.binding;
    if (normalized.action === 'fund') {
      if (order.job_state !== 'accepted' && order.job_state !== 'funding-failed') {
        throw this.conflict(order, 'ILLEGAL_TRANSITION', `Funding approvals are not accepted in state ${order.job_state}`);
      }
      if (binding.milestone_id !== null) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Funding approval milestone_id must be null');
      }
      if (binding.amount_minor !== accepted.amount.amount_minor) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Funding approval must bind the accepted job amount');
      }
      const expectedBeneficiaries = accepted.beneficiary_allocations.map((a) => a.beneficiary_id).sort();
      if (binding.beneficiary_ids.join(',') !== expectedBeneficiaries.join(',')) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Funding approval binds different beneficiaries');
      }
    } else if (normalized.action === 'release') {
      if (!binding.milestone_id) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Release approval requires milestone_id');
      }
      const milestone = order.milestones.find((m) => m.milestone_id === binding.milestone_id);
      if (!milestone) {
        throw new OrderError(404, 'MILESTONE_NOT_FOUND', `Milestone ${binding.milestone_id} not found`);
      }
      if (milestone.state === 'released' || milestone.state === 'refunded') {
        throw this.conflict(order, 'ALREADY_RESOLVED', `Milestone ${milestone.milestone_id} is ${milestone.state}`);
      }
      if (
        milestone.state !== 'verified' &&
        milestone.state !== 'release-pending' &&
        milestone.state !== 'partially-released'
      ) {
        throw this.conflict(
          order,
          'ILLEGAL_TRANSITION',
          `Milestone ${milestone.milestone_id} is ${milestone.state}; release approvals require a verified milestone`
        );
      }
      const remaining =
        parseAmountMinor(milestone.amount.amount_minor) -
        parseAmountMinor(milestone.released_amount_minor) -
        parseAmountMinor(milestone.refunded_amount_minor);
      if (parseAmountMinor(binding.amount_minor) > remaining) {
        throw new OrderError(422, 'MILESTONE_OVER_ALLOCATED', 'Release approval exceeds the milestone remaining amount');
      }
      const allocations = allocateAmount(
        accepted.beneficiary_allocations,
        parseAmountMinor(binding.amount_minor),
        parseAmountMinor(accepted.amount.amount_minor)
      );
      const expectedBeneficiaries = allocations.map((a) => a.beneficiary_id).sort();
      if (binding.beneficiary_ids.join(',') !== expectedBeneficiaries.join(',')) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Release approval binds different beneficiaries');
      }
    } else if (normalized.action === 'refund') {
      if (!binding.milestone_id) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Refund approval requires milestone_id');
      }
      const milestone = order.milestones.find((m) => m.milestone_id === binding.milestone_id);
      if (!milestone) {
        throw new OrderError(404, 'MILESTONE_NOT_FOUND', `Milestone ${binding.milestone_id} not found`);
      }
      const remaining =
        parseAmountMinor(milestone.amount.amount_minor) -
        parseAmountMinor(milestone.released_amount_minor) -
        parseAmountMinor(milestone.refunded_amount_minor);
      if (parseAmountMinor(binding.amount_minor) > remaining) {
        throw new OrderError(422, 'MILESTONE_OVER_ALLOCATED', 'Refund approval exceeds the milestone remaining amount');
      }
      if (binding.beneficiary_ids.join(',') !== order.requester.principal_id) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Refund approval must bind the requester as beneficiary');
      }
    } else if (normalized.action === 'cancel') {
      if (binding.milestone_id !== null) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Cancellation approval milestone_id must be null');
      }
      if (!order.escrow_ref) {
        throw this.conflict(order, 'NOT_RESERVED', 'Cancellation approvals apply only to reserved funds');
      }
      const reservation = await this.wallet.getReservation(order.escrow_ref);
      if (!reservation) {
        throw this.conflict(order, 'NOT_RESERVED', 'Reservation not found');
      }
      if (binding.amount_minor !== reservation.remainingMinor) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Cancellation approval must bind the remaining reserved amount');
      }
      if (binding.beneficiary_ids.join(',') !== order.requester.principal_id) {
        throw new OrderError(422, 'APPROVAL_BINDING_MISMATCH', 'Cancellation approval must bind the requester as beneficiary');
      }
    }
    if (this.store.getApproval(normalized.approval_id)) {
      throw new OrderError(409, 'DUPLICATE_APPROVAL_ID', `Approval ${normalized.approval_id} already exists`);
    }
    if (this.store.findApprovalByNonce(normalized.approver_id, normalized.nonce)) {
      throw new OrderError(409, 'APPROVAL_NONCE_REUSED', `Nonce ${normalized.nonce} was already used by ${normalized.approver_id}`);
    }
    const approval: ApprovalDecision = {
      approval_id: normalized.approval_id,
      action: normalized.action,
      binding,
      input_digest: normalized.input_digest,
      approver_id: normalized.approver_id,
      approver_kind: normalized.approver_kind,
      decision: normalized.decision,
      issued_at: normalized.issued_at,
      expires_at: normalized.expires_at,
      nonce: normalized.nonce,
      signature: normalized.signature,
      recorded_at: now.toISOString(),
      recorded_by: actor.principalId,
      consumed_at: null,
      consumed_by_operation: null,
    };
    this.store.append({
      type: 'approval.recorded',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: order.revision,
      payload: { approval: asJson(approval) },
    });
    const result = this.buildResult(
      order,
      actor,
      {
        approval_id: approval.approval_id,
        approval_status: 'recorded',
        input_digest: approval.input_digest,
        binding: approval.binding,
      },
      201
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'record-approval', jobId, null, 201, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Funding
  // -------------------------------------------------------------------------

  async fundJob(
    actor: Actor,
    jobId: string,
    input: FundJobRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'fund', jobId, input);
    if (idem.existing) return this.resumeOrReplayFund(actor, jobId, idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (actor.principalId !== order.requester.principal_id) {
      throw this.forbidden(order, 'Only the requester can fund this job');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'accepted' && order.job_state !== 'funding-failed') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot fund a job in state ${order.job_state}`);
    }
    const accepted = order.accepted_terms;
    if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
    try {
      assertZeroRake(accepted);
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const pending = this.store.findPendingOperation(jobId, 'fund', null);
    if (pending) {
      return this.pendingResponse(order, pending, actor);
    }
    const approvalIds = this.normalizeApprovalIds(input.approval_ids);
    const approvals = this.loadApprovals(order, approvalIds);
    const now = this.clock();
    const operationId = this.newId('op');
    const operationKey = walletOperationKey(jobId, 'fund', null, idem.key);
    const pendingOp: OperationRecord = {
      operation_id: operationId,
      job_id: jobId,
      milestone_id: null,
      kind: 'fund',
      status: 'pending',
      external_state: 'pending',
      idempotency_key: idem.key,
      request_digest: idem.requestHash,
      amount_minor: accepted.amount.amount_minor,
      currency: accepted.amount.currency,
      reservation_ref: null,
      transaction_refs: [],
      external_ref: null,
      reason_code: null,
      reason: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'operation.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'requester',
      revision: order.revision + 1,
      payload: { operation: asJson(pendingOp) },
    });
    const working = clone(order);
    assertJobTransition(working.job_state, 'funding-pending', 'fund');
    working.job_state = 'funding-pending';
    working.funds_state = 'reserving';
    working.revision += 1;
    working.updated_at = now.toISOString();
    working.last_operation = {
      operation_id: operationId,
      kind: 'fund',
      status: 'pending',
      external_state: 'pending',
    };
    this.persistOrder(working, actor, 'requester', 'job.updated', {
      action: 'fund',
      operation_id: operationId,
    });
    this.consumeApprovals(approvals, operationId, actor, working.revision);
    const pendingResult = this.buildResult(
      working,
      actor,
      { operation_id: operationId, operation_status: 'pending', external_state: 'pending' },
      202,
      pendingOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'fund', jobId, operationId, 202, pendingResult.body);
    const outcome = await this.escrow.reserve({
      operationKey,
      order: working,
      amountMinor: accepted.amount.amount_minor,
      approvals,
    });
    return this.finalizeFund(actor, jobId, operationId, outcome, idem);
  }

  private async resumeOrReplayFund(
    actor: Actor,
    jobId: string,
    existing: IdempotencyRecord
  ): Promise<CommandResult> {
    if (!existing.operation_id) return this.replayStored(existing);
    const operation = this.store.getOperation(existing.operation_id);
    const order = this.requireOrder(jobId);
    if (!operation) return this.replayStored(existing);
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      if (existing.response_body && existing.response_status !== 202) {
        return { status: existing.response_status, body: existing.response_body as unknown as CommandResponse };
      }
      return this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reason_code: operation.reason_code,
          reason: operation.reason,
        },
        operation.status === 'succeeded' ? 200 : 403,
        operation
      );
    }
    const accepted = order.accepted_terms;
    if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
    const operationKey = walletOperationKey(jobId, 'fund', null, existing.key);
    const outcome = await this.escrow.resumeReserve({
      operationKey,
      order,
      amountMinor: accepted.amount.amount_minor,
    });
    return this.finalizeFund(actor, jobId, operation.operation_id, outcome, {
      key: existing.key,
      requestHash: existing.request_hash,
    });
  }

  private async finalizeFund(
    actor: Actor,
    jobId: string,
    operationId: string,
    outcome: EscrowOutcome,
    idem: { key: string; requestHash: string }
  ): Promise<CommandResult> {
    const order = this.requireOrder(jobId);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(500, 'OPERATION_MISSING', `Operation ${operationId} not found`);
    const accepted = order.accepted_terms!;
    const now = this.nowIso();
    if (outcome.status === 'succeeded') {
      const updated = clone(order);
      if (updated.job_state === 'unknown') {
        assertJobTransition(updated.job_state, 'funded', 'reconcile');
      } else {
        assertJobTransition(updated.job_state, 'funded', 'reservation-succeeded');
      }
      updated.job_state = 'funded';
      assertJobTransition(updated.job_state, 'active', 'start-work');
      updated.job_state = 'active';
      updated.execution_state = 'not-started';
      updated.escrow_ref = outcome.reservationRef;
      await this.syncReservation(updated);
      updated.funds_state = computeFundsState({
        hasReservation: true,
        reservation: updated.reservation,
        pendingOperation: { kind: 'fund', status: 'succeeded' },
      });
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'fund',
        status: 'succeeded',
        external_state: outcome.externalState,
      };
      const obligation: FundingObligation = {
        obligation_id: this.newId('obl'),
        job_id: jobId,
        milestone_id: null,
        wallet_id: order.requester.wallet_id,
        cap_policy_revision: outcome.policyRevision ?? 0,
        amount: accepted.amount,
        beneficiary_allocations: accepted.beneficiary_allocations,
        status: 'reserved',
        idempotency_scope: idem.key,
        reservation_ref: outcome.reservationRef,
        transaction_refs: outcome.transactionRefs,
        created_at: now,
        updated_at: now,
        failure_reason: null,
      };
      this.store.append({
        type: 'obligation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { obligation: asJson(obligation) },
      });
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'fund',
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: 'succeeded',
        external_state: outcome.externalState,
        reservation_ref: outcome.reservationRef,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: null,
        reason: null,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: 'succeeded',
          external_state: outcome.externalState,
          reservation_ref: outcome.reservationRef,
          escrow_ref: outcome.reservationRef,
          balance_after: outcome.balanceAfter,
        },
        200,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'fund', jobId, operationId, 200, result.body);
      return result;
    }
    if (outcome.status === 'pending' || outcome.status === 'unknown') {
      const updated = clone(order);
      if (outcome.status === 'unknown' && updated.job_state !== 'unknown') {
        assertJobTransition(updated.job_state, 'unknown', 'mark-unknown');
        updated.job_state = 'unknown';
      }
      await this.syncReservation(updated);
      updated.funds_state = outcome.status === 'pending' ? 'reserving' : 'unknown';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'fund',
        status: outcome.status,
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'fund',
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: outcome.status,
        external_state: outcome.externalState,
        reservation_ref: outcome.reservationRef,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: outcome.code,
        reason: outcome.reason,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: outcome.status,
          external_state: outcome.externalState,
          reason_code: outcome.code,
          reason: outcome.reason,
        },
        202,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'fund', jobId, operationId, 202, result.body);
      return result;
    }
    const updated = clone(order);
    if (updated.job_state === 'unknown') {
      assertJobTransition(updated.job_state, 'funding-failed', 'reconcile');
    } else {
      assertJobTransition(updated.job_state, 'funding-failed', 'reservation-failed');
    }
    updated.job_state = 'funding-failed';
    updated.funds_state = 'funding-failed';
    updated.revision += 1;
    updated.updated_at = now;
    updated.last_operation = {
      operation_id: operationId,
      kind: 'fund',
      status: 'failed',
      external_state: outcome.externalState,
    };
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'fund',
      operation_id: operationId,
    });
    const finalOp: OperationRecord = {
      ...operation,
      status: 'failed',
      external_state: outcome.externalState,
      reason_code: outcome.code,
      reason: outcome.reason,
      updated_at: now,
    };
    this.store.append({
      type: 'operation.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: updated.revision,
      payload: { operation: asJson(finalOp) },
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        operation_id: operationId,
        operation_status: 'failed',
        external_state: outcome.externalState,
        reason_code: outcome.code,
        reason: outcome.reason,
        next_allowed_actions: ['fund', 'cancel'],
      },
      403,
      finalOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'fund', jobId, operationId, 403, result.body);
    return result;
  }

  private pendingResponse(order: JobOrder, operation: OperationRecord, actor: Actor): CommandResult {
    return this.buildResult(
      order,
      actor,
      {
        operation_id: operation.operation_id,
        operation_status: operation.status,
        external_state: operation.external_state,
        reason_code: 'OPERATION_PENDING',
        reason: `Operation ${operation.operation_id} is ${operation.status}; reconcile it instead of starting a second money movement`,
      },
      202,
      operation
    );
  }

  // -------------------------------------------------------------------------
  // Deliveries and verification
  // -------------------------------------------------------------------------

  async submitDelivery(
    actor: Actor,
    jobId: string,
    input: SubmitDeliveryRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'submit-delivery', jobId, input);
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (!order.worker || actor.principalId !== order.worker.principal_id) {
      throw this.forbidden(order, 'Only the accepted worker can submit a delivery');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'active' && order.job_state !== 'changes-requested') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot submit a delivery in state ${order.job_state}`);
    }
    const milestone = this.requireMilestone(order, input.milestone_id);
    if (milestone.state !== 'pending' && milestone.state !== 'changes-requested') {
      throw this.conflict(
        order,
        'ILLEGAL_TRANSITION',
        `Milestone ${milestone.milestone_id} is ${milestone.state}; a delivery cannot be submitted now`
      );
    }
    let deliveryInput;
    try {
      deliveryInput = validateDeliveryInput(
        {
          milestone_id: input.milestone_id,
          evidence_refs: input.evidence_refs,
          evidence_digests: input.evidence_digests,
          execution_receipt_digest: input.execution_receipt_digest,
          attestation_refs: input.attestation_refs,
        },
        milestone
      );
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const now = this.clock();
    const deliveryId = this.newId('dlv');
    const deliveryDigest = canonicalDigest({
      evidence_refs: deliveryInput.evidence_refs,
      evidence_digests: deliveryInput.evidence_digests,
      execution_receipt_digest: deliveryInput.execution_receipt_digest ?? null,
      attestation_refs: deliveryInput.attestation_refs ?? [],
    });
    const delivery: DeliveryRecord = {
      delivery_id: deliveryId,
      job_id: jobId,
      milestone_id: milestone.milestone_id,
      submitted_by: actor.principalId,
      evidence_refs: deliveryInput.evidence_refs,
      evidence_digests: deliveryInput.evidence_digests,
      execution_receipt_digest: deliveryInput.execution_receipt_digest ?? null,
      attestation_refs: deliveryInput.attestation_refs ?? [],
      submitted_at: now.toISOString(),
      status: 'submitted',
      supersedes_delivery_id: milestone.delivery_id,
    };
    this.store.append({
      type: 'delivery.submitted',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'worker',
      revision: order.revision + 1,
      payload: { delivery: asJson(delivery) },
    });
    const updated = clone(order);
    const m = updated.milestones.find((x) => x.milestone_id === milestone.milestone_id)!;
    assertMilestoneTransition(m.state, 'submitted', 'submit-delivery');
    m.state = 'submitted';
    m.delivery_id = deliveryId;
    m.delivery_digest = deliveryDigest;
    m.updated_at = now.toISOString();
    assertJobTransition(updated.job_state, 'milestone-submitted', 'submit-delivery');
    updated.job_state = 'milestone-submitted';
    assertJobTransition(updated.job_state, 'review', 'begin-review');
    updated.job_state = 'review';
    assertMilestoneTransition(m.state, 'in-review', 'begin-review');
    m.state = 'in-review';
    updated.execution_state = 'delivered';
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    this.persistOrder(updated, actor, 'worker', 'job.updated', {
      action: 'submit-delivery',
      milestone_id: milestone.milestone_id,
      delivery_id: deliveryId,
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        delivery_id: deliveryId,
        milestone_id: milestone.milestone_id,
        delivery_digest: deliveryDigest,
        delivery_status: 'submitted',
      },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'submit-delivery', jobId, null, 200, result.body);
    return result;
  }

  async verifyMilestone(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    input: VerifyMilestoneRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'verify-milestone', jobId, {
      milestone_id: milestoneId,
      ...input,
    });
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const milestone = this.requireMilestone(order, milestoneId);
    const isRequester = actor.principalId === order.requester.principal_id;
    const isVerifier = milestone.verification.verifier_id === actor.principalId;
    if (!isRequester && !isVerifier) {
      throw this.forbidden(order, 'Only the requester or the authorized verifier can verify a milestone');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'milestone-submitted' && order.job_state !== 'review') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot verify in state ${order.job_state}`);
    }
    if (milestone.state !== 'submitted' && milestone.state !== 'in-review') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Milestone ${milestoneId} is ${milestone.state}`);
    }
    if (input.decision !== 'accepted' && input.decision !== 'rejected') {
      throw new OrderError(422, 'INVALID_DECISION', 'decision must be accepted or rejected');
    }
    const reasons =
      input.reasons === undefined || input.reasons === null
        ? null
        : typeof input.reasons === 'string' && input.reasons.length <= 4096
          ? input.reasons
          : null;
    if (input.reasons !== undefined && input.reasons !== null && reasons === null) {
      throw new OrderError(422, 'INVALID_REASON', 'reasons must be a string of at most 4096 characters');
    }
    const evidenceRefs = input.evidence_refs ?? [];
    if (!Array.isArray(evidenceRefs) || evidenceRefs.length > MAX_EVIDENCE_REFS) {
      throw new OrderError(422, 'TOO_MANY', `At most ${MAX_EVIDENCE_REFS} evidence refs are allowed`);
    }
    const now = this.clock();
    const updated = clone(order);
    const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
    if (updated.job_state === 'milestone-submitted') {
      assertJobTransition(updated.job_state, 'review', 'begin-review');
      updated.job_state = 'review';
    }
    if (m.state === 'submitted') {
      assertMilestoneTransition(m.state, 'in-review', 'begin-review');
      m.state = 'in-review';
    }
    if (input.decision === 'accepted') {
      assertJobTransition(updated.job_state, 'release-pending', 'verify-accept');
      updated.job_state = 'release-pending';
      assertMilestoneTransition(m.state, 'verified', 'verify-accept');
      m.state = 'verified';
      updated.execution_state = 'verified';
    } else {
      assertJobTransition(updated.job_state, 'changes-requested', 'verify-reject');
      updated.job_state = 'changes-requested';
      assertMilestoneTransition(m.state, 'changes-requested', 'verify-reject');
      m.state = 'changes-requested';
      updated.execution_state = 'changes-requested';
    }
    m.verification_result = {
      decision: input.decision,
      verified_by: actor.principalId,
      verified_at: now.toISOString(),
      reasons,
      evidence_refs: evidenceRefs,
    };
    m.updated_at = now.toISOString();
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    this.persistOrder(updated, actor, isRequester ? 'requester' : 'verifier', 'job.updated', {
      action: input.decision === 'accepted' ? 'verify-accept' : 'verify-reject',
      milestone_id: milestoneId,
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        milestone_id: milestoneId,
        decision: input.decision,
        milestone_state: m.state,
      },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'verify-milestone', jobId, null, 200, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Release
  // -------------------------------------------------------------------------

  async releaseMilestone(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    input: ReleaseMilestoneRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'release', jobId, {
      milestone_id: milestoneId,
      ...input,
    });
    if (idem.existing) return this.resumeOrReplayRelease(actor, jobId, milestoneId, idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    if (actor.principalId !== order.requester.principal_id) {
      throw this.forbidden(order, 'Only the requester can release milestone funds');
    }
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'release-pending') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot release in state ${order.job_state}`);
    }
    const milestone = this.requireMilestone(order, milestoneId);
    if (milestone.state === 'released') {
      throw this.conflict(order, 'ALREADY_RELEASED', `Milestone ${milestoneId} is already released`);
    }
    if (
      milestone.state !== 'verified' &&
      milestone.state !== 'release-pending' &&
      milestone.state !== 'partially-released'
    ) {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Milestone ${milestoneId} is ${milestone.state}`);
    }
    const accepted = order.accepted_terms;
    if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
    const remaining =
      parseAmountMinor(milestone.amount.amount_minor) -
      parseAmountMinor(milestone.released_amount_minor) -
      parseAmountMinor(milestone.refunded_amount_minor);
    let amountMinor: string;
    try {
      const requested = parseOptionalAmount(input.amount_minor, '$.amount_minor');
      amountMinor = (requested ?? remaining).toString();
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (parseAmountMinor(amountMinor) <= 0n) {
      throw new OrderError(422, 'INVALID_AMOUNT', 'Release amount must be greater than zero', this.stateExtra(order));
    }
    if (parseAmountMinor(amountMinor) > remaining) {
      throw new OrderError(
        422,
        'MILESTONE_OVER_ALLOCATED',
        `Release ${amountMinor} exceeds milestone remaining ${remaining}`,
        this.stateExtra(order)
      );
    }
    const pending = this.store.findPendingOperation(jobId, 'release', milestoneId);
    if (pending) return this.pendingResponse(order, pending, actor);
    const approvalIds = this.normalizeApprovalIds(input.approval_ids);
    const approvals = this.loadApprovals(order, approvalIds);
    const now = this.clock();
    const operationId = this.newId('op');
    const operationKey = walletOperationKey(jobId, 'release', milestoneId, idem.key);
    const pendingOp: OperationRecord = {
      operation_id: operationId,
      job_id: jobId,
      milestone_id: milestoneId,
      kind: 'release',
      status: 'pending',
      external_state: 'pending',
      idempotency_key: idem.key,
      request_digest: idem.requestHash,
      amount_minor: amountMinor,
      currency: accepted.amount.currency,
      reservation_ref: order.escrow_ref,
      transaction_refs: [],
      external_ref: null,
      reason_code: null,
      reason: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'operation.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'requester',
      revision: order.revision + 1,
      payload: { operation: asJson(pendingOp) },
    });
    const working = clone(order);
    const m = working.milestones.find((x) => x.milestone_id === milestoneId)!;
    if (m.state === 'verified') {
      assertMilestoneTransition(m.state, 'release-pending', 'release-start');
      m.state = 'release-pending';
    } else if (m.state === 'partially-released') {
      assertMilestoneTransition(m.state, 'release-pending', 'release-start');
      m.state = 'release-pending';
    }
    m.release_operation_id = operationId;
    m.updated_at = now.toISOString();
    working.funds_state = 'release-pending';
    working.revision += 1;
    working.updated_at = now.toISOString();
    working.last_operation = {
      operation_id: operationId,
      kind: 'release',
      status: 'pending',
      external_state: 'pending',
    };
    this.persistOrder(working, actor, 'requester', 'job.updated', {
      action: 'release',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    this.consumeApprovals(approvals, operationId, actor, working.revision);
    const pendingResult = this.buildResult(
      working,
      actor,
      { operation_id: operationId, operation_status: 'pending', external_state: 'pending' },
      202,
      pendingOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'release', jobId, operationId, 202, pendingResult.body);
    const outcome = await this.escrow.release({
      operationKey,
      order: working,
      milestone: m,
      amountMinor,
      approvals,
    });
    return this.finalizeRelease(actor, jobId, milestoneId, operationId, outcome, idem);
  }

  private async resumeOrReplayRelease(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    existing: IdempotencyRecord
  ): Promise<CommandResult> {
    if (!existing.operation_id) return this.replayStored(existing);
    const operation = this.store.getOperation(existing.operation_id);
    const order = this.requireOrder(jobId);
    if (!operation) return this.replayStored(existing);
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      if (existing.response_body && existing.response_status !== 202) {
        return { status: existing.response_status, body: existing.response_body as unknown as CommandResponse };
      }
      return this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reason_code: operation.reason_code,
          reason: operation.reason,
        },
        operation.status === 'succeeded' ? 200 : 403,
        operation
      );
    }
    const milestone = this.requireMilestone(order, milestoneId);
    const amountMinor = operation.amount_minor ?? milestone.amount.amount_minor;
    const operationKey = walletOperationKey(jobId, 'release', milestoneId, existing.key);
    const outcome = await this.escrow.resumeRelease({
      operationKey,
      order,
      milestone,
      amountMinor,
    });
    return this.finalizeRelease(actor, jobId, milestoneId, operation.operation_id, outcome, {
      key: existing.key,
      requestHash: existing.request_hash,
    });
  }

  private async finalizeRelease(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    operationId: string,
    outcome: EscrowOutcome,
    idem: { key: string; requestHash: string }
  ): Promise<CommandResult> {
    const order = this.requireOrder(jobId);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(500, 'OPERATION_MISSING', `Operation ${operationId} not found`);
    const amountMinor = operation.amount_minor ?? '0';
    const now = this.nowIso();
    if (outcome.status === 'succeeded') {
      const updated = clone(order);
      const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
      const newReleased = parseAmountMinor(m.released_amount_minor) + parseAmountMinor(amountMinor);
      const total = parseAmountMinor(m.amount.amount_minor);
      const fullRelease = newReleased + parseAmountMinor(m.refunded_amount_minor) === total;
      m.released_amount_minor = newReleased.toString();
      if (fullRelease) {
        assertMilestoneTransition(m.state, 'released', m.state === 'unknown' ? 'reconcile' : 'release-settled');
        m.state = 'released';
      } else {
        assertMilestoneTransition(m.state, 'partially-released', m.state === 'unknown' ? 'reconcile' : 'release-partial');
        m.state = 'partially-released';
      }
      m.updated_at = now;
      await this.syncReservation(updated);
      updated.funds_state = computeFundsState({
        hasReservation: true,
        reservation: updated.reservation,
        pendingOperation: { kind: 'release', status: 'succeeded' },
      });
      if (fullRelease) {
        const nextState = nextJobStateAfterRelease(updated.milestones);
        if (updated.job_state === 'unknown') {
          assertJobTransition(updated.job_state, nextState, 'reconcile');
        } else {
          assertJobTransition(updated.job_state, nextState, 'release-settled');
        }
        updated.job_state = nextState;
        if (nextState === 'completed') {
          updated.execution_state = 'completed';
          this.closePublicProjection(updated);
        } else {
          updated.execution_state = 'in-progress';
        }
      }
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'release',
        status: 'succeeded',
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'release',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      this.updateObligation(
        updated,
        actor,
        updated.funds_state === 'released' ? 'released' : 'partially-released',
        outcome.transactionRefs
      );
      const finalOp: OperationRecord = {
        ...operation,
        status: 'succeeded',
        external_state: outcome.externalState,
        reservation_ref: outcome.reservationRef ?? operation.reservation_ref,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: null,
        reason: null,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      if (updated.public_projection) this.emitPublicUpdate(updated);
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: 'succeeded',
          external_state: outcome.externalState,
          milestone_id: milestoneId,
          released_minor: amountMinor,
          milestone_state: m.state,
          transaction_refs: outcome.transactionRefs,
          external_ref: outcome.externalRef,
        },
        200,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'release', jobId, operationId, 200, result.body);
      return result;
    }
    if (outcome.status === 'pending' || outcome.status === 'unknown') {
      const updated = clone(order);
      const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
      if (outcome.status === 'unknown') {
        if (m.state === 'release-pending') {
          assertMilestoneTransition(m.state, 'unknown', 'mark-unknown');
          m.state = 'unknown';
        }
        if (updated.job_state !== 'unknown') {
          assertJobTransition(updated.job_state, 'unknown', 'mark-unknown');
          updated.job_state = 'unknown';
        }
      }
      await this.syncReservation(updated);
      updated.funds_state = outcome.status === 'pending' ? 'release-pending' : 'unknown';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'release',
        status: outcome.status,
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'release',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: outcome.status,
        external_state: outcome.externalState,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: outcome.code,
        reason: outcome.reason,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: outcome.status,
          external_state: outcome.externalState,
          milestone_id: milestoneId,
          milestone_state: m.state,
          external_ref: outcome.externalRef,
          reason_code: outcome.code,
          reason: outcome.reason,
        },
        202,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'release', jobId, operationId, 202, result.body);
      return result;
    }
    const updated = clone(order);
    const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
    if (m.state === 'release-pending' || m.state === 'unknown') {
      const revertTo = parseAmountMinor(m.released_amount_minor) > 0n ? 'partially-released' : 'verified';
      assertMilestoneTransition(m.state, revertTo, m.state === 'unknown' ? 'reconcile' : 'release-failed');
      m.state = revertTo;
    }
    if (updated.job_state === 'unknown') {
      assertJobTransition(updated.job_state, 'release-pending', 'reconcile');
      updated.job_state = 'release-pending';
    }
    await this.syncReservation(updated);
    updated.funds_state = computeFundsState({
      hasReservation: true,
      reservation: updated.reservation,
      pendingOperation: { kind: 'release', status: 'failed' },
    });
    updated.revision += 1;
    updated.updated_at = now;
    updated.last_operation = {
      operation_id: operationId,
      kind: 'release',
      status: 'failed',
      external_state: outcome.externalState,
    };
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'release',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    const finalOp: OperationRecord = {
      ...operation,
      status: 'failed',
      external_state: outcome.externalState,
      reason_code: outcome.code,
      reason: outcome.reason,
      updated_at: now,
    };
    this.store.append({
      type: 'operation.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: updated.revision,
      payload: { operation: asJson(finalOp) },
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        operation_id: operationId,
        operation_status: 'failed',
        external_state: outcome.externalState,
        milestone_id: milestoneId,
        milestone_state: m.state,
        reason_code: outcome.code,
        reason: outcome.reason,
      },
      403,
      finalOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'release', jobId, operationId, 403, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Refunds
  // -------------------------------------------------------------------------

  async refundMilestone(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    input: RefundMilestoneRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'refund', jobId, {
      milestone_id: milestoneId,
      ...input,
    });
    if (idem.existing) return this.resumeOrReplayRefund(actor, jobId, milestoneId, idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const role = this.requireParty(order, actor);
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    const milestone = this.requireMilestone(order, milestoneId);
    const allowedStates: MilestoneRecord['state'][] = [
      'verified',
      'release-pending',
      'partially-released',
      'disputed',
      'resolution-pending',
    ];
    if (!allowedStates.includes(milestone.state)) {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Milestone ${milestoneId} is ${milestone.state}; cannot refund`);
    }
    const accepted = order.accepted_terms;
    if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
    const remaining =
      parseAmountMinor(milestone.amount.amount_minor) -
      parseAmountMinor(milestone.released_amount_minor) -
      parseAmountMinor(milestone.refunded_amount_minor);
    let amountMinor: string;
    try {
      const requested = parseOptionalAmount(input.amount_minor, '$.amount_minor');
      amountMinor = (requested ?? remaining).toString();
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (parseAmountMinor(amountMinor) <= 0n) {
      throw new OrderError(422, 'INVALID_AMOUNT', 'Refund amount must be greater than zero', this.stateExtra(order));
    }
    if (parseAmountMinor(amountMinor) > remaining) {
      throw new OrderError(
        422,
        'MILESTONE_OVER_ALLOCATED',
        `Refund ${amountMinor} exceeds milestone remaining ${remaining}`,
        this.stateExtra(order)
      );
    }
    const auth = input.authorization;
    if (!auth || typeof auth !== 'object' || !('kind' in auth)) {
      throw new OrderError(422, 'REFUND_AUTHORIZATION_REQUIRED', 'authorization is required');
    }
    const policy = await this.wallet.getPolicy(order.requester.wallet_id);
    if (!policy) throw new OrderError(422, 'WALLET_NOT_FOUND', `Wallet ${order.requester.wallet_id} not found`);
    const expectedBinding: ApprovalBinding = {
      action: 'refund',
      job_id: jobId,
      milestone_id: milestoneId,
      amount_minor: amountMinor,
      currency: accepted.amount.currency,
      beneficiary_ids: [order.requester.principal_id],
      wallet_id: order.requester.wallet_id,
      terms_digest: accepted.accepted_terms_digest,
      policy_revision: policy.policyRevision,
    };
    let approvals: ApprovalDecision[] = [];
    let reason: 'mutual' | 'cancellation' | 'dispute-resolution';
    if (auth.kind === 'mutual') {
      if (!order.worker) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted worker');
      const approvalIds = this.normalizeApprovalIds((auth as { approval_ids?: unknown }).approval_ids);
      approvals = this.loadApprovals(order, approvalIds);
      const check = verifyPartyApprovalSet({
        approvals,
        requiredApproverIds: [order.requester.principal_id, order.worker.principal_id],
        expected: expectedBinding,
        policyRevision: policy.policyRevision,
        now: this.clock(),
      });
      if (!check.ok) {
        throw new OrderError(403, check.code ?? 'INSUFFICIENT_APPROVALS', check.reason ?? 'Mutual refund requires both parties', this.stateExtra(order));
      }
      reason = 'mutual';
    } else if (auth.kind === 'cancellation') {
      const deliveries = this.store.listDeliveries(jobId);
      const workStarted =
        deliveries.length > 0 ||
        order.milestones.some(
          (m) => parseAmountMinor(m.released_amount_minor) > 0n || m.state === 'submitted' || m.state === 'in-review' || m.state === 'verified' || m.state === 'release-pending' || m.state === 'partially-released'
        );
      if (workStarted) {
        throw this.forbidden(
          order,
          'Cancellation after work started requires mutual approval from both parties',
          'CANCELLATION_REQUIRES_MUTUAL'
        );
      }
      if (role !== 'requester') {
        throw this.forbidden(order, 'Only the requester can cancel before work starts');
      }
      reason = 'cancellation';
    } else if (auth.kind === 'dispute-resolution') {
      const disputeId = (auth as { dispute_id?: unknown }).dispute_id;
      if (typeof disputeId !== 'string') {
        throw new OrderError(422, 'DISPUTE_ID_REQUIRED', 'dispute_id is required');
      }
      const dispute = this.store.getDispute(disputeId);
      if (!dispute || dispute.job_id !== jobId || dispute.milestone_id !== milestoneId) {
        throw new OrderError(404, 'DISPUTE_NOT_FOUND', `Dispute ${disputeId} not found for this milestone`);
      }
      if (dispute.resolver_id !== actor.principalId) {
        throw this.forbidden(order, 'Only the appointed resolver can refund under a dispute resolution');
      }
      if (!dispute.resolution || parseAmountMinor(dispute.resolution.refund_minor) < parseAmountMinor(amountMinor)) {
        throw this.conflict(order, 'RESOLUTION_REQUIRED', 'A recorded resolution covering this refund is required');
      }
      reason = 'dispute-resolution';
    } else {
      throw new OrderError(422, 'INVALID_AUTHORIZATION', 'Unknown refund authorization kind');
    }
    const pending = this.store.findPendingOperation(jobId, 'refund', milestoneId);
    if (pending) return this.pendingResponse(order, pending, actor);
    const now = this.clock();
    const operationId = this.newId('op');
    const operationKey = walletOperationKey(jobId, 'refund', milestoneId, idem.key);
    const pendingOp: OperationRecord = {
      operation_id: operationId,
      job_id: jobId,
      milestone_id: milestoneId,
      kind: 'refund',
      status: 'pending',
      external_state: 'pending',
      idempotency_key: idem.key,
      request_digest: idem.requestHash,
      amount_minor: amountMinor,
      currency: accepted.amount.currency,
      reservation_ref: order.escrow_ref,
      transaction_refs: [],
      external_ref: null,
      reason_code: null,
      reason: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'operation.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: role,
      revision: order.revision + 1,
      payload: { operation: asJson(pendingOp) },
    });
    const working = clone(order);
    const m = working.milestones.find((x) => x.milestone_id === milestoneId)!;
    m.refund_operation_id = operationId;
    m.updated_at = now.toISOString();
    working.funds_state = 'refund-pending';
    working.revision += 1;
    working.updated_at = now.toISOString();
    working.last_operation = {
      operation_id: operationId,
      kind: 'refund',
      status: 'pending',
      external_state: 'pending',
    };
    this.persistOrder(working, actor, role, 'job.updated', {
      action: 'refund',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    if (approvals.length > 0) this.consumeApprovals(approvals, operationId, actor, working.revision);
    const pendingResult = this.buildResult(
      working,
      actor,
      { operation_id: operationId, operation_status: 'pending', external_state: 'pending' },
      202,
      pendingOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'refund', jobId, operationId, 202, pendingResult.body);
    const outcome = await this.escrow.refund({
      operationKey,
      order: working,
      milestone: m,
      amountMinor,
    });
    return this.finalizeRefund(actor, jobId, milestoneId, operationId, outcome, idem, reason);
  }

  private async resumeOrReplayRefund(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    existing: IdempotencyRecord
  ): Promise<CommandResult> {
    if (!existing.operation_id) return this.replayStored(existing);
    const operation = this.store.getOperation(existing.operation_id);
    const order = this.requireOrder(jobId);
    if (!operation) return this.replayStored(existing);
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      if (existing.response_body && existing.response_status !== 202) {
        return { status: existing.response_status, body: existing.response_body as unknown as CommandResponse };
      }
      return this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reason_code: operation.reason_code,
          reason: operation.reason,
        },
        operation.status === 'succeeded' ? 200 : 403,
        operation
      );
    }
    const amountMinor = operation.amount_minor ?? '0';
    const operationKey = walletOperationKey(jobId, 'refund', milestoneId, existing.key);
    const outcome = await this.escrow.resumeRefund({
      operationKey,
      order,
      milestoneId,
      amountMinor,
    });
    return this.finalizeRefund(actor, jobId, milestoneId, operation.operation_id, outcome, {
      key: existing.key,
      requestHash: existing.request_hash,
    }, 'mutual');
  }

  private async finalizeRefund(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    operationId: string,
    outcome: EscrowOutcome,
    idem: { key: string; requestHash: string },
    reason: 'mutual' | 'cancellation' | 'dispute-resolution'
  ): Promise<CommandResult> {
    const order = this.requireOrder(jobId);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(500, 'OPERATION_MISSING', `Operation ${operationId} not found`);
    const amountMinor = operation.amount_minor ?? '0';
    const now = this.nowIso();
    if (outcome.status === 'succeeded') {
      const updated = clone(order);
      const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
      const newRefunded = parseAmountMinor(m.refunded_amount_minor) + parseAmountMinor(amountMinor);
      const total = parseAmountMinor(m.amount.amount_minor);
      const released = parseAmountMinor(m.released_amount_minor);
      const fullRefund = newRefunded + released === total;
      m.refunded_amount_minor = newRefunded.toString();
      if (fullRefund) {
        if (released > 0n) {
          m.state = 'closed';
        } else {
          assertMilestoneTransition(m.state, 'refunded', 'refund-settled');
          m.state = 'refunded';
        }
      } else {
        assertMilestoneTransition(m.state, 'partially-refunded', 'refund-partial');
        m.state = 'partially-refunded';
      }
      m.updated_at = now;
      await this.syncReservation(updated);
      updated.funds_state = computeFundsState({
        hasReservation: true,
        reservation: updated.reservation,
        pendingOperation: { kind: 'refund', status: 'succeeded' },
      });
      if (fullRefund) {
        const nextState = nextJobStateAfterRefund(updated.milestones, reason);
        if (updated.job_state === 'unknown') {
          assertJobTransition(updated.job_state, nextState, 'reconcile');
        } else if (updated.job_state !== nextState) {
          assertJobTransition(updated.job_state, nextState, 'refund-settled');
        }
        updated.job_state = nextState;
        if (nextState === 'completed' || nextState === 'closed' || nextState === 'cancelled') {
          updated.execution_state = nextState === 'cancelled' ? 'cancelled' : 'completed';
          this.closePublicProjection(updated);
        }
      }
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'refund',
        status: 'succeeded',
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'refund',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      this.updateObligation(
        updated,
        actor,
        updated.funds_state === 'refunded' ? 'refunded' : 'partially-refunded',
        outcome.transactionRefs
      );
      const finalOp: OperationRecord = {
        ...operation,
        status: 'succeeded',
        external_state: outcome.externalState,
        reservation_ref: outcome.reservationRef ?? operation.reservation_ref,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: null,
        reason: null,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      if (updated.public_projection) this.emitPublicUpdate(updated);
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: 'succeeded',
          external_state: outcome.externalState,
          milestone_id: milestoneId,
          refunded_minor: amountMinor,
          milestone_state: m.state,
          transaction_refs: outcome.transactionRefs,
          external_ref: outcome.externalRef,
        },
        200,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'refund', jobId, operationId, 200, result.body);
      return result;
    }
    if (outcome.status === 'pending' || outcome.status === 'unknown') {
      const updated = clone(order);
      if (outcome.status === 'unknown' && updated.job_state !== 'unknown') {
        assertJobTransition(updated.job_state, 'unknown', 'mark-unknown');
        updated.job_state = 'unknown';
      }
      await this.syncReservation(updated);
      updated.funds_state = outcome.status === 'pending' ? 'refund-pending' : 'unknown';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'refund',
        status: outcome.status,
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'refund',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: outcome.status,
        external_state: outcome.externalState,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: outcome.code,
        reason: outcome.reason,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: outcome.status,
          external_state: outcome.externalState,
          milestone_id: milestoneId,
          milestone_state: updated.milestones.find((x) => x.milestone_id === milestoneId)?.state,
          external_ref: outcome.externalRef,
          reason_code: outcome.code,
          reason: outcome.reason,
        },
        202,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'refund', jobId, operationId, 202, result.body);
      return result;
    }
    const updated = clone(order);
    if (updated.job_state === 'unknown') {
      assertJobTransition(updated.job_state, 'release-pending', 'reconcile');
      updated.job_state = 'release-pending';
    }
    await this.syncReservation(updated);
    updated.funds_state = computeFundsState({
      hasReservation: true,
      reservation: updated.reservation,
      pendingOperation: { kind: 'refund', status: 'failed' },
    });
    updated.revision += 1;
    updated.updated_at = now;
    updated.last_operation = {
      operation_id: operationId,
      kind: 'refund',
      status: 'failed',
      external_state: outcome.externalState,
    };
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'refund',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    const finalOp: OperationRecord = {
      ...operation,
      status: 'failed',
      external_state: outcome.externalState,
      reason_code: outcome.code,
      reason: outcome.reason,
      updated_at: now,
    };
    this.store.append({
      type: 'operation.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: updated.revision,
      payload: { operation: asJson(finalOp) },
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        operation_id: operationId,
        operation_status: 'failed',
        external_state: outcome.externalState,
        milestone_id: milestoneId,
        milestone_state: updated.milestones.find((x) => x.milestone_id === milestoneId)?.state,
        reason_code: outcome.code,
        reason: outcome.reason,
      },
      403,
      finalOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'refund', jobId, operationId, 403, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Disputes
  // -------------------------------------------------------------------------

  async openDispute(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    input: OpenDisputeRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'open-dispute', jobId, {
      milestone_id: milestoneId,
      ...input,
    });
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const role = this.requireParty(order, actor);
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    const milestone = this.requireMilestone(order, milestoneId);
    const allowedJobStates: JobState[] = [
      'active',
      'milestone-submitted',
      'review',
      'changes-requested',
      'review-overdue',
      'release-pending',
    ];
    if (!allowedJobStates.includes(order.job_state)) {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot open a dispute in state ${order.job_state}`);
    }
    const allowedMilestoneStates: MilestoneRecord['state'][] = [
      'pending',
      'submitted',
      'in-review',
      'changes-requested',
      'review-overdue',
      'verified',
      'release-pending',
      'partially-released',
    ];
    if (!allowedMilestoneStates.includes(milestone.state)) {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Milestone ${milestoneId} is ${milestone.state}; cannot dispute`);
    }
    let disputeInput;
    try {
      disputeInput = validateDisputeInput({
        reason: input.reason,
        evidence_refs: input.evidence_refs,
        resolver_id: input.resolver_id,
      });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    const resolver = this.store.getPrincipal(disputeInput.resolver_id);
    if (!resolver || resolver.kind !== 'resolver') {
      throw new OrderError(422, 'INVALID_RESOLVER', `Resolver ${disputeInput.resolver_id} is not a registered resolver`);
    }
    if (
      disputeInput.resolver_id === order.requester.principal_id ||
      disputeInput.resolver_id === order.worker?.principal_id
    ) {
      throw new OrderError(422, 'INVALID_RESOLVER', 'A party cannot resolve its own dispute');
    }
    const now = this.clock();
    const disputeId = this.newId('dsp');
    const dispute: DisputeRecord = {
      dispute_id: disputeId,
      job_id: jobId,
      milestone_id: milestoneId,
      opened_by: actor.principalId,
      opened_by_role: role,
      reason: disputeInput.reason,
      evidence_refs: disputeInput.evidence_refs,
      resolver_id: disputeInput.resolver_id,
      status: 'open',
      resolution: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'dispute.opened',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: role,
      revision: order.revision + 1,
      payload: { dispute: asJson(dispute) },
    });
    const updated = clone(order);
    const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
    assertMilestoneTransition(m.state, 'disputed', 'dispute');
    m.state = 'disputed';
    m.dispute_id = disputeId;
    m.updated_at = now.toISOString();
    assertJobTransition(updated.job_state, 'disputed', 'dispute');
    updated.job_state = 'disputed';
    updated.execution_state = 'disputed';
    updated.dispute_ref = disputeId;
    updated.revision += 1;
    updated.updated_at = now.toISOString();
    this.persistOrder(updated, actor, role, 'job.updated', {
      action: 'dispute',
      milestone_id: milestoneId,
      dispute_id: disputeId,
    });
    const result = this.buildResult(
      updated,
      actor,
      { dispute_id: disputeId, milestone_id: milestoneId, dispute_status: 'open', resolver_id: dispute.resolver_id },
      200
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'open-dispute', jobId, null, 200, result.body);
    return result;
  }

  async resolveDispute(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    input: ResolveDisputeRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'resolve-dispute', jobId, {
      milestone_id: milestoneId,
      ...input,
    });
    if (idem.existing) return this.resumeOrReplayResolve(actor, jobId, milestoneId, idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    if (order.job_state !== 'disputed' && order.job_state !== 'resolution-pending') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot resolve a dispute in state ${order.job_state}`);
    }
    const milestone = this.requireMilestone(order, milestoneId);
    if (milestone.state !== 'disputed' && milestone.state !== 'resolution-pending') {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Milestone ${milestoneId} is ${milestone.state}`);
    }
    const dispute = milestone.dispute_id ? this.store.getDispute(milestone.dispute_id) : undefined;
    if (!dispute) throw new OrderError(404, 'DISPUTE_NOT_FOUND', `No dispute on milestone ${milestoneId}`);
    if (dispute.resolver_id !== actor.principalId) {
      throw this.forbidden(order, 'Only the appointed resolver can resolve this dispute');
    }
    const remaining =
      parseAmountMinor(milestone.amount.amount_minor) -
      parseAmountMinor(milestone.released_amount_minor) -
      parseAmountMinor(milestone.refunded_amount_minor);
    let releaseMinor: bigint;
    let refundMinor: bigint;
    try {
      releaseMinor = parseAmountMinor(input.release_minor, '$.release_minor');
      refundMinor = parseAmountMinor(input.refund_minor, '$.refund_minor');
    } catch (err) {
      throw this.fromValidationError(err);
    }
    if (releaseMinor + refundMinor !== remaining) {
      throw new OrderError(
        422,
        'RESOLUTION_SUM_MISMATCH',
        `Resolution allocations ${releaseMinor} + ${refundMinor} must equal the disputed amount ${remaining}`,
        this.stateExtra(order)
      );
    }
    if (typeof input.rationale_ref !== 'string' || input.rationale_ref.length === 0 || input.rationale_ref.length > 256) {
      throw new OrderError(422, 'INVALID_RATIONALE_REF', 'rationale_ref must be a non-empty string of at most 256 characters');
    }
    const accepted = order.accepted_terms;
    if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
    const now = this.clock();
    const operationId = this.newId('op');
    const pendingOp: OperationRecord = {
      operation_id: operationId,
      job_id: jobId,
      milestone_id: milestoneId,
      kind: 'resolve',
      status: 'pending',
      external_state: 'pending',
      idempotency_key: idem.key,
      request_digest: idem.requestHash,
      amount_minor: remaining.toString(),
      currency: accepted.amount.currency,
      reservation_ref: order.escrow_ref,
      transaction_refs: [],
      external_ref: null,
      reason_code: null,
      reason: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'operation.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'resolver',
      revision: order.revision + 1,
      payload: { operation: asJson(pendingOp) },
    });
    const working = clone(order);
    const wm = working.milestones.find((x) => x.milestone_id === milestoneId)!;
    if (working.job_state === 'disputed') {
      assertJobTransition(working.job_state, 'resolution-pending', 'resolve-dispute');
      working.job_state = 'resolution-pending';
    }
    if (wm.state === 'disputed') {
      assertMilestoneTransition(wm.state, 'resolution-pending', 'resolve-dispute');
      wm.state = 'resolution-pending';
    }
    wm.release_operation_id = operationId;
    wm.updated_at = now.toISOString();
    working.revision += 1;
    working.updated_at = now.toISOString();
    working.last_operation = {
      operation_id: operationId,
      kind: 'resolve',
      status: 'pending',
      external_state: 'pending',
    };
    this.persistOrder(working, actor, 'resolver', 'job.updated', {
      action: 'resolve-dispute',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    const resolutionPending: DisputeRecord = {
      ...dispute,
      status: 'resolution-pending',
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'dispute.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'resolver',
      revision: working.revision,
      payload: { dispute: asJson(resolutionPending) },
    });
    const pendingResult = this.buildResult(
      working,
      actor,
      { operation_id: operationId, operation_status: 'pending', external_state: 'pending' },
      202,
      pendingOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'resolve-dispute', jobId, operationId, 202, pendingResult.body);
    const outcome = await this.executeResolution(working, wm, releaseMinor, refundMinor, idem.key);
    return this.finalizeResolve(
      actor,
      jobId,
      milestoneId,
      operationId,
      outcome,
      idem,
      { releaseMinor, refundMinor, rationaleRef: input.rationale_ref }
    );
  }

  private async executeResolution(
    order: JobOrder,
    milestone: MilestoneRecord,
    releaseMinor: bigint,
    refundMinor: bigint,
    idempotencyKey: string
  ): Promise<EscrowOutcome> {
    const transactionRefs: string[] = [];
    let externalRef: string | null = null;
    let externalState: EscrowOutcome['externalState'] = 'not-applicable';
    let status: EscrowOutcome['status'] = 'succeeded';
    let code: string | null = null;
    let reason: string | null = null;
    if (releaseMinor > 0n) {
      const releaseOutcome = await this.escrow.releasePreAuthorized({
        operationKey: walletOperationKey(order.job_id, 'resolve-release', milestone.milestone_id, idempotencyKey),
        order,
        milestone,
        amountMinor: releaseMinor.toString(),
      });
      transactionRefs.push(...releaseOutcome.transactionRefs);
      if (releaseOutcome.externalRef) externalRef = releaseOutcome.externalRef;
      if (releaseOutcome.status !== 'succeeded') {
        status = releaseOutcome.status;
        code = releaseOutcome.code;
        reason = releaseOutcome.reason;
        externalState = releaseOutcome.externalState;
      } else {
        externalState = releaseOutcome.externalState;
      }
    }
    if (refundMinor > 0n && status !== 'failed') {
      const refundOutcome = await this.escrow.refund({
        operationKey: walletOperationKey(order.job_id, 'resolve-refund', milestone.milestone_id, idempotencyKey),
        order,
        milestone,
        amountMinor: refundMinor.toString(),
      });
      transactionRefs.push(...refundOutcome.transactionRefs);
      if (refundOutcome.externalRef) externalRef = refundOutcome.externalRef;
      if (refundOutcome.status !== 'succeeded') {
        if (status === 'succeeded') {
          status = refundOutcome.status;
          code = refundOutcome.code;
          reason = refundOutcome.reason;
        }
        externalState = refundOutcome.externalState;
      } else if (status === 'succeeded') {
        externalState = refundOutcome.externalState;
      }
    }
    return {
      status,
      code,
      reason,
      reservationRef: order.escrow_ref,
      transactionRefs,
      externalRef,
      externalState,
      balanceAfter: null,
      policyRevision: null,
      checks: [],
      operation: null,
    };
  }

  private async resumeOrReplayResolve(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    existing: IdempotencyRecord
  ): Promise<CommandResult> {
    if (!existing.operation_id) return this.replayStored(existing);
    const operation = this.store.getOperation(existing.operation_id);
    const order = this.requireOrder(jobId);
    if (!operation) return this.replayStored(existing);
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      if (existing.response_body && existing.response_status !== 202) {
        return { status: existing.response_status, body: existing.response_body as unknown as CommandResponse };
      }
      return this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reason_code: operation.reason_code,
          reason: operation.reason,
        },
        operation.status === 'succeeded' ? 200 : 403,
        operation
      );
    }
    const milestone = this.requireMilestone(order, milestoneId);
    const dispute = milestone.dispute_id ? this.store.getDispute(milestone.dispute_id) : undefined;
    if (!dispute) throw new OrderError(404, 'DISPUTE_NOT_FOUND', `No dispute on milestone ${milestoneId}`);
    const remaining =
      parseAmountMinor(milestone.amount.amount_minor) -
      parseAmountMinor(milestone.released_amount_minor) -
      parseAmountMinor(milestone.refunded_amount_minor);
    const releaseMinor = dispute.resolution ? parseAmountMinor(dispute.resolution.release_minor) : remaining;
    const refundMinor = dispute.resolution ? parseAmountMinor(dispute.resolution.refund_minor) : 0n;
    const outcome = await this.executeResolution(order, milestone, releaseMinor, refundMinor, existing.key);
    return this.finalizeResolve(
      actor,
      jobId,
      milestoneId,
      operation.operation_id,
      outcome,
      { key: existing.key, requestHash: existing.request_hash },
      {
        releaseMinor,
        refundMinor,
        rationaleRef: dispute.resolution?.rationale_ref ?? 'resolution',
      }
    );
  }

  private async finalizeResolve(
    actor: Actor,
    jobId: string,
    milestoneId: string,
    operationId: string,
    outcome: EscrowOutcome,
    idem: { key: string; requestHash: string },
    resolution: { releaseMinor: bigint; refundMinor: bigint; rationaleRef: string }
  ): Promise<CommandResult> {
    const order = this.requireOrder(jobId);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(500, 'OPERATION_MISSING', `Operation ${operationId} not found`);
    const now = this.nowIso();
    const milestone = order.milestones.find((m) => m.milestone_id === milestoneId)!;
    const dispute = milestone.dispute_id ? this.store.getDispute(milestone.dispute_id) : undefined;
    if (!dispute) throw new OrderError(404, 'DISPUTE_NOT_FOUND', `No dispute on milestone ${milestoneId}`);
    if (outcome.status === 'succeeded') {
      const updated = clone(order);
      const m = updated.milestones.find((x) => x.milestone_id === milestoneId)!;
      m.released_amount_minor = (
        parseAmountMinor(m.released_amount_minor) + resolution.releaseMinor
      ).toString();
      m.refunded_amount_minor = (
        parseAmountMinor(m.refunded_amount_minor) + resolution.refundMinor
      ).toString();
      if (resolution.releaseMinor > 0n && resolution.refundMinor > 0n) {
        assertMilestoneTransition(m.state, 'closed', 'resolve-settled');
        m.state = 'closed';
      } else if (resolution.releaseMinor > 0n) {
        assertMilestoneTransition(m.state, 'released', 'resolve-settled');
        m.state = 'released';
      } else {
        assertMilestoneTransition(m.state, 'refunded', 'resolve-settled');
        m.state = 'refunded';
      }
      m.updated_at = now;
      await this.syncReservation(updated);
      updated.funds_state = computeFundsState({
        hasReservation: true,
        reservation: updated.reservation,
        pendingOperation: {
          kind: resolution.releaseMinor > 0n ? 'release' : 'refund',
          status: 'succeeded',
        },
      });
      const allResolved = updated.milestones.every(
        (x) => x.state === 'released' || x.state === 'refunded' || x.state === 'closed'
      );
      const nextState: JobState = allResolved ? 'closed' : 'active';
      if (updated.job_state === 'unknown') {
        assertJobTransition(updated.job_state, nextState, 'reconcile');
      } else if (updated.job_state !== nextState) {
        assertJobTransition(
          updated.job_state,
          nextState,
          nextState === 'closed' ? 'close-dispute' : 'refund-settled'
        );
      }
      updated.job_state = nextState;
      updated.execution_state = nextState === 'closed' ? 'completed' : 'in-progress';
      if (nextState === 'closed') this.closePublicProjection(updated);
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'resolve',
        status: 'succeeded',
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'resolver', 'job.updated', {
        action: 'resolve-dispute',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      const resolved: DisputeRecord = {
        ...dispute,
        status: 'resolved',
        resolution: {
          release_minor: resolution.releaseMinor.toString(),
          refund_minor: resolution.refundMinor.toString(),
          rationale_ref: resolution.rationaleRef,
          resolved_by: actor.principalId,
          resolved_at: now,
        },
        updated_at: now,
      };
      this.store.append({
        type: 'dispute.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'resolver',
        revision: updated.revision,
        payload: { dispute: asJson(resolved) },
      });
      this.updateObligation(
        updated,
        actor,
        updated.funds_state === 'released' ? 'released' : updated.funds_state === 'refunded' ? 'refunded' : 'partially-released',
        outcome.transactionRefs
      );
      const finalOp: OperationRecord = {
        ...operation,
        status: 'succeeded',
        external_state: outcome.externalState,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: null,
        reason: null,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      if (updated.public_projection) this.emitPublicUpdate(updated);
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: 'succeeded',
          external_state: outcome.externalState,
          dispute_id: dispute.dispute_id,
          dispute_status: 'resolved',
          milestone_id: milestoneId,
          milestone_state: m.state,
          release_minor: resolution.releaseMinor.toString(),
          refund_minor: resolution.refundMinor.toString(),
          transaction_refs: outcome.transactionRefs,
        },
        200,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'resolve-dispute', jobId, operationId, 200, result.body);
      return result;
    }
    if (outcome.status === 'pending' || outcome.status === 'unknown') {
      const updated = clone(order);
      if (outcome.status === 'unknown' && updated.job_state !== 'unknown') {
        assertJobTransition(updated.job_state, 'unknown', 'mark-unknown');
        updated.job_state = 'unknown';
      }
      await this.syncReservation(updated);
      updated.funds_state =
        outcome.status === 'pending'
          ? resolution.releaseMinor > 0n
            ? 'release-pending'
            : 'refund-pending'
          : 'unknown';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'resolve',
        status: outcome.status,
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'resolver', 'job.updated', {
        action: 'resolve-dispute',
        milestone_id: milestoneId,
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: outcome.status,
        external_state: outcome.externalState,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: outcome.code,
        reason: outcome.reason,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: outcome.status,
          external_state: outcome.externalState,
          dispute_id: dispute.dispute_id,
          reason_code: outcome.code,
          reason: outcome.reason,
        },
        202,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'resolve-dispute', jobId, operationId, 202, result.body);
      return result;
    }
    const updated = clone(order);
    if (updated.job_state === 'unknown') {
      assertJobTransition(updated.job_state, 'resolution-pending', 'reconcile');
      updated.job_state = 'resolution-pending';
    }
    await this.syncReservation(updated);
    updated.funds_state = computeFundsState({
      hasReservation: true,
      reservation: updated.reservation,
      pendingOperation: {
        kind: resolution.releaseMinor > 0n ? 'release' : 'refund',
        status: 'failed',
      },
    });
    updated.revision += 1;
    updated.updated_at = now;
    updated.last_operation = {
      operation_id: operationId,
      kind: 'resolve',
      status: 'failed',
      external_state: outcome.externalState,
    };
    this.persistOrder(updated, actor, 'resolver', 'job.updated', {
      action: 'resolve-dispute',
      milestone_id: milestoneId,
      operation_id: operationId,
    });
    const finalOp: OperationRecord = {
      ...operation,
      status: 'failed',
      external_state: outcome.externalState,
      reason_code: outcome.code,
      reason: outcome.reason,
      updated_at: now,
    };
    this.store.append({
      type: 'operation.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: updated.revision,
      payload: { operation: asJson(finalOp) },
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        operation_id: operationId,
        operation_status: 'failed',
        external_state: outcome.externalState,
        dispute_id: dispute.dispute_id,
        reason_code: outcome.code,
        reason: outcome.reason,
      },
      403,
      finalOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'resolve-dispute', jobId, operationId, 403, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Cancellation
  // -------------------------------------------------------------------------

  async cancelJob(
    actor: Actor,
    jobId: string,
    input: CancelJobRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'cancel', jobId, input);
    if (idem.existing) return this.resumeOrReplayCancel(actor, jobId, idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const role = this.requireParty(order, actor);
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    const cancellable: JobState[] = [
      'draft',
      'published',
      'accepted',
      'funding-pending',
      'funding-failed',
      'funded',
      'active',
      'milestone-submitted',
      'review',
      'changes-requested',
      'review-overdue',
      'release-pending',
    ];
    if (!cancellable.includes(order.job_state)) {
      throw this.conflict(order, 'ILLEGAL_TRANSITION', `Cannot cancel a job in state ${order.job_state}`);
    }
    const workStarted =
      order.execution_state !== 'not-started' ||
      this.store.listDeliveries(jobId).length > 0 ||
      order.milestones.some((m) => parseAmountMinor(m.released_amount_minor) > 0n);
    if (!workStarted && role !== 'requester') {
      throw this.forbidden(order, 'Only the requester can cancel before work starts');
    }
    if (order.job_state === 'funding-pending') {
      const pendingFund = this.store.findPendingOperation(jobId, 'fund', null);
      if (pendingFund) {
        throw new OrderError(
          409,
          'OPERATION_PENDING_RECONCILE',
          `Funding operation ${pendingFund.operation_id} is ${pendingFund.status}; reconcile it before cancelling`,
          { ...this.stateExtra(order), operation_id: pendingFund.operation_id, operation_status: pendingFund.status }
        );
      }
    }
    const now = this.clock();
    const operationId = this.newId('op');
    const reservation = order.escrow_ref ? await this.wallet.getReservation(order.escrow_ref) : null;
    const remaining = reservation ? parseAmountMinor(reservation.remainingMinor) : 0n;
    let approvals: ApprovalDecision[] = [];
    if (remaining > 0n) {
      const accepted = order.accepted_terms;
      if (!accepted) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted terms');
      const policy = await this.wallet.getPolicy(order.requester.wallet_id);
      if (!policy) throw new OrderError(422, 'WALLET_NOT_FOUND', `Wallet ${order.requester.wallet_id} not found`);
      if (workStarted) {
        if (!input.authorization || input.authorization.kind !== 'mutual') {
          throw this.forbidden(
            order,
            'Cancellation after work started requires mutual approval from both parties',
            'CANCELLATION_REQUIRES_MUTUAL'
          );
        }
        if (!order.worker) throw this.conflict(order, 'NOT_ACCEPTED', 'Order has no accepted worker');
        const approvalIds = this.normalizeApprovalIds(input.authorization.approval_ids);
        approvals = this.loadApprovals(order, approvalIds);
        const expectedBinding: ApprovalBinding = {
          action: 'cancel',
          job_id: jobId,
          milestone_id: null,
          amount_minor: remaining.toString(),
          currency: accepted.amount.currency,
          beneficiary_ids: [order.requester.principal_id],
          wallet_id: order.requester.wallet_id,
          terms_digest: accepted.accepted_terms_digest,
          policy_revision: policy.policyRevision,
        };
        const check = verifyPartyApprovalSet({
          approvals,
          requiredApproverIds: [order.requester.principal_id, order.worker.principal_id],
          expected: expectedBinding,
          policyRevision: policy.policyRevision,
          now,
        });
        if (!check.ok) {
          throw new OrderError(403, check.code ?? 'INSUFFICIENT_APPROVALS', check.reason ?? 'Mutual cancellation requires both parties', this.stateExtra(order));
        }
      }
    }
    const pendingRefund = this.store.findPendingOperation(jobId, 'refund', null);
    if (pendingRefund) return this.pendingResponse(order, pendingRefund, actor);
    const pendingOp: OperationRecord = {
      operation_id: operationId,
      job_id: jobId,
      milestone_id: null,
      kind: 'cancel',
      status: 'pending',
      external_state: remaining > 0n ? 'pending' : 'not-applicable',
      idempotency_key: idem.key,
      request_digest: idem.requestHash,
      amount_minor: remaining > 0n ? remaining.toString() : null,
      currency: remaining > 0n ? order.accepted_terms!.amount.currency : null,
      reservation_ref: order.escrow_ref,
      transaction_refs: [],
      external_ref: null,
      reason_code: null,
      reason: null,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    this.store.append({
      type: 'operation.created',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: role,
      revision: order.revision + 1,
      payload: { operation: asJson(pendingOp) },
    });
    const working = clone(order);
    working.revision += 1;
    working.updated_at = now.toISOString();
    working.last_operation = {
      operation_id: operationId,
      kind: 'cancel',
      status: 'pending',
      external_state: pendingOp.external_state,
    };
    if (remaining > 0n) working.funds_state = 'refund-pending';
    this.persistOrder(working, actor, role, 'job.updated', {
      action: 'cancel',
      operation_id: operationId,
    });
    if (approvals.length > 0) this.consumeApprovals(approvals, operationId, actor, working.revision);
    const pendingResult = this.buildResult(
      working,
      actor,
      { operation_id: operationId, operation_status: 'pending', external_state: pendingOp.external_state },
      202,
      pendingOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'cancel', jobId, operationId, 202, pendingResult.body);
    if (remaining === 0n) {
      return this.finalizeCancel(actor, jobId, operationId, null, idem);
    }
    const outcome = await this.escrow.refund({
      operationKey: walletOperationKey(jobId, 'refund', null, idem.key),
      order: working,
      milestone: null,
      amountMinor: remaining.toString(),
    });
    return this.finalizeCancel(actor, jobId, operationId, outcome, idem);
  }

  private async resumeOrReplayCancel(
    actor: Actor,
    jobId: string,
    existing: IdempotencyRecord
  ): Promise<CommandResult> {
    if (!existing.operation_id) return this.replayStored(existing);
    const operation = this.store.getOperation(existing.operation_id);
    const order = this.requireOrder(jobId);
    if (!operation) return this.replayStored(existing);
    if (operation.status === 'succeeded' || operation.status === 'failed') {
      if (existing.response_body && existing.response_status !== 202) {
        return { status: existing.response_status, body: existing.response_body as unknown as CommandResponse };
      }
      return this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reason_code: operation.reason_code,
          reason: operation.reason,
        },
        operation.status === 'succeeded' ? 200 : 403,
        operation
      );
    }
    if (!operation.amount_minor || parseAmountMinor(operation.amount_minor) === 0n) {
      return this.finalizeCancel(actor, jobId, operation.operation_id, null, {
        key: existing.key,
        requestHash: existing.request_hash,
      });
    }
    const outcome = await this.escrow.resumeRefund({
      operationKey: walletOperationKey(jobId, 'refund', null, existing.key),
      order,
      milestoneId: null,
      amountMinor: operation.amount_minor,
    });
    return this.finalizeCancel(actor, jobId, operation.operation_id, outcome, {
      key: existing.key,
      requestHash: existing.request_hash,
    });
  }

  private async finalizeCancel(
    actor: Actor,
    jobId: string,
    operationId: string,
    outcome: EscrowOutcome | null,
    idem: { key: string; requestHash: string }
  ): Promise<CommandResult> {
    const order = this.requireOrder(jobId);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(500, 'OPERATION_MISSING', `Operation ${operationId} not found`);
    const now = this.nowIso();
    if (!outcome || outcome.status === 'succeeded') {
      const updated = clone(order);
      if (updated.job_state === 'unknown') {
        assertJobTransition(updated.job_state, 'cancelled', 'reconcile');
      } else {
        assertJobTransition(updated.job_state, 'cancelled', 'cancel');
      }
      updated.job_state = 'cancelled';
      updated.execution_state = 'cancelled';
      for (const m of updated.milestones) {
        if (m.state === 'released' || m.state === 'refunded' || m.state === 'closed' || m.state === 'cancelled') {
          continue;
        }
        const remaining =
          parseAmountMinor(m.amount.amount_minor) -
          parseAmountMinor(m.released_amount_minor) -
          parseAmountMinor(m.refunded_amount_minor);
        if (remaining > 0n) {
          assertMilestoneTransition(m.state, 'cancelled', 'cancel');
          m.state = 'cancelled';
          m.refunded_amount_minor = (
            parseAmountMinor(m.refunded_amount_minor) + remaining
          ).toString();
          m.updated_at = now;
        }
      }
      await this.syncReservation(updated);
      updated.funds_state = updated.reservation
        ? computeFundsState({
            hasReservation: true,
            reservation: updated.reservation,
            pendingOperation: { kind: 'refund', status: 'succeeded' },
          })
        : 'unfunded';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'cancel',
        status: 'succeeded',
        external_state: outcome?.externalState ?? 'not-applicable',
      };
      this.closePublicProjection(updated);
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'cancel',
        operation_id: operationId,
      });
      if (outcome && outcome.transactionRefs.length > 0) {
        this.updateObligation(updated, actor, 'refunded', outcome.transactionRefs);
      }
      const finalOp: OperationRecord = {
        ...operation,
        status: 'succeeded',
        external_state: outcome?.externalState ?? 'not-applicable',
        transaction_refs: outcome?.transactionRefs ?? [],
        external_ref: outcome?.externalRef ?? null,
        reason_code: null,
        reason: null,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      if (updated.public_projection) this.emitPublicUpdate(updated);
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: 'succeeded',
          external_state: finalOp.external_state,
          transaction_refs: finalOp.transaction_refs,
        },
        200,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'cancel', jobId, operationId, 200, result.body);
      return result;
    }
    if (outcome.status === 'pending' || outcome.status === 'unknown') {
      const updated = clone(order);
      if (outcome.status === 'unknown' && updated.job_state !== 'unknown') {
        assertJobTransition(updated.job_state, 'unknown', 'mark-unknown');
        updated.job_state = 'unknown';
      }
      await this.syncReservation(updated);
      updated.funds_state = outcome.status === 'pending' ? 'refund-pending' : 'unknown';
      updated.revision += 1;
      updated.updated_at = now;
      updated.last_operation = {
        operation_id: operationId,
        kind: 'cancel',
        status: outcome.status,
        external_state: outcome.externalState,
      };
      this.persistOrder(updated, actor, 'requester', 'job.updated', {
        action: 'cancel',
        operation_id: operationId,
      });
      const finalOp: OperationRecord = {
        ...operation,
        status: outcome.status,
        external_state: outcome.externalState,
        transaction_refs: outcome.transactionRefs,
        external_ref: outcome.externalRef,
        reason_code: outcome.code,
        reason: outcome.reason,
        updated_at: now,
      };
      this.store.append({
        type: 'operation.updated',
        job_id: jobId,
        actor_id: actor.principalId,
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(finalOp) },
      });
      const result = this.buildResult(
        updated,
        actor,
        {
          operation_id: operationId,
          operation_status: outcome.status,
          external_state: outcome.externalState,
          reason_code: outcome.code,
          reason: outcome.reason,
        },
        202,
        finalOp
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'cancel', jobId, operationId, 202, result.body);
      return result;
    }
    const updated = clone(order);
    if (updated.job_state === 'unknown') {
      assertJobTransition(updated.job_state, 'funded', 'reconcile');
      updated.job_state = 'funded';
    }
    await this.syncReservation(updated);
    updated.funds_state = computeFundsState({
      hasReservation: true,
      reservation: updated.reservation,
      pendingOperation: { kind: 'refund', status: 'failed' },
    });
    updated.revision += 1;
    updated.updated_at = now;
    updated.last_operation = {
      operation_id: operationId,
      kind: 'cancel',
      status: 'failed',
      external_state: outcome.externalState,
    };
    this.persistOrder(updated, actor, 'requester', 'job.updated', {
      action: 'cancel',
      operation_id: operationId,
    });
    const finalOp: OperationRecord = {
      ...operation,
      status: 'failed',
      external_state: outcome.externalState,
      reason_code: outcome.code,
      reason: outcome.reason,
      updated_at: now,
    };
    this.store.append({
      type: 'operation.updated',
      job_id: jobId,
      actor_id: actor.principalId,
      actor_role: 'system',
      revision: updated.revision,
      payload: { operation: asJson(finalOp) },
    });
    const result = this.buildResult(
      updated,
      actor,
      {
        operation_id: operationId,
        operation_status: 'failed',
        external_state: outcome.externalState,
        reason_code: outcome.code,
        reason: outcome.reason,
      },
      403,
      finalOp
    );
    this.recordIdempotency(actor, idem.key, idem.requestHash, 'cancel', jobId, operationId, 403, result.body);
    return result;
  }

  // -------------------------------------------------------------------------
  // Review expiry
  // -------------------------------------------------------------------------

  /**
   * Process requester reviews whose deadline has passed. An expired review
   * auto-releases only when the accepted terms AND the wallet mandate both
   * authorize it; otherwise it becomes `review-overdue` and preserves the
   * reservation. Nothing releases on a worker's own verdict.
   */
  async expireReviews(now: Date = this.clock()): Promise<CommandResult[]> {
    const results: CommandResult[] = [];
    for (const order of this.store.allOrders()) {
      if (order.job_state !== 'review') continue;
      const milestone = order.milestones.find((m) => m.state === 'in-review');
      if (!milestone) continue;
      const accepted = order.accepted_terms;
      if (!accepted) continue;
      const deadline = milestone.review_deadline ?? accepted.acceptance.review_deadline;
      if (now.getTime() <= Date.parse(deadline)) continue;
      const actor: Actor = { principalId: order.requester.principal_id };
      const policy = await this.wallet.getPolicy(order.requester.wallet_id);
      const autoAuthorized =
        accepted.acceptance.auto_release_on_review_expiry === true &&
        policy?.allowAutoReleaseOnReviewExpiry === true;
      if (!autoAuthorized) {
        const updated = clone(order);
        const m = updated.milestones.find((x) => x.milestone_id === milestone.milestone_id)!;
        assertJobTransition(updated.job_state, 'review-overdue', 'review-expire');
        updated.job_state = 'review-overdue';
        assertMilestoneTransition(m.state, 'review-overdue', 'review-expire');
        m.state = 'review-overdue';
        m.updated_at = now.toISOString();
        updated.revision += 1;
        updated.updated_at = now.toISOString();
        this.persistOrder(updated, actor, 'system', 'job.updated', {
          action: 'review-expire',
          milestone_id: milestone.milestone_id,
          auto_release: false,
        });
        results.push(
          this.buildResult(
            updated,
            actor,
            {
              milestone_id: milestone.milestone_id,
              auto_release: false,
              reason_code: 'REVIEW_OVERDUE',
              reason: 'Review deadline passed without explicit auto-release authorization; reservation preserved',
            },
            200
          )
        );
        continue;
      }
      // Explicit auto-release authorization in both accepted terms and wallet mandate.
      const updated = clone(order);
      const m = updated.milestones.find((x) => x.milestone_id === milestone.milestone_id)!;
      assertJobTransition(updated.job_state, 'release-pending', 'review-expire');
      updated.job_state = 'release-pending';
      assertMilestoneTransition(m.state, 'verified', 'review-expire');
      m.state = 'verified';
      m.updated_at = now.toISOString();
      updated.execution_state = 'verified';
      updated.revision += 1;
      updated.updated_at = now.toISOString();
      this.persistOrder(updated, actor, 'system', 'job.updated', {
        action: 'review-expire',
        milestone_id: milestone.milestone_id,
        auto_release: true,
      });
      const operationId = this.newId('op');
      const amountMinor = (
        parseAmountMinor(m.amount.amount_minor) -
        parseAmountMinor(m.released_amount_minor) -
        parseAmountMinor(m.refunded_amount_minor)
      ).toString();
      const pendingOp: OperationRecord = {
        operation_id: operationId,
        job_id: order.job_id,
        milestone_id: m.milestone_id,
        kind: 'release',
        status: 'pending',
        external_state: 'pending',
        idempotency_key: `auto-review-expiry:${order.job_id}:${m.milestone_id}:${accepted.accepted_terms_digest}`,
        request_digest: canonicalDigest({ action: 'auto-release', job_id: order.job_id, milestone_id: m.milestone_id }),
        amount_minor: amountMinor,
        currency: accepted.amount.currency,
        reservation_ref: updated.escrow_ref,
        transaction_refs: [],
        external_ref: null,
        reason_code: null,
        reason: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      };
      this.store.append({
        type: 'operation.created',
        job_id: order.job_id,
        actor_id: 'system',
        actor_role: 'system',
        revision: updated.revision,
        payload: { operation: asJson(pendingOp) },
      });
      const working = clone(updated);
      const wm = working.milestones.find((x) => x.milestone_id === m.milestone_id)!;
      assertMilestoneTransition(wm.state, 'release-pending', 'release-start');
      wm.state = 'release-pending';
      wm.release_operation_id = operationId;
      wm.updated_at = now.toISOString();
      working.funds_state = 'release-pending';
      working.revision += 1;
      working.updated_at = now.toISOString();
      working.last_operation = {
        operation_id: operationId,
        kind: 'release',
        status: 'pending',
        external_state: 'pending',
      };
      this.persistOrder(working, actor, 'system', 'job.updated', {
        action: 'auto-release',
        milestone_id: m.milestone_id,
        operation_id: operationId,
      });
      const outcome = await this.escrow.releasePreAuthorized({
        operationKey: walletOperationKey(order.job_id, 'auto-release', m.milestone_id, accepted.accepted_terms_digest),
        order: working,
        milestone: wm,
        amountMinor,
      });
      const result = await this.finalizeRelease(
        actor,
        order.job_id,
        m.milestone_id,
        operationId,
        outcome,
        {
          key: pendingOp.idempotency_key,
          requestHash: pendingOp.request_digest,
        }
      );
      results.push(result);
    }
    return results;
  }

  // -------------------------------------------------------------------------
  // Reconciliation
  // -------------------------------------------------------------------------

  async reconcileOperation(
    actor: Actor,
    jobId: string,
    operationId: string,
    input: ReconcileRequest,
    idempotencyKey: string
  ): Promise<CommandResult> {
    const idem = this.checkIdempotency(actor, idempotencyKey, 'reconcile', jobId, {
      operation_id: operationId,
      ...input,
    });
    if (idem.existing) return this.replayStored(idem.existing);
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    this.requireParty(order, actor);
    const expected = this.requireExpectedRevision(input.expected_revision);
    this.assertRevision(order, expected);
    const operation = this.store.getOperation(operationId);
    if (!operation || operation.job_id !== jobId) {
      throw new OrderError(404, 'OPERATION_NOT_FOUND', `Operation ${operationId} not found for job ${jobId}`, this.stateExtra(order));
    }
    if (operation.status !== 'pending' && operation.status !== 'unknown') {
      const result = this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reconciled: false,
        },
        200,
        operation
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'reconcile', jobId, operationId, 200, result.body);
      return result;
    }
    const command: 'fund' | 'release' | 'refund' =
      operation.kind === 'fund' ? 'fund' : operation.kind === 'release' ? 'release' : 'refund';
    const operationKey = walletOperationKey(jobId, command, operation.milestone_id, operation.idempotency_key);
    const walletOp = await this.escrow.reconcile(operationKey);
    if (!walletOp) {
      const result = this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: operation.status,
          external_state: operation.external_state,
          reconciled: false,
          reason_code: 'OPERATION_STILL_UNKNOWN',
          reason: 'Wallet has no record of this operation yet; it is not assumed failed',
        },
        202,
        operation
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'reconcile', jobId, operationId, 202, result.body);
      return result;
    }
    if (walletOp.status === 'pending' || walletOp.status === 'unknown') {
      const result = this.buildResult(
        order,
        actor,
        {
          operation_id: operation.operation_id,
          operation_status: walletOp.status,
          external_state: walletOp.externalState,
          reconciled: false,
          reason_code: 'OPERATION_STILL_PENDING',
          reason: `Wallet operation is still ${walletOp.status}; no settlement recorded`,
        },
        202,
        operation
      );
      this.recordIdempotency(actor, idem.key, idem.requestHash, 'reconcile', jobId, operationId, 202, result.body);
      return result;
    }
    const outcome = escrowOutcomeFromOperation(walletOp);
    if (operation.kind === 'fund') {
      return this.finalizeFund(actor, jobId, operationId, outcome, {
        key: idem.key,
        requestHash: idem.requestHash,
      });
    }
    if (operation.kind === 'release') {
      return this.finalizeRelease(
        actor,
        jobId,
        operation.milestone_id!,
        operationId,
        outcome,
        { key: idem.key, requestHash: idem.requestHash }
      );
    }
    if (operation.kind === 'refund') {
      return this.finalizeRefund(
        actor,
        jobId,
        operation.milestone_id ?? '',
        operationId,
        outcome,
        { key: idem.key, requestHash: idem.requestHash },
        'mutual'
      );
    }
    if (operation.kind === 'resolve') {
      const milestone = this.requireMilestone(order, operation.milestone_id!);
      const dispute = milestone.dispute_id ? this.store.getDispute(milestone.dispute_id) : undefined;
      const remaining =
        parseAmountMinor(milestone.amount.amount_minor) -
        parseAmountMinor(milestone.released_amount_minor) -
        parseAmountMinor(milestone.refunded_amount_minor);
      const releaseMinor = dispute?.resolution ? parseAmountMinor(dispute.resolution.release_minor) : remaining;
      const refundMinor = dispute?.resolution ? parseAmountMinor(dispute.resolution.refund_minor) : 0n;
      return this.finalizeResolve(
        actor,
        jobId,
        operation.milestone_id!,
        operationId,
        outcome,
        { key: idem.key, requestHash: idem.requestHash },
        { releaseMinor, refundMinor, rationaleRef: dispute?.resolution?.rationale_ref ?? 'resolution' }
      );
    }
    if (operation.kind === 'cancel') {
      return this.finalizeCancel(actor, jobId, operationId, outcome, {
        key: idem.key,
        requestHash: idem.requestHash,
      });
    }
    throw new OrderError(422, 'UNSUPPORTED_OPERATION', `Operation kind ${operation.kind} cannot be reconciled`);
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async getJob(actor: Actor, jobId: string): Promise<JobView> {
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    const role = this.requireParty(order, actor);
    const bids = this.store.listBids(jobId);
    const disputes = this.store.listDisputes(jobId);
    const isResolver = disputes.some((d) => d.resolver_id === actor.principalId);
    if (role === 'worker' && !isResolver) {
      return {
        order,
        bids: bids.filter((b) => b.worker.principal_id === actor.principalId),
        approvals: [],
        deliveries: this.store.listDeliveries(jobId),
        obligations: this.store.listObligations(jobId),
        operations: this.store.listOperations(jobId),
        disputes,
        chain_valid: this.store.verifyEventChain().valid,
        next_allowed_actions: this.nextAllowedActions(order, actor),
      };
    }
    return {
      order,
      bids,
      approvals: this.store.listApprovals(jobId),
      deliveries: this.store.listDeliveries(jobId),
      obligations: this.store.listObligations(jobId),
      operations: this.store.listOperations(jobId),
      disputes,
      chain_valid: this.store.verifyEventChain().valid,
      next_allowed_actions: this.nextAllowedActions(order, actor),
    };
  }

  async listJobs(actor: Actor, filter: ListJobsFilter = {}): Promise<Page<JobSummary>> {
    this.requirePrincipal(actor);
    const role = filter.role ?? 'any';
    const all = this.store.allOrders();
    const visible = all.filter((order) => {
      const isBuyer = order.requester.principal_id === actor.principalId;
      const isSeller = order.worker?.principal_id === actor.principalId;
      if (role === 'buyer' && !isBuyer) return false;
      if (role === 'seller' && !isSeller) return false;
      if (role === 'any' && !isBuyer && !isSeller) return false;
      if (filter.state && order.job_state !== filter.state) return false;
      if (filter.visibility && order.visibility !== filter.visibility) return false;
      return true;
    });
    let page: Page<JobOrder>;
    try {
      page = paginateOrders(visible, { limit: filter.limit, cursor: filter.cursor });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    return {
      items: page.items.map((order) => this.toSummary(order, actor)),
      next_cursor: page.next_cursor,
    };
  }

  private toSummary(order: JobOrder, actor: Actor): JobSummary {
    const amount = order.accepted_terms?.amount ?? order.terms.worker_constraints.max_price;
    return {
      job_id: order.job_id,
      revision: order.revision,
      job_state: order.job_state,
      funds_state: order.funds_state,
      execution_state: order.execution_state,
      visibility: order.visibility,
      requester_principal_id: order.requester.principal_id,
      worker_principal_id: order.worker?.principal_id ?? null,
      amount_minor: amount.amount_minor,
      currency: amount.currency,
      milestone_count: order.accepted_terms?.milestones.length ?? order.terms.milestones.length,
      terms_digest: order.terms_digest,
      accepted_terms_digest: order.accepted_terms_digest,
      created_at: order.created_at,
      updated_at: order.updated_at,
      next_allowed_actions: this.nextAllowedActions(order, actor),
    };
  }

  async listPublicJobs(filter: PublicJobsFilter = {}): Promise<Page<PublicJobProjection>> {
    const all = this.store.allOrders().filter((order) => {
      if (order.visibility !== 'public' || !order.public_projection) return false;
      if (order.public_projection.status !== 'open') return false;
      if (filter.kind && order.public_projection.fulfillment_kind !== filter.kind) return false;
      if (filter.jurisdiction && !order.public_projection.jurisdictions.includes(filter.jurisdiction)) return false;
      if (filter.party_type && !order.public_projection.party_types.includes(filter.party_type as never)) return false;
      return true;
    });
    let page: Page<JobOrder>;
    try {
      page = paginateOrders(all, { limit: filter.limit, cursor: filter.cursor });
    } catch (err) {
      throw this.fromValidationError(err);
    }
    return {
      items: page.items.map((o) => clone(o.public_projection!)),
      next_cursor: page.next_cursor,
    };
  }

  getPublicJob(publicJobId: string): PublicJobProjection | null {
    const order = this.store
      .allOrders()
      .find((o) => o.public_job_id === publicJobId && o.visibility === 'public');
    if (!order || !order.public_projection) return null;
    return clone(order.public_projection);
  }

  async getReceipts(actor: Actor, jobId: string): Promise<ReceiptBundle> {
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    this.requireParty(order, actor);
    const accepted = order.accepted_terms;
    const operations = this.store.listOperations(jobId);
    const obligations = this.store.listObligations(jobId);
    const deliveries = this.store.listDeliveries(jobId);
    const chain = this.store.verifyEventChain();
    const ledgerRefs = new Set<string>();
    for (const op of operations) for (const tx of op.transaction_refs) ledgerRefs.add(tx);
    for (const ob of obligations) for (const tx of ob.transaction_refs) ledgerRefs.add(tx);
    const released = order.milestones.reduce(
      (sum, m) => sum + parseAmountMinor(m.released_amount_minor),
      0n
    );
    const refunded = order.milestones.reduce(
      (sum, m) => sum + parseAmountMinor(m.refunded_amount_minor),
      0n
    );
    const acceptedAmount = accepted ? parseAmountMinor(accepted.amount.amount_minor) : 0n;
    const remaining = acceptedAmount - released - refunded;
    const lastOp = operations.length > 0 ? operations[operations.length - 1] : null;
    const paid =
      order.job_state === 'completed' &&
      order.funds_state === 'released' &&
      refunded === 0n &&
      order.milestones.length > 0 &&
      order.milestones.every((m) => m.state === 'released') &&
      operations.every((op) => op.status !== 'pending' && op.status !== 'unknown');
    return {
      schema: RECEIPT_SCHEMA,
      job_id: jobId,
      generated_at: this.nowIso(),
      terms: {
        terms_digest: order.terms_digest,
        terms_revision: order.terms_revision,
        accepted_terms_digest: order.accepted_terms_digest,
        bid_id: order.accepted_bid_id,
        bid_digest: accepted?.bid_digest ?? null,
      },
      execution: {
        execution_state: order.execution_state,
        deliveries,
        verification_results: order.milestones
          .filter((m) => m.verification_result !== null)
          .map((m) => ({
            milestone_id: m.milestone_id,
            decision: m.verification_result!.decision,
            verified_by: m.verification_result!.verified_by,
            verified_at: m.verification_result!.verified_at,
            reasons: m.verification_result!.reasons,
            evidence_refs: m.verification_result!.evidence_refs,
          })),
      },
      financial: {
        funds_state: order.funds_state,
        obligations,
        operations,
        ledger_transaction_refs: [...ledgerRefs],
        external_state: lastOp?.external_state ?? 'not-applicable',
        zero_rake: {
          platform_fee_minor: '0',
          beneficiary_allocations: accepted?.beneficiary_allocations ?? [],
          third_party_costs: [],
          conservation: {
            accepted_amount_minor: acceptedAmount.toString(),
            allocated_minor: accepted
              ? accepted.beneficiary_allocations
                  .reduce((sum, a) => sum + parseAmountMinor(a.amount.amount_minor), 0n)
                  .toString()
              : '0',
            released_minor: released.toString(),
            refunded_minor: refunded.toString(),
            remaining_minor: remaining.toString(),
          },
        },
        paid,
      },
      approvals: this.store.listApprovals(jobId),
      disputes: this.store.listDisputes(jobId),
      events: {
        last_seq: this.store.lastSeq(),
        chain_head: chain.head,
        chain_valid: chain.valid,
      },
    };
  }

  async getOperation(actor: Actor, operationId: string): Promise<OperationRecord> {
    this.requirePrincipal(actor);
    const operation = this.store.getOperation(operationId);
    if (!operation) throw new OrderError(404, 'OPERATION_NOT_FOUND', `Operation ${operationId} not found`);
    const order = this.requireOrder(operation.job_id);
    this.requireParty(order, actor);
    return operation;
  }

  async getEvents(actor: Actor, jobId: string, afterSeq = 0): Promise<OrderEvent[]> {
    this.requirePrincipal(actor);
    const order = this.requireOrder(jobId);
    this.requireParty(order, actor);
    return this.store.getEvents(jobId).filter((e) => e.seq > afterSeq);
  }

  getPublicEvents(afterSeq = 0): PublicOrderEvent[] {
    return this.store.getPublicEvents(afterSeq);
  }

  verifyIntegrity(): { valid: boolean; brokenAtSeq: number | null; eventCount: number; head: string } {
    return this.store.verifyEventChain();
  }
}

export function createOrderService(options: OrderServiceOptions): OrderService {
  return new OrderService(options);
}

export function createBankOrderService(
  bank: ConstructorParameters<typeof BankWalletPort>[0],
  options: Omit<OrderServiceOptions, 'wallet'> & { rail?: ConstructorParameters<typeof BankWalletPort>[1] } = {}
): OrderService {
  const { rail, ...rest } = options;
  const wallet = new BankWalletPort(bank, rail);
  return new OrderService({ ...rest, wallet });
}
