/**
 * Order lifecycle state machine (ARCHITECTURE.md §1.3).
 *
 * Three independent views are tracked on every order:
 *   - job_state        job progress
 *   - funds_state      reservation / release / refund state
 *   - execution_state  delivery / verification state
 *
 * The lifecycle is:
 *
 *   draft -> published -> accepted -> funding-pending -> funded -> active
 *                          |              |-> funding-failed -> retry or cancel
 *                          |-> cancelled (no successful reservation)
 *   active -> milestone-submitted -> review -> release-pending -> completed
 *                          |            |-> changes-requested (new delivery, same terms)
 *                          |            |-> review-overdue (reservation preserved)
 *                          |            |-> disputed -> resolution-pending -> closed
 *   any pending operation -> unknown -> reconcile; never blindly repeat a money movement.
 *
 * Every transition is explicit; an illegal transition throws TransitionError
 * with code ILLEGAL_TRANSITION (mapped to HTTP 409 by the route layer).
 */

import { canonicalDigest } from './canonical.js';
import {
  assertZeroRake,
  computeAcceptedTermsDigest,
  parseAmountMinor,
  sumAmounts,
  type JobOrder,
  type MilestoneRecord,
} from './schema.js';

export type JobState =
  | 'draft'
  | 'published'
  | 'accepted'
  | 'funding-pending'
  | 'funded'
  | 'active'
  | 'milestone-submitted'
  | 'review'
  | 'release-pending'
  | 'completed'
  | 'changes-requested'
  | 'disputed'
  | 'resolution-pending'
  | 'closed'
  | 'funding-failed'
  | 'cancelled'
  | 'review-overdue'
  | 'unknown';

export type FundsState =
  | 'unfunded'
  | 'reserving'
  | 'reserved'
  | 'partially-released'
  | 'release-pending'
  | 'released'
  | 'refund-pending'
  | 'partially-refunded'
  | 'refunded'
  | 'funding-failed'
  | 'unknown';

export type ExecutionState =
  | 'not-started'
  | 'in-progress'
  | 'delivered'
  | 'verified'
  | 'changes-requested'
  | 'disputed'
  | 'completed'
  | 'cancelled';

export type MilestoneState =
  | 'pending'
  | 'submitted'
  | 'in-review'
  | 'changes-requested'
  | 'verified'
  | 'release-pending'
  | 'released'
  | 'partially-released'
  | 'disputed'
  | 'resolution-pending'
  | 'refunded'
  | 'partially-refunded'
  | 'review-overdue'
  | 'closed'
  | 'cancelled'
  | 'unknown';

export type BidStatus = 'submitted' | 'accepted' | 'rejected' | 'expired' | 'withdrawn' | 'superseded';

export type ObligationStatus =
  | 'pending'
  | 'reserved'
  | 'release-pending'
  | 'partially-released'
  | 'released'
  | 'refund-pending'
  | 'partially-refunded'
  | 'refunded'
  | 'failed'
  | 'cancelled'
  | 'unknown';

export type OperationStatus = 'none' | 'pending' | 'succeeded' | 'failed' | 'unknown';

export type ExternalState = 'not-applicable' | 'pending' | 'confirmed' | 'failed' | 'unknown';

export type ActorRole = 'requester' | 'worker' | 'verifier' | 'resolver' | 'system';

export type JobAction =
  | 'publish'
  | 'revise'
  | 'cancel'
  | 'accept-bid'
  | 'fund'
  | 'reservation-succeeded'
  | 'reservation-failed'
  | 'start-work'
  | 'submit-delivery'
  | 'begin-review'
  | 'verify-accept'
  | 'verify-reject'
  | 'review-expire'
  | 'dispute'
  | 'resolve-dispute'
  | 'close-dispute'
  | 'withdraw-dispute'
  | 'release-settled'
  | 'refund-settled'
  | 'mark-unknown'
  | 'reconcile';

export class TransitionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly from?: string,
    public readonly to?: string,
    public readonly action?: string
  ) {
    super(message);
    this.name = 'TransitionError';
  }
}

export interface JobTransitionRule {
  action: JobAction;
  from: JobState;
  to: JobState;
  actors: ActorRole[];
}

const ALL_PARTIES: ActorRole[] = ['requester', 'worker', 'system'];

export const JOB_TRANSITIONS: readonly JobTransitionRule[] = [
  { action: 'publish', from: 'draft', to: 'published', actors: ['requester'] },
  { action: 'revise', from: 'draft', to: 'draft', actors: ['requester'] },
  { action: 'revise', from: 'published', to: 'published', actors: ['requester'] },
  { action: 'cancel', from: 'draft', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'published', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'accepted', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'funding-pending', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'funding-failed', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'funded', to: 'cancelled', actors: ['requester'] },
  { action: 'cancel', from: 'active', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'cancel', from: 'milestone-submitted', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'cancel', from: 'review', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'cancel', from: 'changes-requested', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'cancel', from: 'review-overdue', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'cancel', from: 'release-pending', to: 'cancelled', actors: ['requester', 'worker'] },
  { action: 'accept-bid', from: 'published', to: 'accepted', actors: ['requester'] },
  { action: 'fund', from: 'accepted', to: 'funding-pending', actors: ['requester'] },
  { action: 'fund', from: 'funding-failed', to: 'funding-pending', actors: ['requester'] },
  { action: 'reservation-succeeded', from: 'funding-pending', to: 'funded', actors: ['system'] },
  { action: 'reservation-failed', from: 'funding-pending', to: 'funding-failed', actors: ['system'] },
  { action: 'start-work', from: 'funded', to: 'active', actors: ['system', 'worker'] },
  { action: 'submit-delivery', from: 'active', to: 'milestone-submitted', actors: ['worker'] },
  { action: 'submit-delivery', from: 'changes-requested', to: 'milestone-submitted', actors: ['worker'] },
  { action: 'begin-review', from: 'milestone-submitted', to: 'review', actors: ['requester', 'verifier', 'system'] },
  { action: 'verify-accept', from: 'review', to: 'release-pending', actors: ['requester', 'verifier'] },
  { action: 'verify-reject', from: 'review', to: 'changes-requested', actors: ['requester', 'verifier'] },
  { action: 'review-expire', from: 'review', to: 'review-overdue', actors: ['system'] },
  { action: 'review-expire', from: 'review', to: 'release-pending', actors: ['system'] },
  { action: 'dispute', from: 'active', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'dispute', from: 'milestone-submitted', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'dispute', from: 'review', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'dispute', from: 'changes-requested', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'dispute', from: 'review-overdue', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'dispute', from: 'release-pending', to: 'disputed', actors: ['requester', 'worker'] },
  { action: 'resolve-dispute', from: 'disputed', to: 'resolution-pending', actors: ['resolver'] },
  { action: 'close-dispute', from: 'resolution-pending', to: 'closed', actors: ['resolver', 'system'] },
  { action: 'withdraw-dispute', from: 'disputed', to: 'active', actors: ['requester', 'worker'] },
  { action: 'withdraw-dispute', from: 'disputed', to: 'review', actors: ['requester', 'worker'] },
  { action: 'withdraw-dispute', from: 'disputed', to: 'release-pending', actors: ['requester', 'worker'] },
  { action: 'release-settled', from: 'release-pending', to: 'completed', actors: ['system'] },
  { action: 'release-settled', from: 'release-pending', to: 'active', actors: ['system'] },
  { action: 'release-settled', from: 'release-pending', to: 'release-pending', actors: ['system'] },
  { action: 'refund-settled', from: 'release-pending', to: 'cancelled', actors: ['system'] },
  { action: 'refund-settled', from: 'release-pending', to: 'closed', actors: ['system'] },
  { action: 'refund-settled', from: 'release-pending', to: 'active', actors: ['system'] },
  { action: 'refund-settled', from: 'release-pending', to: 'completed', actors: ['system'] },
  { action: 'refund-settled', from: 'release-pending', to: 'release-pending', actors: ['system'] },
  { action: 'refund-settled', from: 'disputed', to: 'closed', actors: ['system', 'resolver'] },
  { action: 'refund-settled', from: 'disputed', to: 'active', actors: ['system', 'resolver'] },
  { action: 'refund-settled', from: 'resolution-pending', to: 'closed', actors: ['system', 'resolver'] },
  { action: 'refund-settled', from: 'resolution-pending', to: 'active', actors: ['system', 'resolver'] },
  { action: 'refund-settled', from: 'active', to: 'cancelled', actors: ['system'] },
  { action: 'refund-settled', from: 'active', to: 'closed', actors: ['system'] },
  { action: 'refund-settled', from: 'active', to: 'active', actors: ['system'] },
  { action: 'refund-settled', from: 'funded', to: 'cancelled', actors: ['system'] },
  { action: 'mark-unknown', from: 'funding-pending', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'funded', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'active', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'milestone-submitted', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'review', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'changes-requested', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'review-overdue', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'release-pending', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'disputed', to: 'unknown', actors: ['system'] },
  { action: 'mark-unknown', from: 'resolution-pending', to: 'unknown', actors: ['system'] },
  { action: 'reconcile', from: 'unknown', to: 'funding-pending', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'funded', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'funding-failed', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'active', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'milestone-submitted', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'review', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'changes-requested', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'review-overdue', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'release-pending', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'completed', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'cancelled', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'disputed', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'resolution-pending', actors: ['requester', 'worker', 'system'] },
  { action: 'reconcile', from: 'unknown', to: 'closed', actors: ['requester', 'worker', 'system'] },
];

export const TERMINAL_JOB_STATES: readonly JobState[] = ['completed', 'closed', 'cancelled'];

export function isTerminalJobState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}

export function canTransitionJob(from: JobState, to: JobState, action?: JobAction): boolean {
  return JOB_TRANSITIONS.some(
    (rule) => rule.from === from && rule.to === to && (action === undefined || rule.action === action)
  );
}

export function assertJobTransition(from: JobState, to: JobState, action?: JobAction): void {
  if (!canTransitionJob(from, to, action)) {
    throw new TransitionError(
      'ILLEGAL_TRANSITION',
      `Illegal job transition ${from} -> ${to}${action ? ` (${action})` : ''}`,
      from,
      to,
      action
    );
  }
}

export function assertJobAction(from: JobState, action: JobAction, actorRole: ActorRole): void {
  const rule = JOB_TRANSITIONS.find(
    (r) => r.from === from && r.action === action && r.actors.includes(actorRole)
  );
  if (!rule) {
    throw new TransitionError(
      'ACTION_NOT_ALLOWED',
      `Action ${action} is not allowed from ${from} for ${actorRole}`,
      from,
      undefined,
      action
    );
  }
}

export function allowedJobActions(state: JobState, actorRole: ActorRole): JobAction[] {
  const actions = new Set<JobAction>();
  for (const rule of JOB_TRANSITIONS) {
    if (rule.from === state && rule.actors.includes(actorRole)) actions.add(rule.action);
  }
  return [...actions];
}

export interface MilestoneTransitionRule {
  action: string;
  from: MilestoneState;
  to: MilestoneState;
}

export const MILESTONE_TRANSITIONS: readonly MilestoneTransitionRule[] = [
  { action: 'submit-delivery', from: 'pending', to: 'submitted' },
  { action: 'submit-delivery', from: 'changes-requested', to: 'submitted' },
  { action: 'begin-review', from: 'submitted', to: 'in-review' },
  { action: 'verify-reject', from: 'in-review', to: 'changes-requested' },
  { action: 'verify-accept', from: 'in-review', to: 'verified' },
  { action: 'review-expire', from: 'in-review', to: 'review-overdue' },
  { action: 'review-expire', from: 'in-review', to: 'verified' },
  { action: 'reopen-review', from: 'review-overdue', to: 'in-review' },
  { action: 'dispute', from: 'pending', to: 'disputed' },
  { action: 'dispute', from: 'submitted', to: 'disputed' },
  { action: 'dispute', from: 'in-review', to: 'disputed' },
  { action: 'dispute', from: 'changes-requested', to: 'disputed' },
  { action: 'dispute', from: 'review-overdue', to: 'disputed' },
  { action: 'dispute', from: 'verified', to: 'disputed' },
  { action: 'dispute', from: 'release-pending', to: 'disputed' },
  { action: 'dispute', from: 'partially-released', to: 'disputed' },
  { action: 'release-start', from: 'verified', to: 'release-pending' },
  { action: 'release-start', from: 'partially-released', to: 'release-pending' },
  { action: 'release-settled', from: 'release-pending', to: 'released' },
  { action: 'release-partial', from: 'release-pending', to: 'partially-released' },
  { action: 'release-failed', from: 'release-pending', to: 'verified' },
  { action: 'release-failed', from: 'release-pending', to: 'partially-released' },
  { action: 'refund-partial', from: 'release-pending', to: 'partially-refunded' },
  { action: 'refund-partial', from: 'partially-released', to: 'partially-refunded' },
  { action: 'refund-partial', from: 'verified', to: 'partially-refunded' },
  { action: 'refund-settled', from: 'verified', to: 'refunded' },
  { action: 'refund-settled', from: 'release-pending', to: 'refunded' },
  { action: 'refund-settled', from: 'partially-released', to: 'refunded' },
  { action: 'refund-settled', from: 'partially-refunded', to: 'refunded' },
  { action: 'refund-settled', from: 'disputed', to: 'refunded' },
  { action: 'refund-settled', from: 'resolution-pending', to: 'refunded' },
  { action: 'resolve-dispute', from: 'disputed', to: 'resolution-pending' },
  { action: 'resolve-settled', from: 'resolution-pending', to: 'released' },
  { action: 'resolve-settled', from: 'resolution-pending', to: 'refunded' },
  { action: 'resolve-settled', from: 'resolution-pending', to: 'closed' },
  { action: 'withdraw-dispute', from: 'disputed', to: 'in-review' },
  { action: 'withdraw-dispute', from: 'disputed', to: 'verified' },
  { action: 'withdraw-dispute', from: 'disputed', to: 'submitted' },
  { action: 'mark-unknown', from: 'release-pending', to: 'unknown' },
  { action: 'mark-unknown', from: 'partially-released', to: 'unknown' },
  { action: 'mark-unknown', from: 'partially-refunded', to: 'unknown' },
  { action: 'reconcile', from: 'unknown', to: 'release-pending' },
  { action: 'reconcile', from: 'unknown', to: 'released' },
  { action: 'reconcile', from: 'unknown', to: 'partially-released' },
  { action: 'reconcile', from: 'unknown', to: 'verified' },
  { action: 'reconcile', from: 'unknown', to: 'disputed' },
  { action: 'reconcile', from: 'unknown', to: 'partially-refunded' },
  { action: 'reconcile', from: 'unknown', to: 'refunded' },
  { action: 'cancel', from: 'pending', to: 'cancelled' },
  { action: 'cancel', from: 'submitted', to: 'cancelled' },
  { action: 'cancel', from: 'in-review', to: 'cancelled' },
  { action: 'cancel', from: 'changes-requested', to: 'cancelled' },
  { action: 'cancel', from: 'review-overdue', to: 'cancelled' },
  { action: 'cancel', from: 'verified', to: 'cancelled' },
  { action: 'cancel', from: 'release-pending', to: 'cancelled' },
  { action: 'cancel', from: 'partially-released', to: 'cancelled' },
  { action: 'cancel', from: 'partially-refunded', to: 'cancelled' },
];

export function canTransitionMilestone(
  from: MilestoneState,
  to: MilestoneState,
  action?: string
): boolean {
  return MILESTONE_TRANSITIONS.some(
    (rule) => rule.from === from && rule.to === to && (action === undefined || rule.action === action)
  );
}

export function assertMilestoneTransition(
  from: MilestoneState,
  to: MilestoneState,
  action?: string
): void {
  if (!canTransitionMilestone(from, to, action)) {
    throw new TransitionError(
      'ILLEGAL_TRANSITION',
      `Illegal milestone transition ${from} -> ${to}${action ? ` (${action})` : ''}`,
      from,
      to,
      action
    );
  }
}

export const FUNDS_TRANSITIONS: Readonly<Record<FundsState, readonly FundsState[]>> = {
  unfunded: ['reserving', 'funding-failed', 'unknown'],
  reserving: ['reserved', 'funding-failed', 'unknown', 'unfunded'],
  reserved: ['release-pending', 'partially-released', 'refund-pending', 'partially-refunded', 'released', 'refunded', 'unknown'],
  'release-pending': ['released', 'partially-released', 'reserved', 'unknown'],
  'partially-released': ['release-pending', 'released', 'refund-pending', 'partially-refunded', 'refunded', 'unknown'],
  released: [],
  'refund-pending': ['refunded', 'partially-refunded', 'reserved', 'partially-released', 'unknown'],
  'partially-refunded': ['refund-pending', 'refunded', 'partially-released', 'released', 'unknown'],
  refunded: [],
  'funding-failed': ['reserving', 'unfunded', 'unknown'],
  unknown: [
    'unfunded',
    'reserving',
    'reserved',
    'release-pending',
    'partially-released',
    'released',
    'refund-pending',
    'partially-refunded',
    'refunded',
    'funding-failed',
  ],
};

export function canTransitionFunds(from: FundsState, to: FundsState): boolean {
  return FUNDS_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertFundsTransition(from: FundsState, to: FundsState): void {
  if (from !== to && !canTransitionFunds(from, to)) {
    throw new TransitionError('ILLEGAL_TRANSITION', `Illegal funds transition ${from} -> ${to}`, from, to);
  }
}

export const OBLIGATION_TRANSITIONS: Readonly<Record<ObligationStatus, readonly ObligationStatus[]>> = {
  pending: ['reserved', 'failed', 'unknown', 'cancelled'],
  reserved: ['release-pending', 'partially-released', 'refund-pending', 'partially-refunded', 'released', 'refunded', 'unknown'],
  'release-pending': ['released', 'partially-released', 'reserved', 'unknown'],
  'partially-released': ['release-pending', 'released', 'refund-pending', 'partially-refunded', 'refunded', 'unknown'],
  released: [],
  'refund-pending': ['refunded', 'partially-refunded', 'reserved', 'partially-released', 'unknown'],
  'partially-refunded': ['refund-pending', 'refunded', 'partially-released', 'released', 'unknown'],
  refunded: [],
  failed: ['pending', 'cancelled'],
  cancelled: [],
  unknown: [
    'pending',
    'reserved',
    'release-pending',
    'partially-released',
    'released',
    'refund-pending',
    'partially-refunded',
    'refunded',
    'failed',
    'cancelled',
  ],
};

export function assertObligationTransition(from: ObligationStatus, to: ObligationStatus): void {
  if (from !== to && !(OBLIGATION_TRANSITIONS[from]?.includes(to) ?? false)) {
    throw new TransitionError('ILLEGAL_TRANSITION', `Illegal obligation transition ${from} -> ${to}`, from, to);
  }
}

export const BID_TRANSITIONS: Readonly<Record<BidStatus, readonly BidStatus[]>> = {
  submitted: ['accepted', 'rejected', 'expired', 'withdrawn', 'superseded'],
  accepted: [],
  rejected: [],
  expired: [],
  withdrawn: [],
  superseded: [],
};

export function assertBidTransition(from: BidStatus, to: BidStatus): void {
  if (from !== to && !(BID_TRANSITIONS[from]?.includes(to) ?? false)) {
    throw new TransitionError('ILLEGAL_TRANSITION', `Illegal bid transition ${from} -> ${to}`, from, to);
  }
}

export interface FundsStateInput {
  hasReservation: boolean;
  reservation?: {
    amount_minor: string;
    released_minor: string;
    refunded_minor: string;
    pending_minor: string;
    remaining_minor: string;
  } | null;
  pendingOperation?: { kind: 'fund' | 'release' | 'refund'; status: OperationStatus } | null;
  fundingFailed?: boolean;
}

/** Derive the funds view from the reservation and the latest money operation. */
export function computeFundsState(input: FundsStateInput): FundsState {
  const op = input.pendingOperation;
  if (!input.hasReservation || !input.reservation) {
    if (op?.kind === 'fund') {
      if (op.status === 'pending') return 'reserving';
      if (op.status === 'unknown') return 'unknown';
    }
    if (input.fundingFailed) return 'funding-failed';
    if (op?.status === 'unknown') return 'unknown';
    return 'unfunded';
  }
  const released = parseAmountMinor(input.reservation.released_minor);
  const refunded = parseAmountMinor(input.reservation.refunded_minor);
  const pending = parseAmountMinor(input.reservation.pending_minor);
  const remaining = parseAmountMinor(input.reservation.remaining_minor);
  if (op?.status === 'unknown') return 'unknown';
  if (op?.kind === 'release' && op.status === 'pending') return 'release-pending';
  if (op?.kind === 'refund' && op.status === 'pending') return 'refund-pending';
  if (remaining > 0n) {
    if (released > 0n) return 'partially-released';
    if (refunded > 0n) return 'partially-refunded';
    if (pending > 0n) return 'release-pending';
    return 'reserved';
  }
  if (released > 0n && refunded > 0n) return 'partially-refunded';
  if (released > 0n) return 'released';
  return 'refunded';
}

/** Job state after a milestone release settles. */
export function nextJobStateAfterRelease(milestones: MilestoneRecord[]): JobState {
  if (
    milestones.length > 0 &&
    milestones.every((m) => m.state === 'released' || m.state === 'closed')
  ) {
    return 'completed';
  }
  return 'active';
}

/** Job state after a refund settles. */
export function nextJobStateAfterRefund(
  milestones: MilestoneRecord[],
  reason: 'mutual' | 'cancellation' | 'dispute-resolution'
): JobState {
  const allResolved = milestones.every(
    (m) => m.state === 'released' || m.state === 'refunded' || m.state === 'closed'
  );
  if (!allResolved) {
    const anyOpen = milestones.some(
      (m) => m.state === 'partially-released' || m.state === 'partially-refunded'
    );
    return anyOpen ? 'release-pending' : 'active';
  }
  if (reason === 'cancellation') {
    const anyReleased = milestones.some((m) => m.state === 'released' || m.state === 'closed');
    return anyReleased ? 'closed' : 'cancelled';
  }
  if (reason === 'dispute-resolution') return 'closed';
  const anyReleased = milestones.some((m) => m.state === 'released' || m.state === 'closed');
  const anyRefunded = milestones.some((m) => m.state === 'refunded');
  if (anyReleased && anyRefunded) return 'closed';
  if (anyReleased) return 'completed';
  return 'cancelled';
}

/**
 * Verify the structural invariants of an order projection. Throws
 * TransitionError('INVARIANT_VIOLATION', ...) when any is broken.
 */
export function assertOrderInvariants(order: JobOrder): void {
  const fail = (message: string): never => {
    throw new TransitionError('INVARIANT_VIOLATION', `Order ${order.job_id}: ${message}`);
  };
  if (!Number.isSafeInteger(order.revision) || order.revision < 1) fail('revision must be a positive integer');
  if (!Number.isSafeInteger(order.terms_revision) || order.terms_revision < 1) {
    fail('terms_revision must be a positive integer');
  }
  if (order.terms_digest !== canonicalDigest(order.terms)) fail('terms_digest does not match terms');
  if (order.terms.payment.zero_rake !== true) fail('zero_rake must be true');
  if (order.terms.payment.platform_fee_minor !== '0') fail('platform_fee_minor must be 0');
  if (order.terms.payment.escrow_policy !== 'full-reservation-before-start') {
    fail('escrow_policy must be full-reservation-before-start');
  }
  if (order.terms.job_id !== order.job_id) fail('terms.job_id does not match order');
  if (order.terms.revision !== order.terms_revision) fail('terms.revision does not match terms_revision');

  if (order.accepted_terms) {
    const accepted = order.accepted_terms;
    if (order.accepted_terms_digest !== accepted.accepted_terms_digest) {
      fail('accepted_terms_digest does not match accepted terms');
    }
    if (accepted.accepted_terms_digest !== computeAcceptedTermsDigest(accepted)) {
      fail('accepted_terms_digest does not match canonical accepted terms');
    }
    if (accepted.terms_digest !== order.terms_digest) fail('accepted terms bind a different terms digest');
    if (accepted.job_revision !== order.terms_revision) fail('accepted terms bind a different job revision');
    if (accepted.job_id !== order.job_id) fail('accepted terms bind a different job');
    assertZeroRake(accepted);

    if (order.milestones.length !== accepted.milestones.length) {
      fail('milestone records do not match accepted milestones');
    }
    const acceptedIds = accepted.milestones.map((m) => m.milestone_id);
    const recordIds = order.milestones.map((m) => m.milestone_id);
    if (acceptedIds.join(',') !== recordIds.join(',')) fail('milestone IDs do not match accepted terms');
    const milestoneSum = sumAmounts(order.milestones.map((m) => m.amount.amount_minor));
    if (milestoneSum !== parseAmountMinor(accepted.amount.amount_minor)) {
      fail('milestone amounts do not sum to the accepted amount');
    }
    let releasedTotal = 0n;
    let refundedTotal = 0n;
    for (const m of order.milestones) {
      const amount = parseAmountMinor(m.amount.amount_minor);
      const released = parseAmountMinor(m.released_amount_minor);
      const refunded = parseAmountMinor(m.refunded_amount_minor);
      if (released + refunded > amount) fail(`milestone ${m.milestone_id} over-allocated`);
      releasedTotal += released;
      refundedTotal += refunded;
    }
    if (releasedTotal + refundedTotal > parseAmountMinor(accepted.amount.amount_minor)) {
      fail('released + refunded exceeds accepted amount');
    }
  } else if (order.milestones.length > 0) {
    fail('milestones exist before acceptance');
  }

  if (order.reservation) {
    const r = order.reservation;
    const amount = parseAmountMinor(r.amount_minor);
    const released = parseAmountMinor(r.released_minor);
    const refunded = parseAmountMinor(r.refunded_minor);
    const pending = parseAmountMinor(r.pending_minor);
    const remaining = parseAmountMinor(r.remaining_minor);
    if (released + refunded + pending + remaining !== amount) {
      fail('reservation accounting does not conserve the reserved amount');
    }
    if (order.accepted_terms && amount !== parseAmountMinor(order.accepted_terms.amount.amount_minor)) {
      fail('reservation amount does not match accepted amount');
    }
    if (order.escrow_ref !== r.reservation_ref) fail('escrow_ref does not match reservation');
  } else if (order.escrow_ref !== null) {
    fail('escrow_ref set without a reservation');
  }
}
