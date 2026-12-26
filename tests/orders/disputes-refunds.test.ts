/**
 * Scoped disputes, resolver outcomes (release / refund / split), mutual
 * refunds, cancellation after work started, and refund authorization rules.
 */

import { describe, it, expect } from 'vitest';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  MS2_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  RESOLVER_PRINCIPAL,
  WORKER_PRINCIPAL,
  createFixture,
  fundAcceptedJob,
  makeApprovalInput,
  policyRevision,
  setupAcceptedJob,
  submitAndVerify,
  type Fixture,
} from './helpers.js';

async function openDisputeOnMs1(fixture: Fixture, jobId: string) {
  const view = await fixture.service.getJob(fixture.requester, jobId);
  const opened = await fixture.service.openDispute(
    fixture.requester,
    jobId,
    'ms-1',
    {
      expected_revision: view.order.revision,
      reason: 'Delivered artifact does not match the acceptance schema',
      evidence_refs: ['ipfs://dispute-evidence'],
      resolver_id: RESOLVER_PRINCIPAL,
    },
    `dispute-${jobId}`
  );
  if (opened.status !== 200) throw new Error(`dispute failed: ${JSON.stringify(opened.body)}`);
  return opened;
}

describe('scoped disputes and resolver outcomes', () => {
  it('resolves a dispute with release only and leaves the other milestone untouched', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const opened = await openDisputeOnMs1(fixture, job.jobId);
    expect(opened.body).toMatchObject({ job_state: 'disputed', dispute_status: 'open', milestone_id: 'ms-1' });
    const disputeId = opened.body.dispute_id as string;

    // Only the appointed resolver can resolve.
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    await expect(
      fixture.service.resolveDispute(
        fixture.requester,
        job.jobId,
        'ms-1',
        { expected_revision: view.order.revision, release_minor: MS1_AMOUNT, refund_minor: '0', rationale_ref: 'ipfs://ruling' },
        'resolve-unauthorized'
      )
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Resolution must allocate the entire disputed amount.
    await expect(
      fixture.service.resolveDispute(
        fixture.resolver,
        job.jobId,
        'ms-1',
        { expected_revision: view.order.revision, release_minor: '30000000', refund_minor: '0', rationale_ref: 'ipfs://ruling' },
        'resolve-bad-sum'
      )
    ).rejects.toMatchObject({ status: 422, code: 'RESOLUTION_SUM_MISMATCH' });

    const resolved = await fixture.service.resolveDispute(
      fixture.resolver,
      job.jobId,
      'ms-1',
      { expected_revision: view.order.revision, release_minor: MS1_AMOUNT, refund_minor: '0', rationale_ref: 'ipfs://ruling' },
      'resolve-release'
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      dispute_status: 'resolved',
      milestone_state: 'released',
      release_minor: MS1_AMOUNT,
      refund_minor: '0',
      operation_status: 'succeeded',
    });
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(after.order.milestones[0].state).toBe('released');
    expect(after.order.milestones[1].state).toBe('pending');
    expect(after.disputes[0]).toMatchObject({
      dispute_id: disputeId,
      status: 'resolved',
      resolution: { release_minor: MS1_AMOUNT, refund_minor: '0', resolved_by: RESOLVER_PRINCIPAL },
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ releasedMinor: MS1_AMOUNT, refundedMinor: '0', remainingMinor: MS2_AMOUNT });

    // Milestone 2 proceeds normally and completes the job.
    await submitAndVerify(fixture, job, 'ms-2');
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-ms2-after-dispute',
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-2',
        amountMinor: MS2_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-ms2-after-dispute',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-ms2-after-dispute');
    const released = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-2',
      { expected_revision: view2.order.revision, approval_ids: [approval.approval_id], amount_minor: MS2_AMOUNT },
      'release-ms2-after-dispute'
    );
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ job_state: 'completed', funds_state: 'released', milestone_state: 'released' });
    const receipts = await fixture.service.getReceipts(fixture.requester, job.jobId);
    expect(receipts.financial.paid).toBe(true);
    expect(receipts.financial.zero_rake.conservation.released_minor).toBe(JOB_AMOUNT);
  });

  it('resolves a dispute with a split release/refund and conserves every unit', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const opened = await openDisputeOnMs1(fixture, job.jobId);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const resolved = await fixture.service.resolveDispute(
      fixture.resolver,
      job.jobId,
      'ms-1',
      {
        expected_revision: view.order.revision,
        release_minor: '25000000',
        refund_minor: '15000000',
        rationale_ref: 'ipfs://ruling-split',
      },
      'resolve-split'
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      dispute_status: 'resolved',
      milestone_state: 'closed',
      release_minor: '25000000',
      refund_minor: '15000000',
      operation_status: 'succeeded',
    });
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(after.order.milestones[0]).toMatchObject({
      state: 'closed',
      released_amount_minor: '25000000',
      refunded_amount_minor: '15000000',
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({
      releasedMinor: '25000000',
      refundedMinor: '15000000',
      remainingMinor: MS2_AMOUNT,
    });
    expect(
      BigInt(reservation!.releasedMinor) + BigInt(reservation!.refundedMinor) + BigInt(reservation!.remainingMinor)
    ).toBe(BigInt(JOB_AMOUNT));

    // Complete ms-2: the job completes, but receipts are not "paid" because 15M was refunded.
    await submitAndVerify(fixture, job, 'ms-2');
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-ms2-split',
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-2',
        amountMinor: MS2_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-ms2-split',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-ms2-split');
    const released = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-2',
      { expected_revision: view2.order.revision, approval_ids: [approval.approval_id], amount_minor: MS2_AMOUNT },
      'release-ms2-split'
    );
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ job_state: 'completed', milestone_state: 'released' });
    const receipts = await fixture.service.getReceipts(fixture.requester, job.jobId);
    expect(receipts.financial.paid).toBe(false);
    expect(receipts.financial.zero_rake.conservation).toEqual({
      accepted_amount_minor: JOB_AMOUNT,
      allocated_minor: JOB_AMOUNT,
      released_minor: '85000000',
      refunded_minor: '15000000',
      remaining_minor: '0',
    });
  });

  it('resolves a dispute with refund only and keeps the job active for the remaining milestone', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    await openDisputeOnMs1(fixture, job.jobId);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const resolved = await fixture.service.resolveDispute(
      fixture.resolver,
      job.jobId,
      'ms-1',
      { expected_revision: view.order.revision, release_minor: '0', refund_minor: MS1_AMOUNT, rationale_ref: 'ipfs://ruling-refund' },
      'resolve-refund'
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-refunded',
      milestone_state: 'refunded',
      release_minor: '0',
      refund_minor: MS1_AMOUNT,
      operation_status: 'succeeded',
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ releasedMinor: '0', refundedMinor: MS1_AMOUNT, remainingMinor: MS2_AMOUNT });
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(after.order.milestones[0].state).toBe('refunded');
    expect(after.order.milestones[1].state).toBe('pending');
  });

  it('refuses disputes from non-parties, on resolved milestones, and with a party as resolver', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);

    await expect(
      fixture.service.openDispute(
        fixture.approverA,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          reason: 'Not a party',
          evidence_refs: [],
          resolver_id: RESOLVER_PRINCIPAL,
        },
        'dispute-non-party'
      )
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await expect(
      fixture.service.openDispute(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          reason: 'Self-resolver',
          evidence_refs: [],
          resolver_id: REQUESTER_PRINCIPAL,
        },
        'dispute-self-resolver'
      )
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_RESOLVER' });

    await expect(
      fixture.service.openDispute(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          reason: 'Unknown resolver',
          evidence_refs: [],
          resolver_id: 'nobody',
        },
        'dispute-unknown-resolver'
      )
    ).rejects.toMatchObject({ status: 422, code: 'INVALID_RESOLVER' });

    // Resolve ms-1 by release, then a second dispute on the released milestone is refused.
    const opened = await openDisputeOnMs1(fixture, job.jobId);
    const disputedView = await fixture.service.getJob(fixture.requester, job.jobId);
    await fixture.service.resolveDispute(
      fixture.resolver,
      job.jobId,
      'ms-1',
      { expected_revision: disputedView.order.revision, release_minor: MS1_AMOUNT, refund_minor: '0', rationale_ref: 'ipfs://ruling' },
      'resolve-ms1'
    );
    const resolvedView = await fixture.service.getJob(fixture.requester, job.jobId);
    await expect(
      fixture.service.openDispute(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: resolvedView.order.revision,
          reason: 'Again',
          evidence_refs: [],
          resolver_id: RESOLVER_PRINCIPAL,
        },
        'dispute-released'
      )
    ).rejects.toMatchObject({ status: 409, code: 'ILLEGAL_TRANSITION' });
    expect(opened.body.dispute_id).toBeTruthy();
  });
});

describe('mutual refunds and cancellation after work started', () => {
  it('requires both parties for a mutual refund and refunds the milestone exactly once', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const rev = await policyRevision(fixture);

    const requesterApproval = makeApprovalInput(
      {
        approvalId: 'apr-refund-requester',
        action: 'refund',
        jobId: job.jobId,
        milestoneId: 'ms-1',
        amountMinor: MS1_AMOUNT,
        beneficiaryIds: [REQUESTER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-refund-requester',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, requesterApproval, 'approval-refund-requester');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);

    // Only the requester approved: mutual refund is refused and no money moves.
    await expect(
      fixture.service.refundMilestone(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          amount_minor: MS1_AMOUNT,
          authorization: { kind: 'mutual', approval_ids: [requesterApproval.approval_id] },
        },
        'refund-one-sided'
      )
    ).rejects.toMatchObject({ status: 403, code: 'INSUFFICIENT_APPROVALS' });
    expect((await fixture.wallet.getReservation(funded.reservationRef))?.refundedMinor).toBe('0');

    // The worker signs the matching refund approval; both together succeed.
    const workerApproval = makeApprovalInput(
      {
        approvalId: 'apr-refund-worker',
        action: 'refund',
        jobId: job.jobId,
        milestoneId: 'ms-1',
        amountMinor: MS1_AMOUNT,
        beneficiaryIds: [REQUESTER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: WORKER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-refund-worker',
      },
      fixture.keys.worker.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.worker, job.jobId, workerApproval, 'approval-refund-worker');
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const refunded = await fixture.service.refundMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      {
        expected_revision: view2.order.revision,
        amount_minor: MS1_AMOUNT,
        authorization: {
          kind: 'mutual',
          approval_ids: [requesterApproval.approval_id, workerApproval.approval_id],
        },
      },
      'refund-mutual'
    );
    expect(refunded.status).toBe(200);
    expect(refunded.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-refunded',
      milestone_state: 'refunded',
      refunded_minor: MS1_AMOUNT,
      operation_status: 'succeeded',
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ refundedMinor: MS1_AMOUNT, remainingMinor: MS2_AMOUNT });
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(after.order.milestones[0].state).toBe('refunded');
    expect(after.order.milestones[1].state).toBe('pending');
    // Both approvals were consumed by the refund operation.
    for (const id of [requesterApproval.approval_id, workerApproval.approval_id]) {
      expect(after.approvals.find((a) => a.approval_id === id)?.consumed_at).not.toBeNull();
    }
  });

  it('refuses cancellation after work started without mutual approval, then cancels with it', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    const before = await fixture.service.getJob(fixture.worker, job.jobId);
    await fixture.service.submitDelivery(
      fixture.worker,
      job.jobId,
      {
        expected_revision: before.order.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence'],
        evidence_digests: [`sha256:${'a'.repeat(64)}`],
      },
      'deliver-before-cancel'
    );
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.order.job_state).toBe('review');

    // Requester alone cannot cancel after work started.
    await expect(
      fixture.service.cancelJob(fixture.requester, job.jobId, { expected_revision: view.order.revision }, 'cancel-unilateral')
    ).rejects.toMatchObject({ status: 403, code: 'CANCELLATION_REQUIRES_MUTUAL' });

    const rev = await policyRevision(fixture);
    const remaining = (await fixture.wallet.getReservation(funded.reservationRef))!.remainingMinor;
    const requesterApproval = makeApprovalInput(
      {
        approvalId: 'apr-cancel-requester',
        action: 'cancel',
        jobId: job.jobId,
        amountMinor: remaining,
        beneficiaryIds: [REQUESTER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-cancel-requester',
      },
      fixture.keys.requester.privateKeyPem
    );
    const workerApproval = makeApprovalInput(
      {
        approvalId: 'apr-cancel-worker',
        action: 'cancel',
        jobId: job.jobId,
        amountMinor: remaining,
        beneficiaryIds: [REQUESTER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: WORKER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-cancel-worker',
      },
      fixture.keys.worker.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, requesterApproval, 'approval-cancel-requester');
    await fixture.service.recordApproval(fixture.worker, job.jobId, workerApproval, 'approval-cancel-worker');
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const cancelled = await fixture.service.cancelJob(
      fixture.requester,
      job.jobId,
      {
        expected_revision: view2.order.revision,
        authorization: {
          kind: 'mutual',
          approval_ids: [requesterApproval.approval_id, workerApproval.approval_id],
        },
      },
      'cancel-mutual'
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      job_state: 'cancelled',
      funds_state: 'refunded',
      execution_state: 'cancelled',
      operation_status: 'succeeded',
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ refundedMinor: JOB_AMOUNT, remainingMinor: '0', status: 'refunded' });
    const receipts = await fixture.service.getReceipts(fixture.requester, job.jobId);
    expect(receipts.financial.paid).toBe(false);
    expect(receipts.financial.zero_rake.conservation.refunded_minor).toBe(JOB_AMOUNT);
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(after.order.milestones.every((m) => m.state === 'cancelled')).toBe(true);
    expect(after.order.milestones.every((m) => m.refunded_amount_minor === m.amount.amount_minor)).toBe(true);
  });

  it('refuses a refund that exceeds the milestone remaining amount and a non-party refund', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    await expect(
      fixture.service.refundMilestone(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          amount_minor: '40000001',
          authorization: { kind: 'cancellation' },
        },
        'refund-over'
      )
    ).rejects.toMatchObject({ status: 422, code: 'MILESTONE_OVER_ALLOCATED' });

    // Cancellation authorization is refused once work started.
    await expect(
      fixture.service.refundMilestone(
        fixture.requester,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          amount_minor: MS1_AMOUNT,
          authorization: { kind: 'cancellation' },
        },
        'refund-cancellation-after-work'
      )
    ).rejects.toMatchObject({ status: 403, code: 'CANCELLATION_REQUIRES_MUTUAL' });

    // A non-party cannot refund.
    await expect(
      fixture.service.refundMilestone(
        fixture.approverA,
        job.jobId,
        'ms-1',
        {
          expected_revision: view.order.revision,
          amount_minor: MS1_AMOUNT,
          authorization: { kind: 'cancellation' },
        },
        'refund-non-party'
      )
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
});
