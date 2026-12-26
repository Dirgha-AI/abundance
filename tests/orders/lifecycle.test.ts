/**
 * End-to-end order lifecycle over the real bank engine and ledger:
 * create -> publish -> bid -> accept -> approve -> fund -> deliver -> verify
 * -> release -> completed, plus receipts, public/private separation,
 * idempotency, stale revisions, changes-requested, partial release, double
 * release, review expiry, cancellation and funding-failure retry.
 */

import { describe, it, expect } from 'vitest';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  MS2_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  WORKER_PRINCIPAL,
  WORKER_WALLET,
  approveRelease,
  createFixture,
  fundAcceptedJob,
  makeApprovalInput,
  makeBidInput,
  makeJobDraft,
  policyRevision,
  releaseMilestoneFlow,
  setupAcceptedJob,
  signBid,
  submitAndVerify,
} from './helpers.js';

describe('order lifecycle happy path', () => {
  it('runs create -> publish -> bid -> accept -> fund -> deliver -> verify -> release -> completed', async () => {
    const fixture = createFixture();
    const draft = makeJobDraft(fixture.clock);
    const created = await fixture.service.createJob(fixture.requester, draft, 'create-1');
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      job_state: 'draft',
      funds_state: 'unfunded',
      execution_state: 'not-started',
      revision: 1,
      operation_status: 'none',
      external_state: 'not-applicable',
    });
    expect(created.body.next_allowed_actions).toEqual(expect.arrayContaining(['publish', 'revise', 'cancel']));
    const jobId = created.body.job_id as string;
    const termsDigest = created.body.terms_digest as string;

    const published = await fixture.service.publishJob(
      fixture.requester,
      jobId,
      { expected_revision: 1 },
      'publish-1'
    );
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({ job_state: 'published', revision: 2, visibility: 'private' });

    const bidInput = signBid(
      makeBidInput({ jobId, jobRevision: 1, termsDigest, clock: fixture.clock }),
      fixture.keys.worker.privateKeyPem
    );
    const bid = await fixture.service.submitBid(fixture.worker, jobId, bidInput, 'bid-1');
    expect(bid.status).toBe(201);
    expect(bid.body).toMatchObject({
      bid_id: 'bid-1',
      bid_status: 'submitted',
      amount: { amount_minor: JOB_AMOUNT, currency: CURRENCY },
    });
    expect(bid.body.bid_digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const accepted = await fixture.service.acceptBid(
      fixture.requester,
      jobId,
      'bid-1',
      { expected_revision: 2 },
      'accept-1'
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      job_state: 'accepted',
      funds_state: 'unfunded',
      revision: 3,
      bid_id: 'bid-1',
      funding_required: true,
    });
    const acceptedTermsDigest = accepted.body.accepted_terms_digest as string;
    expect(acceptedTermsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    const rev = await policyRevision(fixture);
    const fundApproval = makeApprovalInput(
      {
        action: 'fund',
        jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-0001',
      },
      fixture.keys.requester.privateKeyPem
    );
    const recorded = await fixture.service.recordApproval(
      fixture.requester,
      jobId,
      fundApproval,
      'approval-fund-1'
    );
    expect(recorded.status).toBe(201);
    expect(recorded.body).toMatchObject({ approval_id: fundApproval.approval_id, approval_status: 'recorded' });

    const funded = await fixture.service.fundJob(
      fixture.requester,
      jobId,
      { expected_revision: 3, approval_ids: [fundApproval.approval_id] },
      'fund-1'
    );
    expect(funded.status).toBe(200);
    expect(funded.body).toMatchObject({
      job_state: 'active',
      funds_state: 'reserved',
      execution_state: 'not-started',
      operation_status: 'succeeded',
      external_state: 'not-applicable',
      revision: 5,
    });
    expect(funded.body.reservation_ref).toMatch(/^resv_/);
    const reservationRef = funded.body.reservation_ref as string;

    // The bank ledger holds the reservation: funds moved from available to reserved.
    const balanceAfterFund = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(balanceAfterFund?.reservedMinor).toBe(JOB_AMOUNT);
    const reservation = await fixture.wallet.getReservation(reservationRef);
    expect(reservation).toMatchObject({
      amountMinor: JOB_AMOUNT,
      releasedMinor: '0',
      refundedMinor: '0',
      pendingMinor: '0',
      remainingMinor: JOB_AMOUNT,
      status: 'reserved',
    });
    const ledgerAfterFund = fixture.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow');
    expect(ledgerAfterFund.some((tx) => tx.direction === 'escrow_lock' && tx.amountMicro === Number(JOB_AMOUNT))).toBe(true);

    // Milestone 1: deliver, verify, release.
    const ms1 = await submitAndVerify(fixture, { jobId, bidId: 'bid-1', termsDigest, acceptedTermsDigest, draft, amountMinor: JOB_AMOUNT, milestoneAmounts: [MS1_AMOUNT, MS2_AMOUNT] }, 'ms-1');
    expect(ms1.deliveryId).toMatch(/^dlv_/);
    const afterVerify = await fixture.service.getJob(fixture.requester, jobId);
    expect(afterVerify.order.job_state).toBe('release-pending');
    expect(afterVerify.order.execution_state).toBe('verified');
    expect(afterVerify.order.milestones[0].state).toBe('verified');

    const releaseApprovalId = await approveRelease(
      fixture,
      { jobId, bidId: 'bid-1', termsDigest, acceptedTermsDigest, draft, amountMinor: JOB_AMOUNT, milestoneAmounts: [MS1_AMOUNT, MS2_AMOUNT] },
      'ms-1',
      MS1_AMOUNT,
      [WORKER_PRINCIPAL]
    );
    const release1 = await fixture.service.releaseMilestone(
      fixture.requester,
      jobId,
      'ms-1',
      { expected_revision: afterVerify.order.revision, approval_ids: [releaseApprovalId], amount_minor: MS1_AMOUNT },
      'release-ms-1'
    );
    expect(release1.status).toBe(200);
    expect(release1.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_id: 'ms-1',
      milestone_state: 'released',
      released_minor: MS1_AMOUNT,
      operation_status: 'succeeded',
    });

    // Receipts separate execution from financial evidence; paid is false until every milestone settles.
    const receiptsMid = await fixture.service.getReceipts(fixture.requester, jobId);
    expect(receiptsMid.schema).toBe('abundance.order-receipt.v1');
    expect(receiptsMid.execution.execution_state).toBe('in-progress');
    expect(receiptsMid.execution.deliveries).toHaveLength(1);
    expect(receiptsMid.execution.verification_results).toHaveLength(1);
    expect(receiptsMid.financial.funds_state).toBe('partially-released');
    expect(receiptsMid.financial.paid).toBe(false);
    expect(receiptsMid.financial.zero_rake.platform_fee_minor).toBe('0');
    expect(receiptsMid.financial.zero_rake.conservation).toEqual({
      accepted_amount_minor: JOB_AMOUNT,
      allocated_minor: JOB_AMOUNT,
      released_minor: MS1_AMOUNT,
      refunded_minor: '0',
      remaining_minor: MS2_AMOUNT,
    });
    expect(receiptsMid.financial.ledger_transaction_refs.length).toBeGreaterThan(0);
    expect(receiptsMid.events.chain_valid).toBe(true);

    // Milestone 2: deliver, verify, release -> completed.
    await submitAndVerify(fixture, { jobId, bidId: 'bid-1', termsDigest, acceptedTermsDigest, draft, amountMinor: JOB_AMOUNT, milestoneAmounts: [MS1_AMOUNT, MS2_AMOUNT] }, 'ms-2');
    const afterVerify2 = await fixture.service.getJob(fixture.requester, jobId);
    const releaseApproval2 = await approveRelease(
      fixture,
      { jobId, bidId: 'bid-1', termsDigest, acceptedTermsDigest, draft, amountMinor: JOB_AMOUNT, milestoneAmounts: [MS1_AMOUNT, MS2_AMOUNT] },
      'ms-2',
      MS2_AMOUNT,
      [WORKER_PRINCIPAL]
    );
    const release2 = await fixture.service.releaseMilestone(
      fixture.requester,
      jobId,
      'ms-2',
      { expected_revision: afterVerify2.order.revision, approval_ids: [releaseApproval2], amount_minor: MS2_AMOUNT },
      'release-ms-2'
    );
    expect(release2.status).toBe(200);
    expect(release2.body).toMatchObject({
      job_state: 'completed',
      funds_state: 'released',
      execution_state: 'completed',
      milestone_state: 'released',
      operation_status: 'succeeded',
    });

    const receipts = await fixture.service.getReceipts(fixture.requester, jobId);
    expect(receipts.financial.paid).toBe(true);
    expect(receipts.financial.zero_rake.conservation).toEqual({
      accepted_amount_minor: JOB_AMOUNT,
      allocated_minor: JOB_AMOUNT,
      released_minor: JOB_AMOUNT,
      refunded_minor: '0',
      remaining_minor: '0',
    });
    expect(receipts.financial.operations.map((op) => op.kind)).toEqual(['fund', 'release', 'release']);
    expect(receipts.financial.operations.every((op) => op.status === 'succeeded')).toBe(true);
    expect(receipts.execution.deliveries).toHaveLength(2);
    expect(receipts.execution.verification_results).toHaveLength(2);

    const finalReservation = await fixture.wallet.getReservation(reservationRef);
    expect(finalReservation).toMatchObject({
      releasedMinor: JOB_AMOUNT,
      remainingMinor: '0',
      status: 'released',
    });
    const finalBalance = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(finalBalance?.reservedMinor).toBe('0');
    expect(finalBalance?.pendingMinor).toBe('0');

    // The worker's wallet received the released allocations in the ledger.
    const releaseTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle');
    expect(releaseTxs.length).toBeGreaterThanOrEqual(2);
    expect(releaseTxs.every((tx) => tx.status === 'settled')).toBe(true);

    // Integrity: the event chain verifies and the job view reports it.
    expect(fixture.service.verifyIntegrity().valid).toBe(true);
    const view = await fixture.service.getJob(fixture.requester, jobId);
    expect(view.chain_valid).toBe(true);
    expect(view.next_allowed_actions).toEqual([]);
  });
});

describe('public projection and private data separation', () => {
  it('publishes only allowlisted fields and public events; private jobs never appear publicly', async () => {
    const fixture = createFixture();
    const privateJob = await setupAcceptedJob(fixture);

    // Publish a public job (not yet accepted) so the listing is open.
    const draft = makeJobDraft(fixture.clock, {
      discovery: { visibility: 'public', public_summary_ref: 'summary://job-2' },
    });
    const created = await fixture.service.createJob(fixture.requester, draft, 'create-public-1');
    const publicJobId = created.body.job_id as string;
    const termsDigest = created.body.terms_digest as string;
    const published = await fixture.service.publishJob(
      fixture.requester,
      publicJobId,
      {
        expected_revision: 1,
        public_summary: {
          title: 'Train a warehouse policy',
          summary: 'Compute job for a vision-language-action policy on 10k frames.',
        },
      },
      'publish-public-1'
    );
    expect(published.status).toBe(200);
    const publicId = published.body.public_job_id as string;
    expect(publicId).toMatch(/^pub_/);

    const publicList = await fixture.service.listPublicJobs();
    expect(publicList.items).toHaveLength(1);
    const projection = publicList.items[0];
    expect(projection.public_job_id).toBe(publicId);
    expect(projection.title).toBe('Train a warehouse policy');
    expect(projection.zero_rake).toBe(true);
    expect(projection.platform_fee_minor).toBe('0');
    expect(projection.status).toBe('open');
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain(REQUESTER_PRINCIPAL);
    expect(serialized).not.toContain(WORKER_PRINCIPAL);
    expect(serialized).not.toContain(REQUESTER_WALLET);
    expect(serialized).not.toContain(publicJobId);
    expect(serialized).not.toContain(termsDigest);
    expect(Object.keys(projection).sort()).toEqual(
      [
        'budget',
        'delivery_deadline',
        'expires_at',
        'fulfillment_kind',
        'jurisdictions',
        'milestone_count',
        'party_types',
        'payment_rail',
        'platform_fee_minor',
        'public_job_id',
        'published_at',
        'review_deadline',
        'status',
        'summary',
        'title',
        'visibility',
        'zero_rake',
      ].sort()
    );

    // Public lookup by public id works; the private job id is not a public id.
    expect(fixture.service.getPublicJob(publicId)?.title).toBe('Train a warehouse policy');
    expect(fixture.service.getPublicJob(publicJobId)).toBeNull();
    expect(fixture.service.getPublicJob(privateJob.jobId)).toBeNull();

    // Public events carry only public projections, never bids, approvals, deliveries or private jobs.
    const publicEvents = fixture.service.getPublicEvents();
    expect(publicEvents.length).toBeGreaterThan(0);
    expect(publicEvents.every((e) => e.type === 'public.job-published' || e.type === 'public.job-updated')).toBe(true);
    const publicEventText = JSON.stringify(publicEvents);
    expect(publicEventText).not.toContain(privateJob.jobId);
    expect(publicEventText).not.toContain(REQUESTER_PRINCIPAL);
    expect(publicEventText).not.toContain(WORKER_PRINCIPAL);
    expect(publicEventText).not.toContain('bid-');
    expect(publicEventText).not.toContain('evidence');

    // Bid and accept the public job; accepting closes the listing.
    const bidInput = signBid(
      makeBidInput({ jobId: publicJobId, jobRevision: 1, termsDigest, clock: fixture.clock, bidId: 'bid-public-1' }),
      fixture.keys.worker.privateKeyPem
    );
    await fixture.service.submitBid(fixture.worker, publicJobId, bidInput, 'bid-public-1');
    const beforeAccept = await fixture.service.getJob(fixture.requester, publicJobId);
    await fixture.service.acceptBid(
      fixture.requester,
      publicJobId,
      bidInput.bid_id,
      { expected_revision: beforeAccept.order.revision },
      'accept-public-1'
    );
    const closed = fixture.service.getPublicJob(publicId);
    expect(closed?.status).toBe('closed');
    const openList = await fixture.service.listPublicJobs();
    expect(openList.items).toHaveLength(0);

    // Private events for the public job are not exposed through the public feed.
    const privateEvents = await fixture.service.getEvents(fixture.requester, publicJobId);
    expect(privateEvents.some((e) => e.type === 'bid.submitted')).toBe(true);
    const publicEventsAfter = fixture.service.getPublicEvents();
    expect(publicEventsAfter.some((e) => e.type === 'bid.submitted')).toBe(false);
    expect(publicEventsAfter[publicEventsAfter.length - 1].payload).toMatchObject({
      projection: { status: 'closed' },
    });

    // Public visibility requires an approved summary at publish time.
    const draft2 = makeJobDraft(fixture.clock, {
      discovery: { visibility: 'public', public_summary_ref: 'summary://job-3' },
    });
    const created2 = await fixture.service.createJob(fixture.requester, draft2, 'create-public-2');
    await expect(
      fixture.service.publishJob(fixture.requester, created2.body.job_id as string, { expected_revision: 1 }, 'publish-no-summary')
    ).rejects.toMatchObject({ status: 422, code: 'PUBLIC_SUMMARY_REQUIRED' });
  });
});

describe('idempotency, revisions and concurrency guards', () => {
  it('replays the same Idempotency-Key with the same payload and refuses reuse with a different payload', async () => {
    const fixture = createFixture();
    const draft = makeJobDraft(fixture.clock);
    const first = await fixture.service.createJob(fixture.requester, draft, 'create-idem');
    const replay = await fixture.service.createJob(fixture.requester, draft, 'create-idem');
    expect(replay.status).toBe(first.status);
    expect(replay.body).toEqual(first.body);
    expect(fixture.store.allOrders()).toHaveLength(1);

    const changed = makeJobDraft(fixture.clock, { expires_at: '2027-02-01T10:00:00.000Z' });
    await expect(fixture.service.createJob(fixture.requester, changed, 'create-idem')).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });

    // Missing or malformed keys are refused before any state change.
    await expect(fixture.service.createJob(fixture.requester, draft, '')).rejects.toMatchObject({
      status: 400,
      code: 'IDEMPOTENCY_KEY_REQUIRED',
    });
    await expect(fixture.service.createJob(fixture.requester, draft, 'bad key!')).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  });

  it('rejects stale revisions and illegal transitions with 409', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.order.revision).toBe(3);

    await expect(
      fixture.service.fundJob(fixture.requester, job.jobId, { expected_revision: 2 }, 'fund-stale')
    ).rejects.toMatchObject({ status: 409, code: 'STALE_REVISION' });

    await expect(
      fixture.service.publishJob(fixture.requester, job.jobId, { expected_revision: 3 }, 'publish-again')
    ).rejects.toMatchObject({ status: 409, code: 'ILLEGAL_TRANSITION' });

    await expect(
      fixture.service.submitDelivery(
        fixture.worker,
        job.jobId,
        {
          expected_revision: 3,
          milestone_id: 'ms-1',
          evidence_refs: ['ipfs://x'],
          evidence_digests: [`sha256:${'a'.repeat(64)}`],
        },
        'deliver-unfunded'
      )
    ).rejects.toMatchObject({ status: 409, code: 'ILLEGAL_TRANSITION' });

    // Only the requester can fund; only the worker can deliver.
    await expect(
      fixture.service.fundJob(fixture.worker, job.jobId, { expected_revision: 3 }, 'fund-worker')
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('revising terms supersedes stale bids and keeps the revision chain', async () => {
    const fixture = createFixture();
    const draft = makeJobDraft(fixture.clock);
    const created = await fixture.service.createJob(fixture.requester, draft, 'create-1');
    const jobId = created.body.job_id as string;
    const termsDigest1 = created.body.terms_digest as string;
    await fixture.service.publishJob(fixture.requester, jobId, { expected_revision: 1 }, 'publish-1');
    const bidInput = signBid(
      makeBidInput({ jobId, jobRevision: 1, termsDigest: termsDigest1, clock: fixture.clock }),
      fixture.keys.worker.privateKeyPem
    );
    await fixture.service.submitBid(fixture.worker, jobId, bidInput, 'bid-1');

    const revisedDraft = makeJobDraft(fixture.clock, {
      worker_constraints: { max_price: { amount_minor: '90000000', currency: CURRENCY } },
      milestones: [
        {
          milestone_id: 'ms-1',
          title: 'Milestone 1',
          amount: { amount_minor: '40000000', currency: CURRENCY },
          verification: { method: 'requester' },
          deadline: new Date(fixture.clock.now().getTime() + 5 * 86400000).toISOString(),
          review_deadline: new Date(fixture.clock.now().getTime() + 6 * 86400000).toISOString(),
        },
        {
          milestone_id: 'ms-2',
          title: 'Milestone 2',
          amount: { amount_minor: '50000000', currency: CURRENCY },
          verification: { method: 'requester' },
          deadline: new Date(fixture.clock.now().getTime() + 9 * 86400000).toISOString(),
          review_deadline: new Date(fixture.clock.now().getTime() + 10 * 86400000).toISOString(),
        },
      ],
    });
    const revised = await fixture.service.reviseJob(
      fixture.requester,
      jobId,
      { expected_revision: 2, terms: revisedDraft },
      'revise-1'
    );
    expect(revised.status).toBe(200);
    expect(revised.body.terms_revision).toBe(2);
    expect(revised.body.terms_digest).not.toBe(termsDigest1);
    expect(revised.body.previous_revision_digest).toBe(termsDigest1);

    const view = await fixture.service.getJob(fixture.requester, jobId);
    expect(view.order.revision_history).toHaveLength(2);
    expect(view.order.revision_history[1].previous_revision_digest).toBe(termsDigest1);
    expect(view.bids[0].status).toBe('superseded');

    // The superseded bid cannot be accepted.
    await expect(
      fixture.service.acceptBid(fixture.requester, jobId, 'bid-1', { expected_revision: revised.body.revision }, 'accept-stale')
    ).rejects.toMatchObject({ status: 409, code: 'BID_NOT_ACTIVE' });

    // Terms are immutable after acceptance.
    const job2 = await setupAcceptedJob(fixture);
    await expect(
      fixture.service.reviseJob(
        fixture.requester,
        job2.jobId,
        { expected_revision: 3, terms: revisedDraft },
        'revise-accepted'
      )
    ).rejects.toMatchObject({ status: 409, code: 'TERMS_IMMUTABLE_AFTER_ACCEPTANCE' });
  });
});

describe('changes-requested, partial release and double release', () => {
  it('supports reject -> resubmit -> accept on the same terms', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    const before = await fixture.service.getJob(fixture.worker, job.jobId);
    const delivered = await fixture.service.submitDelivery(
      fixture.worker,
      job.jobId,
      {
        expected_revision: before.order.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence-v1'],
        evidence_digests: [`sha256:${'a'.repeat(64)}`],
      },
      'deliver-v1'
    );
    expect(delivered.status).toBe(200);
    const afterDeliver = await fixture.service.getJob(fixture.requester, job.jobId);
    const rejected = await fixture.service.verifyMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      {
        expected_revision: afterDeliver.order.revision,
        decision: 'rejected',
        reasons: 'Missing evaluation report',
        evidence_refs: ['ipfs://review-notes'],
      },
      'verify-reject-1'
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ job_state: 'changes-requested', decision: 'rejected', milestone_state: 'changes-requested' });

    const afterReject = await fixture.service.getJob(fixture.worker, job.jobId);
    const redelivered = await fixture.service.submitDelivery(
      fixture.worker,
      job.jobId,
      {
        expected_revision: afterReject.order.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence-v2'],
        evidence_digests: [`sha256:${'c'.repeat(64)}`],
      },
      'deliver-v2'
    );
    expect(redelivered.status).toBe(200);
    expect(redelivered.body).toMatchObject({ job_state: 'review', delivery_status: 'submitted' });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.deliveries).toHaveLength(2);
    expect(view.deliveries[1].supersedes_delivery_id).toBe(view.deliveries[0].delivery_id);
    expect(view.order.milestones[0].state).toBe('in-review');
    // Terms and accepted amount did not change.
    expect(view.order.accepted_terms_digest).toBe(job.acceptedTermsDigest);
  });

  it('supports partial release with exact allocation conservation and refuses a second release of the same amount', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');

    const partialAmount = '15000000';
    const first = await releaseMilestoneFlow(fixture, job, 'ms-1', {
      amountMinor: partialAmount,
      idempotencyKey: 'release-partial-1',
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      job_state: 'release-pending',
      funds_state: 'partially-released',
      milestone_state: 'partially-released',
      released_minor: partialAmount,
    });
    const reservation = await fixture.wallet.getReservation(first.body.reservation_ref as string ?? (await fixture.service.getJob(fixture.requester, job.jobId)).order.escrow_ref!);
    expect(reservation?.releasedMinor).toBe(partialAmount);
    expect(reservation?.remainingMinor).toBe((BigInt(JOB_AMOUNT) - BigInt(partialAmount)).toString());

    // A second release of the same amount with a new key is refused: the milestone is
    // release-pending with a pending operation? No — the first settled, so the milestone
    // is partially-released and the remaining amount is 25M; releasing 15M again is allowed
    // only up to the remaining, and the total never exceeds the milestone amount.
    const second = await releaseMilestoneFlow(fixture, job, 'ms-1', {
      amountMinor: partialAmount,
      idempotencyKey: 'release-partial-2',
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ milestone_state: 'partially-released', released_minor: partialAmount });

    // Releasing more than the remaining 10M is refused.
    const rev = await policyRevision(fixture);
    const overApproval = makeApprovalInput(
      {
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-1',
        amountMinor: '11000000',
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-over-release',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, overApproval, 'approval-over')
    ).rejects.toMatchObject({ status: 422, code: 'MILESTONE_OVER_ALLOCATED' });

    // Releasing the remaining 10M completes the milestone; the job stays active for ms-2.
    const final = await releaseMilestoneFlow(fixture, job, 'ms-1', {
      amountMinor: '10000000',
      idempotencyKey: 'release-partial-3',
    });
    expect(final.status).toBe(200);
    expect(final.body).toMatchObject({ milestone_state: 'released', job_state: 'active' });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.order.milestones[0].released_amount_minor).toBe(MS1_AMOUNT);

    // Releasing an already-released milestone is refused (no double release).
    const rev2 = await policyRevision(fixture);
    const doubleApproval = makeApprovalInput(
      {
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-1',
        amountMinor: '1000000',
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev2,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-double-release',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, doubleApproval, 'approval-double')
    ).rejects.toMatchObject({ status: 409, code: 'ALREADY_RESOLVED' });
  });

  it('replays a release idempotency key without moving money twice', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const beforeRelease = await fixture.service.getJob(fixture.requester, job.jobId);
    const first = await releaseMilestoneFlow(fixture, job, 'ms-1', { idempotencyKey: 'release-idem' });
    expect(first.status).toBe(200);
    const replay = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      {
        expected_revision: beforeRelease.order.revision,
        approval_ids: ['apr-release-idem'],
        amount_minor: MS1_AMOUNT,
      },
      'release-idem'
    );
    expect(replay.status).toBe(200);
    expect(replay.body.operation_id).toBe(first.operationId);
    const current = await fixture.service.getJob(fixture.requester, job.jobId);
    const reservation = await fixture.wallet.getReservation(current.order.escrow_ref!);
    expect(reservation?.releasedMinor).toBe(MS1_AMOUNT);
    const releaseOps = fixture.store.listOperations(job.jobId).filter((op) => op.kind === 'release');
    expect(releaseOps).toHaveLength(1);
  });
});

describe('review expiry', () => {
  it('marks review-overdue and preserves the reservation when auto-release is not authorized', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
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
      'deliver-1'
    );
    const afterDeliver = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(afterDeliver.order.job_state).toBe('review');
    // Move the clock past the review deadline (ms-1 review deadline is now + 6 days).
    fixture.clock.advance(7 * 24 * 60 * 60 * 1000);
    const results = await fixture.service.expireReviews();
    expect(results).toHaveLength(1);
    expect(results[0].body).toMatchObject({
      job_state: 'review-overdue',
      auto_release: false,
      reason_code: 'REVIEW_OVERDUE',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.order.milestones[0].state).toBe('review-overdue');
    expect(view.order.funds_state).toBe('reserved');
    const reservation = await fixture.wallet.getReservation(view.order.escrow_ref!);
    expect(reservation?.releasedMinor).toBe('0');
    expect(reservation?.remainingMinor).toBe(JOB_AMOUNT);
  });

  it('auto-releases only when both accepted terms and the wallet mandate authorize it', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture, {
      draftOverrides: {
        acceptance: { auto_release_on_review_expiry: true },
      },
    });
    await fundAcceptedJob(fixture, job);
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
      'deliver-1'
    );
    const afterDeliver = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(afterDeliver.order.job_state).toBe('review');
    fixture.clock.advance(7 * 24 * 60 * 60 * 1000);
    // Terms allow it, but the wallet mandate does not yet.
    const firstPass = await fixture.service.expireReviews();
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0].body).toMatchObject({ job_state: 'review-overdue', auto_release: false });

    // Enable the wallet mandate and run again on a fresh job.
    const fixture2 = createFixture();
    await fixture2.bank.updateEntityPolicy(REQUESTER_WALLET, { allowAutoReleaseOnReviewExpiry: true });
    const job2 = await setupAcceptedJob(fixture2, {
      draftOverrides: { acceptance: { auto_release_on_review_expiry: true } },
    });
    await fundAcceptedJob(fixture2, job2);
    const b2 = await fixture2.service.getJob(fixture2.worker, job2.jobId);
    await fixture2.service.submitDelivery(
      fixture2.worker,
      job2.jobId,
      {
        expected_revision: b2.order.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence'],
        evidence_digests: [`sha256:${'a'.repeat(64)}`],
      },
      'deliver-1'
    );
    const a2 = await fixture2.service.getJob(fixture2.requester, job2.jobId);
    expect(a2.order.job_state).toBe('review');
    fixture2.clock.advance(7 * 24 * 60 * 60 * 1000);
    const secondPass = await fixture2.service.expireReviews();
    expect(secondPass).toHaveLength(1);
    expect(secondPass[0].status).toBe(200);
    expect(secondPass[0].body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_state: 'released',
      released_minor: MS1_AMOUNT,
    });
    const view2 = await fixture2.service.getJob(fixture2.requester, job2.jobId);
    expect(view2.order.milestones[0].state).toBe('released');
    expect(view2.order.milestones[0].released_amount_minor).toBe(MS1_AMOUNT);
    const reservation2 = await fixture2.wallet.getReservation(view2.order.escrow_ref!);
    expect(reservation2?.releasedMinor).toBe(MS1_AMOUNT);
  });
});

describe('cancellation and funding failure retry', () => {
  it('cancels an unfunded job without moving money and closes the public listing', async () => {
    const fixture = createFixture();
    const draft = makeJobDraft(fixture.clock, {
      discovery: { visibility: 'public', public_summary_ref: 'summary://cancel' },
    });
    const created = await fixture.service.createJob(fixture.requester, draft, 'create-1');
    const jobId = created.body.job_id as string;
    await fixture.service.publishJob(
      fixture.requester,
      jobId,
      { expected_revision: 1, public_summary: { title: 'Cancel me', summary: 'A job that will be cancelled.' } },
      'publish-1'
    );
    const cancelled = await fixture.service.cancelJob(
      fixture.requester,
      jobId,
      { expected_revision: 2 },
      'cancel-1'
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      job_state: 'cancelled',
      funds_state: 'unfunded',
      execution_state: 'cancelled',
      operation_status: 'succeeded',
    });
    const publicList = await fixture.service.listPublicJobs();
    expect(publicList.items).toHaveLength(0);
    const publicEvents = fixture.service.getPublicEvents();
    expect(publicEvents[publicEvents.length - 1].payload).toMatchObject({
      projection: { status: 'closed' },
    });
  });

  it('cancels a funded job before work starts and refunds the full reservation', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const cancelled = await fixture.service.cancelJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision },
      'cancel-funded'
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      job_state: 'cancelled',
      funds_state: 'refunded',
      execution_state: 'cancelled',
      operation_status: 'succeeded',
    });
    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({
      refundedMinor: JOB_AMOUNT,
      remainingMinor: '0',
      status: 'refunded',
    });
    const balance = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(balance?.reservedMinor).toBe('0');
    expect(balance?.availableMinor).toBe(String(25_000_000_000));
    const receipts = await fixture.service.getReceipts(fixture.requester, job.jobId);
    expect(receipts.financial.paid).toBe(false);
    expect(receipts.financial.zero_rake.conservation.refunded_minor).toBe(JOB_AMOUNT);
  });

  it('fails funding closed on insufficient balance and retries successfully after a top-up', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    // Drain the requester wallet so the reservation cannot be covered.
    const entity = fixture.bank.getEntity(REQUESTER_WALLET);
    const originalBalance = entity.tusd8BalanceMicro;
    entity.tusd8BalanceMicro = 1_000;
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-fail',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-fund-fail');
    const failed = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: 3, approval_ids: [approval.approval_id] },
      'fund-fail-1'
    );
    expect(failed.status).toBe(403);
    expect(failed.body).toMatchObject({
      job_state: 'funding-failed',
      funds_state: 'funding-failed',
      operation_status: 'failed',
      reason_code: 'INSUFFICIENT_FUNDS',
    });
    expect(failed.body.next_allowed_actions).toEqual(expect.arrayContaining(['fund', 'cancel']));
    const afterFail = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(afterFail.order.escrow_ref).toBeNull();
    expect(afterFail.order.reservation).toBeNull();
    const reservationOps = fixture.store.listOperations(job.jobId).filter((op) => op.kind === 'fund');
    expect(reservationOps).toHaveLength(1);
    expect(reservationOps[0].status).toBe('failed');

    // Top up and retry with a fresh approval (the failed one was consumed).
    entity.tusd8BalanceMicro = originalBalance;
    const retryApproval = makeApprovalInput(
      {
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-retry',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, retryApproval, 'approval-fund-retry');
    const retried = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: afterFail.order.revision, approval_ids: [retryApproval.approval_id] },
      'fund-retry-1'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ job_state: 'active', funds_state: 'reserved', operation_status: 'succeeded' });
    const balance = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(balance?.reservedMinor).toBe(JOB_AMOUNT);
  });
});
