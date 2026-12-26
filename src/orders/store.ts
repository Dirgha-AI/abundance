/**
 * Event-sourced order store.
 *
 * Immutable events are appended to a hash chain; every queryable projection
 * (orders, bids, approvals, deliveries, operations, obligations, disputes,
 * idempotency records, principals) is derived from those events. Replaying the
 * same event list rebuilds the same projections, and a tampered event breaks
 * `verifyEventChain()` — the service never reports a projection as verified
 * when its event history fails verification.
 *
 * Optional `FileEventLog` persistence appends each event as one JSON line so a
 * restarted process can replay the log. The store itself owns no money state:
 * wallet balances and ledger entries live in the existing Abundance wallet /
 * ledger, referenced by `transaction_refs` on obligations and operations.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalDigest, GENESIS_HASH } from './canonical.js';
import type {
  ApprovalDecision,
  Bid,
  DeliveryRecord,
  DisputeRecord,
  FundingObligation,
  IdempotencyRecord,
  JobOrder,
  JsonObject,
  OperationRecord,
  OrderEvent,
  OrderEventType,
  Principal,
  PublicOrderEvent,
} from './schema.js';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from './schema.js';
import type { ActorRole } from './transitions.js';

export class OrderStoreError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'OrderStoreError';
  }
}

export interface AppendEventInput {
  type: OrderEventType;
  job_id: string | null;
  actor_id: string;
  actor_role: ActorRole;
  revision: number | null;
  payload: JsonObject;
  public?: boolean;
  at?: string;
  event_id?: string;
}

export interface OrderStoreOptions {
  events?: OrderEvent[];
  log?: FileEventLog;
  clock?: () => Date;
  idGenerator?: () => string;
}

export interface EventChainVerification {
  valid: boolean;
  brokenAtSeq: number | null;
  eventCount: number;
  head: string;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface PageRequest {
  limit?: number;
  cursor?: string | null;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function encodeCursor(createdAt: string, jobId: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, j: jobId }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { c: string; j: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      c?: unknown;
      j?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.j !== 'string') {
      throw new Error('shape');
    }
    return { c: parsed.c, j: parsed.j };
  } catch {
    throw new OrderStoreError('INVALID_CURSOR', 'Pagination cursor is invalid');
  }
}

export function paginateOrders(orders: JobOrder[], request: PageRequest = {}): Page<JobOrder> {
  const limit = request.limit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new OrderStoreError('INVALID_LIMIT', `limit must be between 1 and ${MAX_PAGE_LIMIT}`);
  }
  const sorted = [...orders].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? 1 : -1;
    return a.job_id < b.job_id ? -1 : a.job_id > b.job_id ? 1 : 0;
  });
  let filtered = sorted;
  if (request.cursor) {
    const { c, j } = decodeCursor(request.cursor);
    filtered = sorted.filter(
      (o) => o.created_at < c || (o.created_at === c && o.job_id > j)
    );
  }
  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const last = page[page.length - 1];
  return {
    items: page.map(clone),
    next_cursor: hasMore && last ? encodeCursor(last.created_at, last.job_id) : null,
  };
}

export class FileEventLog {
  constructor(private readonly filePath: string) {}

  load(): OrderEvent[] {
    if (!existsSync(this.filePath)) return [];
    const lines = readFileSync(this.filePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    return lines.map((line, index) => {
      try {
        return JSON.parse(line) as OrderEvent;
      } catch {
        throw new OrderStoreError('EVENT_LOG_CORRUPT', `Event log line ${index + 1} is not valid JSON`);
      }
    });
  }

  append(event: OrderEvent): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
  }
}

export class OrderStore {
  private events: OrderEvent[] = [];
  private orders = new Map<string, JobOrder>();
  private bids = new Map<string, Bid>();
  private approvals = new Map<string, ApprovalDecision>();
  private deliveries = new Map<string, DeliveryRecord>();
  private operations = new Map<string, OperationRecord>();
  private obligations = new Map<string, FundingObligation>();
  private disputes = new Map<string, DisputeRecord>();
  private idempotency = new Map<string, IdempotencyRecord>();
  private principals = new Map<string, Principal>();
  private listeners = new Set<(event: OrderEvent) => void>();
  private readonly log?: FileEventLog;
  private readonly clock: () => Date;
  private readonly idGenerator: () => string;

  constructor(options: OrderStoreOptions = {}) {
    this.log = options.log;
    this.clock = options.clock ?? (() => new Date());
    this.idGenerator = options.idGenerator ?? (() => `evt_${randomUUID()}`);
    const initial = options.events ?? options.log?.load() ?? [];
    if (initial.length > 0) this.replay(initial);
  }

  /** Rebuild projections from an ordered event list; refuses a broken chain. */
  replay(events: OrderEvent[]): void {
    this.events = [];
    this.orders.clear();
    this.bids.clear();
    this.approvals.clear();
    this.deliveries.clear();
    this.operations.clear();
    this.obligations.clear();
    this.disputes.clear();
    this.idempotency.clear();
    this.principals.clear();
    let prev = GENESIS_HASH;
    for (let i = 0; i < events.length; i++) {
      const event = clone(events[i]);
      if (event.seq !== i + 1) {
        throw new OrderStoreError('EVENT_CHAIN_INVALID', `Event seq ${event.seq} out of order at index ${i}`);
      }
      if (event.prev_hash !== prev) {
        throw new OrderStoreError('EVENT_CHAIN_INVALID', `Event ${event.seq} prev_hash mismatch`);
      }
      const expected = this.computeHash(event);
      if (event.hash !== expected) {
        throw new OrderStoreError('EVENT_CHAIN_INVALID', `Event ${event.seq} hash mismatch`);
      }
      this.applyEvent(event);
      this.events.push(event);
      prev = event.hash;
    }
  }

  private computeHash(event: Omit<OrderEvent, 'hash'>): string {
    return canonicalDigest({
      seq: event.seq,
      event_id: event.event_id,
      job_id: event.job_id,
      type: event.type,
      actor_id: event.actor_id,
      actor_role: event.actor_role,
      at: event.at,
      revision: event.revision,
      payload: event.payload,
      public: event.public,
      prev_hash: event.prev_hash,
    });
  }

  append(input: AppendEventInput): OrderEvent {
    const prev = this.events.length > 0 ? this.events[this.events.length - 1].hash : GENESIS_HASH;
    const body: Omit<OrderEvent, 'hash'> = {
      seq: this.events.length + 1,
      event_id: input.event_id ?? this.idGenerator(),
      job_id: input.job_id,
      type: input.type,
      actor_id: input.actor_id,
      actor_role: input.actor_role,
      at: input.at ?? this.clock().toISOString(),
      revision: input.revision,
      payload: clone(input.payload),
      public: input.public ?? false,
      prev_hash: prev,
    };
    const event: OrderEvent = { ...body, hash: this.computeHash(body) };
    this.applyEvent(event);
    this.events.push(event);
    this.log?.append(event);
    for (const listener of this.listeners) {
      try {
        listener(clone(event));
      } catch {
        // A subscriber failure must not roll back an appended event.
      }
    }
    return clone(event);
  }

  private applyEvent(event: OrderEvent): void {
    const payload = event.payload as Record<string, unknown>;
    switch (event.type) {
      case 'principal.registered': {
        const principal = payload.principal as Principal | undefined;
        if (principal) this.principals.set(principal.principal_id, clone(principal));
        break;
      }
      case 'job.created':
      case 'job.updated': {
        const order = payload.order as JobOrder | undefined;
        if (order) this.orders.set(order.job_id, clone(order));
        break;
      }
      case 'bid.submitted':
      case 'bid.status-changed': {
        const bid = payload.bid as Bid | undefined;
        if (bid) this.bids.set(bid.bid_id, clone(bid));
        break;
      }
      case 'approval.recorded':
      case 'approval.consumed': {
        const approval = payload.approval as ApprovalDecision | undefined;
        if (approval) this.approvals.set(approval.approval_id, clone(approval));
        break;
      }
      case 'delivery.submitted': {
        const delivery = payload.delivery as DeliveryRecord | undefined;
        if (delivery) this.deliveries.set(delivery.delivery_id, clone(delivery));
        break;
      }
      case 'operation.created':
      case 'operation.updated': {
        const operation = payload.operation as OperationRecord | undefined;
        if (operation) this.operations.set(operation.operation_id, clone(operation));
        break;
      }
      case 'obligation.updated': {
        const obligation = payload.obligation as FundingObligation | undefined;
        if (obligation) this.obligations.set(obligation.obligation_id, clone(obligation));
        break;
      }
      case 'dispute.opened':
      case 'dispute.updated': {
        const dispute = payload.dispute as DisputeRecord | undefined;
        if (dispute) this.disputes.set(dispute.dispute_id, clone(dispute));
        break;
      }
      case 'idempotency.recorded': {
        const record = payload.record as IdempotencyRecord | undefined;
        if (record) this.idempotency.set(`${record.scope}\u0000${record.key}`, clone(record));
        break;
      }
      case 'public.job-published':
      case 'public.job-updated':
        break;
      default:
        break;
    }
  }

  getOrder(jobId: string): JobOrder | undefined {
    const order = this.orders.get(jobId);
    return order ? clone(order) : undefined;
  }

  allOrders(): JobOrder[] {
    return [...this.orders.values()].map(clone);
  }

  getBid(bidId: string): Bid | undefined {
    const bid = this.bids.get(bidId);
    return bid ? clone(bid) : undefined;
  }

  listBids(jobId: string): Bid[] {
    return [...this.bids.values()].filter((b) => b.job_id === jobId).map(clone);
  }

  getApproval(approvalId: string): ApprovalDecision | undefined {
    const approval = this.approvals.get(approvalId);
    return approval ? clone(approval) : undefined;
  }

  listApprovals(jobId: string): ApprovalDecision[] {
    return [...this.approvals.values()].filter((a) => a.binding.job_id === jobId).map(clone);
  }

  findApprovalByNonce(approverId: string, nonce: string): ApprovalDecision | undefined {
    for (const approval of this.approvals.values()) {
      if (approval.approver_id === approverId && approval.nonce === nonce) return clone(approval);
    }
    return undefined;
  }

  getDelivery(deliveryId: string): DeliveryRecord | undefined {
    const delivery = this.deliveries.get(deliveryId);
    return delivery ? clone(delivery) : undefined;
  }

  listDeliveries(jobId: string): DeliveryRecord[] {
    return [...this.deliveries.values()].filter((d) => d.job_id === jobId).map(clone);
  }

  getOperation(operationId: string): OperationRecord | undefined {
    const operation = this.operations.get(operationId);
    return operation ? clone(operation) : undefined;
  }

  listOperations(jobId: string): OperationRecord[] {
    return [...this.operations.values()].filter((o) => o.job_id === jobId).map(clone);
  }

  findPendingOperation(
    jobId: string,
    kind: OperationRecord['kind'],
    milestoneId: string | null
  ): OperationRecord | undefined {
    for (const op of this.operations.values()) {
      if (
        op.job_id === jobId &&
        op.kind === kind &&
        op.milestone_id === milestoneId &&
        (op.status === 'pending' || op.status === 'unknown')
      ) {
        return clone(op);
      }
    }
    return undefined;
  }

  getObligation(obligationId: string): FundingObligation | undefined {
    const obligation = this.obligations.get(obligationId);
    return obligation ? clone(obligation) : undefined;
  }

  listObligations(jobId: string): FundingObligation[] {
    return [...this.obligations.values()].filter((o) => o.job_id === jobId).map(clone);
  }

  getDispute(disputeId: string): DisputeRecord | undefined {
    const dispute = this.disputes.get(disputeId);
    return dispute ? clone(dispute) : undefined;
  }

  listDisputes(jobId: string): DisputeRecord[] {
    return [...this.disputes.values()].filter((d) => d.job_id === jobId).map(clone);
  }

  getIdempotency(scope: string, key: string): IdempotencyRecord | undefined {
    const record = this.idempotency.get(`${scope}\u0000${key}`);
    return record ? clone(record) : undefined;
  }

  getPrincipal(principalId: string): Principal | undefined {
    const principal = this.principals.get(principalId);
    return principal ? clone(principal) : undefined;
  }

  listPrincipals(): Principal[] {
    return [...this.principals.values()].map(clone);
  }

  getEvents(jobId?: string): OrderEvent[] {
    return this.events.filter((e) => jobId === undefined || e.job_id === jobId).map(clone);
  }

  getPublicEvents(afterSeq = 0): PublicOrderEvent[] {
    return this.events
      .filter((e) => e.public && e.seq > afterSeq)
      .map((e) => ({
        seq: e.seq,
        event_id: e.event_id,
        type: e.type,
        at: e.at,
        payload: clone(e.payload),
        prev_hash: e.prev_hash,
        hash: e.hash,
      }));
  }

  subscribe(listener: (event: OrderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshotEvents(): OrderEvent[] {
    return this.events.map(clone);
  }

  eventCount(): number {
    return this.events.length;
  }

  lastSeq(): number {
    return this.events.length;
  }

  chainHead(): string {
    return this.events.length > 0 ? this.events[this.events.length - 1].hash : GENESIS_HASH;
  }

  verifyEventChain(): EventChainVerification {
    let prev = GENESIS_HASH;
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[i];
      if (event.seq !== i + 1 || event.prev_hash !== prev || event.hash !== this.computeHash(event)) {
        return { valid: false, brokenAtSeq: event.seq, eventCount: this.events.length, head: this.chainHead() };
      }
      prev = event.hash;
    }
    return { valid: true, brokenAtSeq: null, eventCount: this.events.length, head: this.chainHead() };
  }
}
