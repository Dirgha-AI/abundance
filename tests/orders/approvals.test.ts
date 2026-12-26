/**
 * Approval security: replay, nonce reuse, forged counterparty signatures,
 * self-approval when dual control is required, stale policy revisions,
 * expired/rejected approvals, model approvers and binding mismatches.
 */

import { describe, it, expect } from 'vitest';
import {
  requiredApprovalsFor,
  verifyApprovalSet,
  type WalletPolicy,
} from '../../src/orders/escrow.js';
import {
  APPROVER_A,
  APPROVER_B,
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  WORKER_PRINCIPAL,
  approveRelease,
  createFixture,
  enableDualApproval,
  fundAcceptedJob,
  makeApprovalInput,
  policyRevision,
  setupAcceptedJob,
  submitAndVerify,
} from './helpers.js';

describe('approval replay and forgery', () => {
  it('refuses a replayed approval id and a reused nonce', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-fund-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-replay-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    const first = await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-1');
    expect(first.status).toBe(201);

    // Same approval id, different idempotency key -> duplicate approval id.
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-2')
    ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_APPROVAL_ID' });

    // New approval id but the same nonce -> nonce reuse.
    const sameNonce = makeApprovalInput(
      {
        approvalId: 'apr-fund-2',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-replay-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, sameNonce, 'approval-3')
    ).rejects.toMatchObject({ status: 409, code: 'APPROVAL_NONCE_REUSED' });
  });

  it('refuses to reuse a consumed approval for a second operation', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const consumed = view.approvals.find((a) => a.action === 'fund')!;
    expect(consumed.consumed_at).not.toBeNull();
    expect(consumed.consumed_by_operation).toBeTruthy();

    const policy = (await fixture.wallet.getPolicy(REQUESTER_WALLET))!;
    const result = verifyApprovalSet({
      approvals: [consumed],
      required: 1,
      expected: consumed.binding,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('APPROVAL_REPLAYED');
  });

  it('refuses a forged approval signed by the wrong key or recorded by a different actor', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    // Worker signs a payload that names the requester as approver: signature does not verify.
    const forged = makeApprovalInput(
      {
        approvalId: 'apr-forged-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-forged-1',
      },
      fixture.keys.worker.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, forged, 'approval-forged')
    ).rejects.toMatchObject({ status: 422, code: 'SIGNATURE_INVALID' });

    // A valid signature from approver-a cannot be recorded by the worker.
    const valid = makeApprovalInput(
      {
        approvalId: 'apr-valid-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_A,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-valid-1',
      },
      fixture.keys.approverA.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.worker, job.jobId, valid, 'approval-wrong-actor')
    ).rejects.toMatchObject({ status: 403, code: 'APPROVAL_ACTOR_MISMATCH' });

    // An approval for a different job is refused.
    const otherJob = await setupAcceptedJob(fixture);
    const wrongJob = makeApprovalInput(
      {
        approvalId: 'apr-wrong-job',
        action: 'fund',
        jobId: otherJob.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: otherJob.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-job',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongJob, 'approval-wrong-job')
    ).rejects.toMatchObject({ status: 422, code: 'JOB_MISMATCH' });
  });

  it('rejects a model approver both at validation and in the escrow policy check', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const modelApproval = makeApprovalInput(
      {
        approvalId: 'apr-model-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-model-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(
        fixture.requester,
        job.jobId,
        { ...modelApproval, approver_kind: 'model' },
        'approval-model'
      )
    ).rejects.toMatchObject({ status: 422, code: 'MODEL_APPROVAL_FORBIDDEN' });

    const policy = (await fixture.wallet.getPolicy(REQUESTER_WALLET))!;
    const forged = {
      ...modelApproval,
      approver_kind: 'model' as never,
      binding: {
        action: 'fund' as const,
        job_id: job.jobId,
        milestone_id: null,
        amount_minor: JOB_AMOUNT,
        currency: CURRENCY,
        beneficiary_ids: [WORKER_PRINCIPAL],
        wallet_id: REQUESTER_WALLET,
        terms_digest: job.acceptedTermsDigest,
        policy_revision: rev,
      },
      input_digest: '',
      recorded_at: fixture.clock.now().toISOString(),
      recorded_by: REQUESTER_PRINCIPAL,
      consumed_at: null,
      consumed_by_operation: null,
    };
    const result = verifyApprovalSet({
      approvals: [forged],
      required: 1,
      expected: forged.binding,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(result.ok).toBe(false);
    expect(['MODEL_APPROVAL_FORBIDDEN', 'APPROVAL_BINDING_MISMATCH']).toContain(result.code);
  });
});

describe('dual control and self-approval', () => {
  it('requires two distinct authorized approvers and refuses self-approval by the requester', async () => {
    const fixture = createFixture();
    const rev = await enableDualApproval(fixture);
    expect(rev).toBe(1);
    const job = await setupAcceptedJob(fixture);

    // The requester is not in the approver set: self-approval is refused.
    const selfApproval = makeApprovalInput(
      {
        approvalId: 'apr-self-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-self-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, selfApproval, 'approval-self')
    ).rejects.toMatchObject({ status: 403, code: 'APPROVER_NOT_AUTHORIZED' });

    // One authorized approval is not enough for a quorum of 2.
    const approvalA = makeApprovalInput(
      {
        approvalId: 'apr-a-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_A,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-a-1',
      },
      fixture.keys.approverA.privateKeyPem
    );
    const recordedA = await fixture.service.recordApproval(fixture.approverA, job.jobId, approvalA, 'approval-a');
    expect(recordedA.status).toBe(201);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const oneApproval = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision, approval_ids: [approvalA.approval_id] },
      'fund-one-approval'
    );
    expect(oneApproval.status).toBe(403);
    expect(oneApproval.body).toMatchObject({
      job_state: 'funding-failed',
      operation_status: 'failed',
      reason_code: 'INSUFFICIENT_APPROVALS',
    });
    // No reservation was created and no funds moved.
    const failedView = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(failedView.order.escrow_ref).toBeNull();
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');

    // A second approval from the same approver does not count twice.
    const approvalA2 = makeApprovalInput(
      {
        approvalId: 'apr-a-2',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_A,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-a-2',
      },
      fixture.keys.approverA.privateKeyPem
    );
    const approvalA3 = makeApprovalInput(
      {
        approvalId: 'apr-a-3',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_A,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-a-3',
      },
      fixture.keys.approverA.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.approverA, job.jobId, approvalA2, 'approval-a2');
    await fixture.service.recordApproval(fixture.approverA, job.jobId, approvalA3, 'approval-a3');
    const duplicateApprover = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: failedView.order.revision, approval_ids: [approvalA2.approval_id, approvalA3.approval_id] },
      'fund-duplicate-approver'
    );
    expect(duplicateApprover.status).toBe(403);
    expect(duplicateApprover.body.reason_code).toBe('INSUFFICIENT_APPROVALS');

    // Two distinct authorized approvers succeed.
    const approvalA4 = makeApprovalInput(
      {
        approvalId: 'apr-a-4',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_A,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-a-4',
      },
      fixture.keys.approverA.privateKeyPem
    );
    const approvalB = makeApprovalInput(
      {
        approvalId: 'apr-b-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: APPROVER_B,
        approverKind: 'human',
        clock: fixture.clock,
        nonce: 'nonce-b-1',
      },
      fixture.keys.approverB.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.approverA, job.jobId, approvalA4, 'approval-a4');
    await fixture.service.recordApproval(fixture.approverB, job.jobId, approvalB, 'approval-b');
    const afterFail = await fixture.service.getJob(fixture.requester, job.jobId);
    const funded = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      {
        expected_revision: afterFail.order.revision,
        approval_ids: [approvalA4.approval_id, approvalB.approval_id],
      },
      'fund-dual-ok'
    );
    expect(funded.status).toBe(200);
    expect(funded.body).toMatchObject({ job_state: 'active', funds_state: 'reserved', operation_status: 'succeeded' });
  });

  it('requiredApprovalsFor honors the approval threshold', () => {
    const base: WalletPolicy = {
      walletId: REQUESTER_WALLET,
      ownerPrincipalId: REQUESTER_PRINCIPAL,
      currency: CURRENCY,
      approvalPolicyId: 'apol_ent-helios-aic',
      policyRevision: 1,
      killSwitchActive: false,
      perTransactionLimitMinor: '1000000000',
      dailyLimitMinor: '2500000000',
      dailySpentMinor: '0',
      enforceAllowlist: false,
      allowlistedBeneficiaries: [],
      approverIds: [APPROVER_A, APPROVER_B],
      fundingApprovalsRequired: 2,
      releaseApprovalsRequired: 2,
      approvalThresholdMinor: '50000000',
      allowAutoReleaseOnReviewExpiry: false,
    };
    expect(requiredApprovalsFor('fund', '50000000', base)).toBe(2);
    expect(requiredApprovalsFor('fund', '49999999', base)).toBe(1);
    expect(requiredApprovalsFor('release', '100000000', base)).toBe(2);
    expect(requiredApprovalsFor('fund', '100', { ...base, fundingApprovalsRequired: 0 })).toBe(0);
  });
});

describe('policy changes, expiry, rejection and binding mismatches', () => {
  it('refuses an approval signed before a policy change', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-stale-policy',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-stale-policy',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-stale');
    // Change the wallet policy after the signature was recorded.
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { perTxLimitTusd8: 900 });
    expect(await policyRevision(fixture)).toBe(rev + 1);

    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const funded = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
      'fund-stale-policy'
    );
    expect(funded.status).toBe(403);
    expect(funded.body).toMatchObject({
      job_state: 'funding-failed',
      reason_code: 'APPROVAL_STALE_POLICY',
    });
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');

    // Recording a new approval that binds the old revision is refused up front.
    const staleInput = makeApprovalInput(
      {
        approvalId: 'apr-stale-policy-2',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-stale-policy-2',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, staleInput, 'approval-stale-2')
    ).rejects.toMatchObject({ status: 409, code: 'APPROVAL_STALE_POLICY' });
  });

  it('refuses an expired approval and a rejection approval', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const shortLived = makeApprovalInput(
      {
        approvalId: 'apr-expiring',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        expiresAt: new Date(fixture.clock.now().getTime() + 60 * 60 * 1000).toISOString(),
        nonce: 'nonce-expiring',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, shortLived, 'approval-expiring');
    fixture.clock.advance(2 * 60 * 60 * 1000);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const expired = await fixture.service.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision, approval_ids: [shortLived.approval_id] },
      'fund-expired-approval'
    );
    expect(expired.status).toBe(403);
    expect(expired.body.reason_code).toBe('APPROVAL_EXPIRED');

    const fixture2 = createFixture();
    const job2 = await setupAcceptedJob(fixture2);
    const rev2 = await policyRevision(fixture2);
    const rejection = makeApprovalInput(
      {
        approvalId: 'apr-reject',
        action: 'fund',
        jobId: job2.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job2.acceptedTermsDigest,
        policyRevision: rev2,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        decision: 'reject',
        clock: fixture2.clock,
        nonce: 'nonce-reject',
      },
      fixture2.keys.requester.privateKeyPem
    );
    await fixture2.service.recordApproval(fixture2.requester, job2.jobId, rejection, 'approval-reject');
    const view2 = await fixture2.service.getJob(fixture2.requester, job2.jobId);
    const rejected = await fixture2.service.fundJob(
      fixture2.requester,
      job2.jobId,
      { expected_revision: view2.order.revision, approval_ids: [rejection.approval_id] },
      'fund-rejected'
    );
    expect(rejected.status).toBe(403);
    expect(rejected.body.reason_code).toBe('APPROVAL_REJECTED');
  });

  it('refuses approvals bound to a different amount, beneficiary, milestone or wallet', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const wrongAmount = makeApprovalInput(
      {
        approvalId: 'apr-wrong-amount',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: '99000000',
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-amount',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongAmount, 'approval-wrong-amount')
    ).rejects.toMatchObject({ status: 422, code: 'APPROVAL_BINDING_MISMATCH' });

    const wrongBeneficiary = makeApprovalInput(
      {
        approvalId: 'apr-wrong-beneficiary',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [REQUESTER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-beneficiary',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongBeneficiary, 'approval-wrong-beneficiary')
    ).rejects.toMatchObject({ status: 422, code: 'APPROVAL_BINDING_MISMATCH' });

    const wrongWallet = makeApprovalInput(
      {
        approvalId: 'apr-wrong-wallet',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        walletId: 'ent-veridian-compute',
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-wallet',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongWallet, 'approval-wrong-wallet')
    ).rejects.toMatchObject({ status: 422, code: 'APPROVAL_BINDING_MISMATCH' });

    const wrongTerms = makeApprovalInput(
      {
        approvalId: 'apr-wrong-terms',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.termsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-terms',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongTerms, 'approval-wrong-terms')
    ).rejects.toMatchObject({ status: 422, code: 'APPROVAL_BINDING_MISMATCH' });

    // Release approval must bind the milestone and the exact release amount.
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const wrongMilestone = makeApprovalInput(
      {
        approvalId: 'apr-wrong-milestone',
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-2',
        amountMinor: MS1_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-wrong-milestone',
      },
      fixture.keys.requester.privateKeyPem
    );
    await expect(
      fixture.service.recordApproval(fixture.requester, job.jobId, wrongMilestone, 'approval-wrong-milestone')
    ).rejects.toMatchObject({ status: 409, code: 'ILLEGAL_TRANSITION' });

    // An approval bound to 1M cannot authorize a 40M release.
    const smallApproval = makeApprovalInput(
      {
        approvalId: 'apr-small-release',
        action: 'release',
        jobId: job.jobId,
        milestoneId: 'ms-1',
        amountMinor: '1000000',
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-small-release',
      },
      fixture.keys.requester.privateKeyPem
    );
    const recordedSmall = await fixture.service.recordApproval(
      fixture.requester,
      job.jobId,
      smallApproval,
      'approval-small-release'
    );
    expect(recordedSmall.status).toBe(201);
    const releaseView = await fixture.service.getJob(fixture.requester, job.jobId);
    const mismatched = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      {
        expected_revision: releaseView.order.revision,
        approval_ids: [smallApproval.approval_id],
        amount_minor: MS1_AMOUNT,
      },
      'release-mismatched-approval'
    );
    expect(mismatched.status).toBe(403);
    expect(mismatched.body.reason_code).toBe('APPROVAL_BINDING_MISMATCH');
    expect((await fixture.wallet.getReservation(releaseView.order.escrow_ref!))?.releasedMinor).toBe('0');
  });

  it('consumes approvals on operation creation and refuses a second release with the same approval', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const approvalId = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-once',
      nonce: 'nonce-release-once',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const released = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      { expected_revision: view.order.revision, approval_ids: [approvalId], amount_minor: MS1_AMOUNT },
      'release-once'
    );
    expect(released.status).toBe(200);
    const after = await fixture.service.getJob(fixture.requester, job.jobId);
    const approval = after.approvals.find((a) => a.approval_id === approvalId)!;
    expect(approval.consumed_at).not.toBeNull();
    expect(approval.consumed_by_operation).toBe(released.body.operation_id);

    // The same approval id cannot be recorded twice on a fresh job either.
    const fixture2 = createFixture();
    const job2 = await setupAcceptedJob(fixture2);
    const rev2 = await policyRevision(fixture2);
    const fundApproval = makeApprovalInput(
      {
        approvalId: 'apr-fund-once',
        action: 'fund',
        jobId: job2.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job2.acceptedTermsDigest,
        policyRevision: rev2,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture2.clock,
        nonce: 'nonce-fund-once',
      },
      fixture2.keys.requester.privateKeyPem
    );
    const recorded = await fixture2.service.recordApproval(fixture2.requester, job2.jobId, fundApproval, 'approval-once');
    expect(recorded.status).toBe(201);
    await expect(
      fixture2.service.recordApproval(fixture2.requester, job2.jobId, fundApproval, 'approval-once-again')
    ).rejects.toMatchObject({ status: 409, code: 'DUPLICATE_APPROVAL_ID' });
  });
});
