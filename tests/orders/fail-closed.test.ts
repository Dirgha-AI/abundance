/**
 * Funds fail closed: wallet ownership, currency, caps, kill switch, allowlist,
 * unknown beneficiary wallets, zero-rake tampering and reservation mismatches
 * refuse without moving money.
 */

import { describe, it, expect } from 'vitest';
import { OrderEscrow } from '../../src/orders/escrow.js';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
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
  setupAcceptedJob,
  signBid,
  submitAndVerify,
  type Fixture,
} from './helpers.js';

async function attemptFund(fixture: Fixture, jobId: string, acceptedTermsDigest: string, amountMinor: string, key: string) {
  const rev = await policyRevision(fixture);
  const approval = makeApprovalInput(
    {
      approvalId: `apr-${key}`,
      action: 'fund',
      jobId,
      amountMinor,
      beneficiaryIds: [WORKER_PRINCIPAL],
      termsDigest: acceptedTermsDigest,
      policyRevision: rev,
      approverId: REQUESTER_PRINCIPAL,
      approverKind: 'organization',
      clock: fixture.clock,
      nonce: `nonce-${key}`,
    },
    fixture.keys.requester.privateKeyPem
  );
  await fixture.service.recordApproval(fixture.requester, jobId, approval, `approval-${key}`);
  const view = await fixture.service.getJob(fixture.requester, jobId);
  return fixture.service.fundJob(
    fixture.requester,
    jobId,
    { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
    key
  );
}

describe('wallet ownership, currency and policy binding at creation', () => {
  it('refuses a wallet owned by another principal, an unknown wallet, wrong currency and wrong approval policy', async () => {
    const fixture = createFixture();
    // Worker tries to create a job funded from the requester's wallet.
    await expect(
      fixture.service.createJob(
        fixture.worker,
        makeJobDraft(fixture.clock, {
          requester: {
            principal_id: WORKER_PRINCIPAL,
            wallet_id: REQUESTER_WALLET,
            approval_policy_id: 'apol_ent-helios-aic',
          },
        }),
        'create-wrong-owner'
      )
    ).rejects.toMatchObject({ status: 403, code: 'WALLET_NOT_OWNED' });

    await expect(
      fixture.service.createJob(
        fixture.requester,
        makeJobDraft(fixture.clock, {
          requester: {
            principal_id: REQUESTER_PRINCIPAL,
            wallet_id: 'ent-missing',
            approval_policy_id: 'apol_ent-missing',
          },
        }),
        'create-missing-wallet'
      )
    ).rejects.toMatchObject({ status: 422, code: 'WALLET_NOT_FOUND' });

    await expect(
      fixture.service.createJob(
        fixture.requester,
        makeJobDraft(fixture.clock, {
          worker_constraints: { max_price: { amount_minor: JOB_AMOUNT, currency: 'usd_cents' } },
          milestones: [
            {
              milestone_id: 'ms-1',
              title: 'Milestone 1',
              amount: { amount_minor: '40000000', currency: 'usd_cents' },
              verification: { method: 'requester' },
            },
            {
              milestone_id: 'ms-2',
              title: 'Milestone 2',
              amount: { amount_minor: '60000000', currency: 'usd_cents' },
              verification: { method: 'requester' },
            },
          ],
        }),
        'create-wrong-currency'
      )
    ).rejects.toMatchObject({ status: 422, code: 'CURRENCY_MISMATCH' });

    await expect(
      fixture.service.createJob(
        fixture.requester,
        makeJobDraft(fixture.clock, {
          requester: {
            principal_id: REQUESTER_PRINCIPAL,
            wallet_id: REQUESTER_WALLET,
            approval_policy_id: 'apol_wrong',
          },
        }),
        'create-wrong-policy'
      )
    ).rejects.toMatchObject({ status: 422, code: 'APPROVAL_POLICY_MISMATCH' });

    // Another principal cannot create a job on behalf of the requester.
    await expect(
      fixture.service.createJob(fixture.worker, makeJobDraft(fixture.clock), 'create-requester-mismatch')
    ).rejects.toMatchObject({ status: 403, code: 'REQUESTER_MISMATCH' });
  });

  it('refuses an unknown beneficiary wallet at bid time', async () => {
    const fixture = createFixture();
    const draft = makeJobDraft(fixture.clock);
    const created = await fixture.service.createJob(fixture.requester, draft, 'create-1');
    const jobId = created.body.job_id as string;
    await fixture.service.publishJob(fixture.requester, jobId, { expected_revision: 1 }, 'publish-1');
    const bid = signBid(
      makeBidInput({
        jobId,
        jobRevision: 1,
        termsDigest: created.body.terms_digest as string,
        clock: fixture.clock,
        allocations: [
          {
            allocation_id: 'alloc-1',
            beneficiary_id: WORKER_PRINCIPAL,
            beneficiary_type: 'agent',
            role: 'worker',
            wallet_id: 'ent-unknown',
            amount: { amount_minor: JOB_AMOUNT, currency: CURRENCY },
          },
        ],
      }),
      fixture.keys.worker.privateKeyPem
    );
    await expect(fixture.service.submitBid(fixture.worker, jobId, bid, 'bid-unknown-wallet')).rejects.toMatchObject({
      status: 422,
      code: 'UNKNOWN_BENEFICIARY_WALLET',
    });
  });

  it('refuses unknown and unauthenticated actors', async () => {
    const fixture = createFixture();
    await expect(
      fixture.service.createJob({ principalId: 'nobody' }, makeJobDraft(fixture.clock), 'create-nobody')
    ).rejects.toMatchObject({ status: 403, code: 'UNKNOWN_PRINCIPAL' });
    await expect(
      fixture.service.createJob({ principalId: '' }, makeJobDraft(fixture.clock), 'create-empty')
    ).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
  });
});

describe('caps, kill switch and allowlist', () => {
  it('refuses funding above the per-transaction cap', async () => {
    const fixture = createFixture();
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { perTxLimitTusd8: 0.05 });
    const job = await setupAcceptedJob(fixture);
    const failed = await attemptFund(fixture, job.jobId, job.acceptedTermsDigest, job.amountMinor, 'fund-per-tx-cap');
    expect(failed.status).toBe(403);
    expect(failed.body).toMatchObject({
      job_state: 'funding-failed',
      funds_state: 'funding-failed',
      reason_code: 'PER_TX_CAP_EXCEEDED',
      operation_status: 'failed',
    });
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view.order.escrow_ref).toBeNull();
  });

  it('refuses funding above the daily spend cap (including reserved and pending)', async () => {
    const fixture = createFixture();
    // Daily limit 200 tUSD8; 184.5 already spent; a 100 tUSD8 job exceeds it.
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { dailySpendLimitTusd8: 200 });
    const job = await setupAcceptedJob(fixture);
    const failed = await attemptFund(fixture, job.jobId, job.acceptedTermsDigest, job.amountMinor, 'fund-daily-cap');
    expect(failed.status).toBe(403);
    expect(failed.body.reason_code).toBe('DAILY_CAP_EXCEEDED');
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
  });

  it('refuses funding and release while the kill switch is active', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { killSwitchActive: true });
    const failedFund = await attemptFund(fixture, job.jobId, job.acceptedTermsDigest, job.amountMinor, 'fund-kill-switch');
    expect(failedFund.status).toBe(403);
    expect(failedFund.body.reason_code).toBe('KILL_SWITCH_ACTIVE');
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');

    // Fund with the switch off, then engage it before release.
    const fixture2 = createFixture();
    const job2 = await setupAcceptedJob(fixture2);
    const funded = await fundAcceptedJob(fixture2, job2);
    await submitAndVerify(fixture2, job2, 'ms-1');
    await fixture2.bank.updateEntityPolicy(REQUESTER_WALLET, { killSwitchActive: true });
    const approvalId = await approveRelease(fixture2, job2, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-kill-switch',
      nonce: 'nonce-release-kill-switch',
    });
    const view = await fixture2.service.getJob(fixture2.requester, job2.jobId);
    const failedRelease = await fixture2.service.releaseMilestone(
      fixture2.requester,
      job2.jobId,
      'ms-1',
      { expected_revision: view.order.revision, approval_ids: [approvalId], amount_minor: MS1_AMOUNT },
      'release-kill-switch'
    );
    expect(failedRelease.status).toBe(403);
    expect(failedRelease.body).toMatchObject({
      operation_status: 'failed',
      reason_code: 'KILL_SWITCH_ACTIVE',
      milestone_state: 'verified',
      funds_state: 'reserved',
    });
    const reservation = await fixture2.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ releasedMinor: '0', remainingMinor: JOB_AMOUNT });
    expect(
      fixture2.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle')
    ).toHaveLength(0);
  });

  it('refuses funding when a beneficiary wallet is not on the strict allowlist, then allows after allowlisting', async () => {
    const fixture = createFixture();
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { enforceAllowlist: true });
    const job = await setupAcceptedJob(fixture);
    const failed = await attemptFund(fixture, job.jobId, job.acceptedTermsDigest, job.amountMinor, 'fund-allowlist');
    expect(failed.status).toBe(403);
    expect(failed.body.reason_code).toBe('ALLOWLIST_VIOLATION');
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');

    // Allowlist the worker's treasury address and retry with a fresh approval bound to the new policy revision.
    const workerEntity = fixture.bank.getEntity(WORKER_WALLET);
    await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, { addAllowlistPayee: workerEntity.treasuryAddress });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const retried = await attemptFund(
      fixture,
      job.jobId,
      job.acceptedTermsDigest,
      job.amountMinor,
      'fund-allowlist-retry'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ job_state: 'active', funds_state: 'reserved' });
    expect(view.order.job_state).toBe('funding-failed');
  });
});

describe('zero-rake and reservation tampering fail closed in escrow', () => {
  it('refuses a tampered accepted-terms bundle before touching the wallet', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const escrow = new OrderEscrow(fixture.wallet, () => fixture.clock.now());
    const accepted = view.order.accepted_terms!;

    const feeTampered = structuredClone(view.order);
    feeTampered.accepted_terms = {
      ...accepted,
      payment: { ...accepted.payment, platform_fee_minor: '1' },
    };
    const feeOutcome = await escrow.reserve({
      operationKey: 'tamper-fee',
      order: feeTampered,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(feeOutcome.status).toBe('failed');
    expect(feeOutcome.code).toBe('ZERO_RAKE_VIOLATION');

    const roleTampered = structuredClone(view.order);
    roleTampered.accepted_terms = {
      ...accepted,
      beneficiary_allocations: [
        { ...accepted.beneficiary_allocations[0], role: 'platform' as never },
      ],
    };
    const roleOutcome = await escrow.reserve({
      operationKey: 'tamper-role',
      order: roleTampered,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(roleOutcome.status).toBe('failed');
    expect(roleOutcome.code).toBe('PLATFORM_ALLOCATION_FORBIDDEN');

    const sumTampered = structuredClone(view.order);
    sumTampered.accepted_terms = {
      ...accepted,
      beneficiary_allocations: [
        { ...accepted.beneficiary_allocations[0], amount: { amount_minor: '99000000', currency: CURRENCY } },
      ],
    };
    const sumOutcome = await escrow.reserve({
      operationKey: 'tamper-sum',
      order: sumTampered,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(sumOutcome.status).toBe('failed');
    expect(sumOutcome.code).toBe('ALLOCATION_SUM_MISMATCH');

    // Nothing moved: no reservation, no ledger lock.
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
    expect(
      fixture.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_lock')
    ).toHaveLength(0);
  });

  it('refuses a release against a wrong reservation or an over-allocated amount', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const funded = await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const escrow = new OrderEscrow(fixture.wallet, () => fixture.clock.now());
    const milestone = view.order.milestones[0];

    const wrongReservation = structuredClone(view.order);
    wrongReservation.escrow_ref = 'resv_does_not_exist';
    const wrongOutcome = await escrow.releasePreAuthorized({
      operationKey: 'release-wrong-reservation',
      order: wrongReservation,
      milestone,
      amountMinor: MS1_AMOUNT,
    });
    expect(wrongOutcome.status).toBe('failed');
    expect(wrongOutcome.code).toBe('RESERVATION_NOT_FOUND');

    const overOutcome = await escrow.releasePreAuthorized({
      operationKey: 'release-over',
      order: view.order,
      milestone,
      amountMinor: '40000001',
    });
    expect(overOutcome.status).toBe('failed');
    expect(overOutcome.code).toBe('MILESTONE_OVER_ALLOCATED');

    const refundOver = await escrow.refund({
      operationKey: 'refund-over',
      order: view.order,
      milestone,
      amountMinor: '40000001',
    });
    expect(refundOver.status).toBe('failed');
    expect(refundOver.code).toBe('MILESTONE_OVER_ALLOCATED');

    const reservation = await fixture.wallet.getReservation(funded.reservationRef);
    expect(reservation).toMatchObject({ releasedMinor: '0', refundedMinor: '0', remainingMinor: JOB_AMOUNT });
  });

  it('refuses a release whose beneficiary wallet is unknown to the wallet engine', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const escrow = new OrderEscrow(fixture.wallet, () => fixture.clock.now());
    const tampered = structuredClone(view.order);
    tampered.accepted_terms = {
      ...tampered.accepted_terms!,
      beneficiary_allocations: [
        { ...tampered.accepted_terms!.beneficiary_allocations[0], wallet_id: 'ent-unknown' },
      ],
    };
    const outcome = await escrow.releasePreAuthorized({
      operationKey: 'release-unknown-beneficiary',
      order: tampered,
      milestone: tampered.milestones[0],
      amountMinor: MS1_AMOUNT,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.code).toBe('UNKNOWN_BENEFICIARY_WALLET');
    expect((await fixture.wallet.getReservation(view.order.escrow_ref!))?.releasedMinor).toBe('0');
  });
});
