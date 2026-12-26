/**
 * Lifecycle state machine: allowed and illegal transitions, role checks,
 * funds-state derivation, post-settlement job states and order invariants.
 */

import { describe, it, expect } from 'vitest';
import {
  TransitionError,
  allowedJobActions,
  assertBidTransition,
  assertFundsTransition,
  assertJobAction,
  assertJobTransition,
  assertMilestoneTransition,
  assertObligationTransition,
  assertOrderInvariants,
  canTransitionJob,
  computeFundsState,
  isTerminalJobState,
  nextJobStateAfterRefund,
  nextJobStateAfterRelease,
  type JobState,
  type MilestoneRecord,
} from '../../src/orders/transitions.js';
import type { JobOrder } from '../../src/orders/schema.js';
import {
  createFixture,
  fundAcceptedJob,
  setupAcceptedJob,
} from './helpers.js';

function expectTransitionError(fn: () => unknown, code = 'ILLEGAL_TRANSITION'): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(TransitionError);
    expect((err as TransitionError).code).toBe(code);
    return;
  }
  throw new Error(`expected TransitionError ${code}`);
}

function milestone(overrides: Partial<MilestoneRecord> = {}): MilestoneRecord {
  return {
    milestone_id: 'ms-1',
    title: 'Milestone 1',
    amount: { amount_minor: '100', currency: 'usd_cents' },
    verification: { method: 'requester', verifier_id: null },
    deadline: null,
    review_deadline: null,
    required_evidence_schema: null,
    state: 'pending',
    delivery_id: null,
    delivery_digest: null,
    verification_result: null,
    released_amount_minor: '0',
    refunded_amount_minor: '0',
    dispute_id: null,
    release_operation_id: null,
    refund_operation_id: null,
    updated_at: '2026-12-26T10:00:00.000Z',
    ...overrides,
  };
}

describe('job state machine', () => {
  it('allows the happy path from draft to completed', () => {
    const path: Array<[JobState, JobState, Parameters<typeof assertJobTransition>[2]]> = [
      ['draft', 'published', 'publish'],
      ['published', 'accepted', 'accept-bid'],
      ['accepted', 'funding-pending', 'fund'],
      ['funding-pending', 'funded', 'reservation-succeeded'],
      ['funded', 'active', 'start-work'],
      ['active', 'milestone-submitted', 'submit-delivery'],
      ['milestone-submitted', 'review', 'begin-review'],
      ['review', 'release-pending', 'verify-accept'],
      ['release-pending', 'completed', 'release-settled'],
    ];
    for (const [from, to, action] of path) {
      expect(canTransitionJob(from, to, action)).toBe(true);
      expect(() => assertJobTransition(from, to, action)).not.toThrow();
    }
  });

  it('allows the changes-requested, dispute, review-overdue, funding-failed and unknown paths', () => {
    expect(canTransitionJob('review', 'changes-requested', 'verify-reject')).toBe(true);
    expect(canTransitionJob('changes-requested', 'milestone-submitted', 'submit-delivery')).toBe(true);
    expect(canTransitionJob('review', 'review-overdue', 'review-expire')).toBe(true);
    expect(canTransitionJob('review', 'release-pending', 'review-expire')).toBe(true);
    expect(canTransitionJob('review-overdue', 'disputed', 'dispute')).toBe(true);
    expect(canTransitionJob('active', 'disputed', 'dispute')).toBe(true);
    expect(canTransitionJob('disputed', 'resolution-pending', 'resolve-dispute')).toBe(true);
    expect(canTransitionJob('resolution-pending', 'closed', 'close-dispute')).toBe(true);
    expect(canTransitionJob('funding-pending', 'funding-failed', 'reservation-failed')).toBe(true);
    expect(canTransitionJob('funding-failed', 'funding-pending', 'fund')).toBe(true);
    expect(canTransitionJob('funding-failed', 'cancelled', 'cancel')).toBe(true);
    expect(canTransitionJob('release-pending', 'unknown', 'mark-unknown')).toBe(true);
    expect(canTransitionJob('unknown', 'completed', 'reconcile')).toBe(true);
    expect(canTransitionJob('unknown', 'release-pending', 'reconcile')).toBe(true);
  });

  it('refuses illegal transitions with ILLEGAL_TRANSITION', () => {
    expectTransitionError(() => assertJobTransition('draft', 'accepted', 'accept-bid'));
    expectTransitionError(() => assertJobTransition('published', 'funded', 'reservation-succeeded'));
    expectTransitionError(() => assertJobTransition('completed', 'active', 'start-work'));
    expectTransitionError(() => assertJobTransition('cancelled', 'published', 'publish'));
    expectTransitionError(() => assertJobTransition('closed', 'active', 'reconcile'));
    expectTransitionError(() => assertJobTransition('review', 'completed', 'release-settled'));
    expectTransitionError(() => assertJobTransition('accepted', 'active', 'start-work'));
    expectTransitionError(() => assertJobTransition('active', 'release-pending', 'verify-accept'));
    expectTransitionError(() => assertJobTransition('disputed', 'completed', 'release-settled'));
  });

  it('enforces actor roles on actions', () => {
    expect(() => assertJobAction('draft', 'publish', 'requester')).not.toThrow();
    expectTransitionError(() => assertJobAction('draft', 'publish', 'worker'), 'ACTION_NOT_ALLOWED');
    expectTransitionError(() => assertJobAction('active', 'submit-delivery', 'requester'), 'ACTION_NOT_ALLOWED');
    expect(() => assertJobAction('active', 'submit-delivery', 'worker')).not.toThrow();
    expect(() => assertJobAction('disputed', 'resolve-dispute', 'resolver')).not.toThrow();
    expectTransitionError(() => assertJobAction('disputed', 'resolve-dispute', 'requester'), 'ACTION_NOT_ALLOWED');
    expect(allowedJobActions('draft', 'requester')).toEqual(expect.arrayContaining(['publish', 'revise', 'cancel']));
    expect(allowedJobActions('draft', 'worker')).toEqual([]);
    expect(isTerminalJobState('completed')).toBe(true);
    expect(isTerminalJobState('closed')).toBe(true);
    expect(isTerminalJobState('cancelled')).toBe(true);
    expect(isTerminalJobState('active')).toBe(false);
  });
});

describe('milestone, funds, obligation and bid transitions', () => {
  it('allows the milestone happy path and refuses illegal jumps', () => {
    expect(() => assertMilestoneTransition('pending', 'submitted', 'submit-delivery')).not.toThrow();
    expect(() => assertMilestoneTransition('submitted', 'in-review', 'begin-review')).not.toThrow();
    expect(() => assertMilestoneTransition('in-review', 'verified', 'verify-accept')).not.toThrow();
    expect(() => assertMilestoneTransition('verified', 'release-pending', 'release-start')).not.toThrow();
    expect(() => assertMilestoneTransition('release-pending', 'released', 'release-settled')).not.toThrow();
    expect(() => assertMilestoneTransition('verified', 'refunded', 'refund-settled')).not.toThrow();
    expect(() => assertMilestoneTransition('disputed', 'resolution-pending', 'resolve-dispute')).not.toThrow();
    expect(() => assertMilestoneTransition('resolution-pending', 'closed', 'resolve-settled')).not.toThrow();
    expectTransitionError(() => assertMilestoneTransition('pending', 'released', 'release-settled'));
    expectTransitionError(() => assertMilestoneTransition('released', 'pending', 'submit-delivery'));
    expectTransitionError(() => assertMilestoneTransition('refunded', 'released', 'release-settled'));
    expectTransitionError(() => assertMilestoneTransition('in-review', 'released', 'release-settled'));
  });

  it('refuses illegal funds, obligation and bid transitions', () => {
    expect(() => assertFundsTransition('reserved', 'release-pending')).not.toThrow();
    expect(() => assertFundsTransition('release-pending', 'released')).not.toThrow();
    expect(() => assertFundsTransition('released', 'reserved')).toThrowError(TransitionError);
    expect(() => assertFundsTransition('refunded', 'reserved')).toThrowError(TransitionError);
    expect(() => assertFundsTransition('unfunded', 'released')).toThrowError(TransitionError);
    expect(() => assertObligationTransition('reserved', 'released')).not.toThrow();
    expect(() => assertObligationTransition('released', 'reserved')).toThrowError(TransitionError);
    expect(() => assertBidTransition('submitted', 'accepted')).not.toThrow();
    expect(() => assertBidTransition('accepted', 'rejected')).toThrowError(TransitionError);
    expect(() => assertBidTransition('rejected', 'accepted')).toThrowError(TransitionError);
  });
});

describe('computeFundsState', () => {
  const reservation = (overrides: Partial<{ amount_minor: string; released_minor: string; refunded_minor: string; pending_minor: string; remaining_minor: string }> = {}) => ({
    amount_minor: '100',
    released_minor: '0',
    refunded_minor: '0',
    pending_minor: '0',
    remaining_minor: '100',
    ...overrides,
  });

  it('derives every funds state from the reservation and latest operation', () => {
    expect(computeFundsState({ hasReservation: false })).toBe('unfunded');
    expect(computeFundsState({ hasReservation: false, pendingOperation: { kind: 'fund', status: 'pending' } })).toBe('reserving');
    expect(computeFundsState({ hasReservation: false, pendingOperation: { kind: 'fund', status: 'unknown' } })).toBe('unknown');
    expect(computeFundsState({ hasReservation: false, fundingFailed: true })).toBe('funding-failed');
    expect(computeFundsState({ hasReservation: true, reservation: reservation() })).toBe('reserved');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ released_minor: '40', remaining_minor: '60' }),
      })
    ).toBe('partially-released');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ pending_minor: '40', remaining_minor: '60' }),
        pendingOperation: { kind: 'release', status: 'pending' },
      })
    ).toBe('release-pending');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ released_minor: '100', remaining_minor: '0' }),
      })
    ).toBe('released');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ refunded_minor: '100', remaining_minor: '0' }),
      })
    ).toBe('refunded');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ refunded_minor: '30', remaining_minor: '70' }),
      })
    ).toBe('partially-refunded');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ pending_minor: '30', remaining_minor: '70' }),
        pendingOperation: { kind: 'refund', status: 'pending' },
      })
    ).toBe('refund-pending');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation(),
        pendingOperation: { kind: 'release', status: 'unknown' },
      })
    ).toBe('unknown');
    expect(
      computeFundsState({
        hasReservation: true,
        reservation: reservation({ released_minor: '85', refunded_minor: '15', remaining_minor: '0' }),
      })
    ).toBe('partially-refunded');
  });
});

describe('post-settlement job states', () => {
  it('nextJobStateAfterRelease completes only when every milestone is released', () => {
    expect(nextJobStateAfterRelease([milestone({ state: 'released' }), milestone({ milestone_id: 'ms-2', state: 'released' })])).toBe('completed');
    expect(nextJobStateAfterRelease([milestone({ state: 'released' }), milestone({ milestone_id: 'ms-2', state: 'pending' })])).toBe('active');
    expect(nextJobStateAfterRelease([milestone({ state: 'closed' }), milestone({ milestone_id: 'ms-2', state: 'released' })])).toBe('completed');
    expect(nextJobStateAfterRelease([])).toBe('active');
  });

  it('nextJobStateAfterRefund distinguishes cancellation, mutual and dispute outcomes', () => {
    expect(nextJobStateAfterRefund([milestone({ state: 'refunded' })], 'cancellation')).toBe('cancelled');
    expect(
      nextJobStateAfterRefund([milestone({ state: 'released' }), milestone({ milestone_id: 'ms-2', state: 'refunded' })], 'cancellation')
    ).toBe('closed');
    expect(nextJobStateAfterRefund([milestone({ state: 'refunded' })], 'mutual')).toBe('cancelled');
    expect(
      nextJobStateAfterRefund([milestone({ state: 'released' }), milestone({ milestone_id: 'ms-2', state: 'refunded' })], 'mutual')
    ).toBe('closed');
    expect(nextJobStateAfterRefund([milestone({ state: 'released' })], 'mutual')).toBe('completed');
    expect(nextJobStateAfterRefund([milestone({ state: 'closed' })], 'dispute-resolution')).toBe('closed');
    expect(
      nextJobStateAfterRefund([milestone({ state: 'partially-released', released_amount_minor: '40' })], 'mutual')
    ).toBe('release-pending');
    expect(nextJobStateAfterRefund([milestone({ state: 'refunded' }), milestone({ milestone_id: 'ms-2', state: 'pending' })], 'mutual')).toBe('active');
  });
});

describe('assertOrderInvariants', () => {
  it('accepts a real funded order and rejects tampered projections', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const order = view.order;
    expect(() => assertOrderInvariants(order)).not.toThrow();

    const tamperedDigest: JobOrder = { ...order, terms_digest: `sha256:${'0'.repeat(64)}` };
    expectTransitionError(() => assertOrderInvariants(tamperedDigest), 'INVARIANT_VIOLATION');

    const tamperedReservation: JobOrder = {
      ...order,
      reservation: { ...order.reservation!, remaining_minor: '1' },
    };
    expectTransitionError(() => assertOrderInvariants(tamperedReservation), 'INVARIANT_VIOLATION');

    const tamperedMilestone: JobOrder = {
      ...order,
      milestones: order.milestones.map((m, i) =>
        i === 0 ? { ...m, released_amount_minor: m.amount.amount_minor, refunded_amount_minor: '1' } : m
      ),
    };
    expectTransitionError(() => assertOrderInvariants(tamperedMilestone), 'INVARIANT_VIOLATION');

    const tamperedEscrowRef: JobOrder = { ...order, escrow_ref: 'resv_other' };
    expectTransitionError(() => assertOrderInvariants(tamperedEscrowRef), 'INVARIANT_VIOLATION');

    const tamperedZeroRake: JobOrder = {
      ...order,
      terms: { ...order.terms, payment: { ...order.terms.payment, platform_fee_minor: '1' } },
    };
    expectTransitionError(() => assertOrderInvariants(tamperedZeroRake), 'INVARIANT_VIOLATION');
  });
});
