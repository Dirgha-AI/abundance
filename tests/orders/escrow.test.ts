/**
 * Wallet adapter and escrow policy unit tests over the real bank engine:
 * reservation/release/refund idempotency, ledger entries, rail outcomes,
 * policy checks and approval-set verification.
 */

import { describe, it, expect } from 'vitest';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import {
  BankWalletPort,
  OrderEscrow,
  SimulatedRail,
  escrowOutcomeFromOperation,
  verifyApprovalSet,
  type WalletPort,
} from '../../src/orders/escrow.js';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  WORKER_PRINCIPAL,
  WORKER_WALLET,
  createFixture,
  makeApprovalInput,
  policyRevision,
  setupAcceptedJob,
} from './helpers.js';

const BENEFICIARIES = [WORKER_PRINCIPAL];
const BENEFICIARY_WALLETS = [WORKER_WALLET];

function reserveRequest(overrides: Record<string, unknown> = {}) {
  return {
    operationKey: 'op-reserve-1',
    walletId: REQUESTER_WALLET,
    jobId: 'job-wallet-1',
    amountMinor: JOB_AMOUNT,
    currency: CURRENCY,
    beneficiaryIds: BENEFICIARIES,
    beneficiaryWallets: BENEFICIARY_WALLETS,
    ...overrides,
  };
}

function releaseRequest(overrides: Record<string, unknown> = {}) {
  return {
    operationKey: 'op-release-1',
    walletId: REQUESTER_WALLET,
    reservationRef: 'resv_placeholder',
    jobId: 'job-wallet-1',
    milestoneId: 'ms-1',
    amountMinor: MS1_AMOUNT,
    currency: CURRENCY,
    allocations: [
      { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker' as const, amountMinor: MS1_AMOUNT },
    ],
    ...overrides,
  };
}

describe('BankWalletPort reserve', () => {
  it('reserves funds once, moves available to reserved, and records an escrow_lock ledger entry', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const before = await wallet.getBalance(REQUESTER_WALLET);
    const workerBefore = bank.getEntity(WORKER_WALLET).tusd8BalanceMicro;

    const op = await wallet.reserve(reserveRequest());
    expect(op.status).toBe('succeeded');
    expect(op.reservationRef).toMatch(/^resv_/);
    expect(op.transactionRefs).toHaveLength(1);
    const after = await wallet.getBalance(REQUESTER_WALLET);
    expect(BigInt(after!.availableMinor)).toBe(BigInt(before!.availableMinor) - BigInt(JOB_AMOUNT));
    expect(after!.reservedMinor).toBe(JOB_AMOUNT);
    expect(after!.pendingMinor).toBe('0');
    expect(bank.getEntity(WORKER_WALLET).tusd8BalanceMicro).toBe(workerBefore);

    const reservation = await wallet.getReservation(op.reservationRef!);
    expect(reservation).toMatchObject({
      walletId: REQUESTER_WALLET,
      jobId: 'job-wallet-1',
      amountMinor: JOB_AMOUNT,
      releasedMinor: '0',
      refundedMinor: '0',
      pendingMinor: '0',
      remainingMinor: JOB_AMOUNT,
      status: 'reserved',
    });
    const lockTxs = bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_lock');
    expect(lockTxs).toHaveLength(1);
    expect(lockTxs[0]).toMatchObject({ status: 'settled', amountMicro: Number(JOB_AMOUNT) });

    // Same key + same payload returns the same operation and moves nothing.
    const replay = await wallet.reserve(reserveRequest());
    expect(replay.operationKey).toBe(op.operationKey);
    expect(replay.reservationRef).toBe(op.reservationRef);
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);

    // Same key + different payload fails closed.
    const reused = await wallet.reserve(reserveRequest({ amountMinor: '1000' }));
    expect(reused.status).toBe('failed');
    expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);
  });

  it('adopts an existing reservation for the same job on a new key and refuses a conflicting one', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const first = await wallet.reserve(reserveRequest({ operationKey: 'op-reserve-a' }));
    expect(first.status).toBe('succeeded');
    const second = await wallet.reserve(reserveRequest({ operationKey: 'op-reserve-b' }));
    expect(second.status).toBe('succeeded');
    expect(second.reservationRef).toBe(first.reservationRef);
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);
    const conflicting = await wallet.reserve(
      reserveRequest({ operationKey: 'op-reserve-c', amountMinor: '1000' })
    );
    expect(conflicting.status).toBe('failed');
    expect(conflicting.code).toBe('JOB_ALREADY_RESERVED');
  });

  it('fails closed on unknown wallet, wrong currency, unknown beneficiary wallet and bad amounts', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const unknownWallet = await wallet.reserve(reserveRequest({ operationKey: 'k1', walletId: 'ent-missing' }));
    expect(unknownWallet.code).toBe('WALLET_NOT_FOUND');
    const wrongCurrency = await wallet.reserve(reserveRequest({ operationKey: 'k2', currency: 'usd_cents' }));
    expect(wrongCurrency.code).toBe('CURRENCY_MISMATCH');
    const unknownBeneficiary = await wallet.reserve(
      reserveRequest({ operationKey: 'k3', beneficiaryWallets: ['ent-missing'] })
    );
    expect(unknownBeneficiary.code).toBe('UNKNOWN_BENEFICIARY_WALLET');
    const zero = await wallet.reserve(reserveRequest({ operationKey: 'k4', amountMinor: '0' }));
    expect(zero.code).toBe('AMOUNT_OUT_OF_RANGE');
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
  });
});

describe('BankWalletPort release and refund', () => {
  it('releases full and partial amounts to beneficiaries with ledger entries and idempotency', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const reserved = await wallet.reserve(reserveRequest());
    const reservationRef = reserved.reservationRef!;
    const workerBefore = bank.getEntity(WORKER_WALLET).tusd8BalanceMicro;

    const partial = await wallet.release(
      releaseRequest({
        operationKey: 'op-release-partial',
        reservationRef,
        amountMinor: '15000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '15000000' },
        ],
      })
    );
    expect(partial.status).toBe('succeeded');
    expect(bank.getEntity(WORKER_WALLET).tusd8BalanceMicro).toBe(workerBefore + 15_000_000);
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      releasedMinor: '15000000',
      remainingMinor: '85000000',
      status: 'partially-released',
    });

    // Same key + same payload replays without paying twice.
    const replay = await wallet.release(
      releaseRequest({
        operationKey: 'op-release-partial',
        reservationRef,
        amountMinor: '15000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '15000000' },
        ],
      })
    );
    expect(replay.operationKey).toBe(partial.operationKey);
    expect(bank.getEntity(WORKER_WALLET).tusd8BalanceMicro).toBe(workerBefore + 15_000_000);

    // Same key + different payload fails closed.
    const reused = await wallet.release(
      releaseRequest({
        operationKey: 'op-release-partial',
        reservationRef,
        amountMinor: '10000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '10000000' },
        ],
      })
    );
    expect(reused.status).toBe('failed');
    expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED');

    // Release the rest.
    const rest = await wallet.release(
      releaseRequest({
        operationKey: 'op-release-rest',
        reservationRef,
        amountMinor: '85000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '85000000' },
        ],
      })
    );
    expect(rest.status).toBe('succeeded');
    expect(bank.getEntity(WORKER_WALLET).tusd8BalanceMicro).toBe(workerBefore + 100_000_000);
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      releasedMinor: JOB_AMOUNT,
      remainingMinor: '0',
      status: 'released',
    });
    const settleTxs = bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle');
    expect(settleTxs).toHaveLength(2);
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
  });

  it('refuses release with mismatched allocations, platform roles or over-allocation', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const reserved = await wallet.reserve(reserveRequest());
    const reservationRef = reserved.reservationRef!;

    const sumMismatch = await wallet.release(
      releaseRequest({
        operationKey: 'op-bad-sum',
        reservationRef,
        amountMinor: MS1_AMOUNT,
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '39000000' },
        ],
      })
    );
    expect(sumMismatch.status).toBe('failed');
    expect(sumMismatch.code).toBe('ALLOCATION_SUM_MISMATCH');

    const platformRole = await wallet.release(
      releaseRequest({
        operationKey: 'op-platform-role',
        reservationRef,
        amountMinor: MS1_AMOUNT,
        allocations: [
          { beneficiaryId: 'platform', walletId: WORKER_WALLET, role: 'platform' as never, amountMinor: MS1_AMOUNT },
        ],
      })
    );
    expect(platformRole.status).toBe('failed');
    expect(platformRole.code).toBe('PLATFORM_ALLOCATION_FORBIDDEN');

    const over = await wallet.release(
      releaseRequest({
        operationKey: 'op-over',
        reservationRef,
        amountMinor: '100000001',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '100000001' },
        ],
      })
    );
    expect(over.status).toBe('failed');
    expect(over.code).toBe('INSUFFICIENT_RESERVED');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({ releasedMinor: '0', remainingMinor: JOB_AMOUNT });
  });

  it('refunds full and partial amounts to the requester with ledger entries and idempotency', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const wallet = new BankWalletPort(bank, new SimulatedRail());
    const before = await wallet.getBalance(REQUESTER_WALLET);
    const reserved = await wallet.reserve(reserveRequest());
    const reservationRef = reserved.reservationRef!;

    const partial = await wallet.refund({
      operationKey: 'op-refund-partial',
      walletId: REQUESTER_WALLET,
      reservationRef,
      jobId: 'job-wallet-1',
      milestoneId: null,
      amountMinor: '25000000',
      currency: CURRENCY,
    });
    expect(partial.status).toBe('succeeded');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      refundedMinor: '25000000',
      remainingMinor: '75000000',
      status: 'partially-refunded',
    });
    expect((await wallet.getBalance(REQUESTER_WALLET))?.availableMinor).toBe(
      (BigInt(before!.availableMinor) - BigInt(JOB_AMOUNT) + 25_000_000n).toString()
    );

    const replay = await wallet.refund({
      operationKey: 'op-refund-partial',
      walletId: REQUESTER_WALLET,
      reservationRef,
      jobId: 'job-wallet-1',
      milestoneId: null,
      amountMinor: '25000000',
      currency: CURRENCY,
    });
    expect(replay.operationKey).toBe(partial.operationKey);
    expect((await wallet.getReservation(reservationRef))?.refundedMinor).toBe('25000000');

    const rest = await wallet.refund({
      operationKey: 'op-refund-rest',
      walletId: REQUESTER_WALLET,
      reservationRef,
      jobId: 'job-wallet-1',
      milestoneId: null,
      amountMinor: '75000000',
      currency: CURRENCY,
    });
    expect(rest.status).toBe('succeeded');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      refundedMinor: JOB_AMOUNT,
      remainingMinor: '0',
      status: 'refunded',
    });
    expect((await wallet.getBalance(REQUESTER_WALLET))?.availableMinor).toBe(before!.availableMinor);
    expect((await wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
    const refundTxs = bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'refund');
    expect(refundTxs).toHaveLength(2);

    const over = await wallet.refund({
      operationKey: 'op-refund-over',
      walletId: REQUESTER_WALLET,
      reservationRef,
      jobId: 'job-wallet-1',
      milestoneId: null,
      amountMinor: '1',
      currency: CURRENCY,
    });
    expect(over.status).toBe('failed');
    expect(over.code).toBe('INSUFFICIENT_RESERVED');
  });
});

describe('SimulatedRail outcomes and reconcile', () => {
  it('handles failed, pending and unknown rail outcomes without losing funds', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const rail = new SimulatedRail('succeeded');
    const wallet = new BankWalletPort(bank, rail);
    const reserved = await wallet.reserve(reserveRequest());
    const reservationRef = reserved.reservationRef!;

    // Failed rail: release fails, reservation untouched.
    rail.queue('op-rail-failed', { status: 'failed', externalRef: 'rail-f1', reason: 'rail down' });
    const failed = await wallet.release(
      releaseRequest({
        operationKey: 'op-rail-failed',
        reservationRef,
        amountMinor: '10000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '10000000' },
        ],
      })
    );
    expect(failed.status).toBe('failed');
    expect(failed.code).toBe('RAIL_FAILED');
    expect(failed.externalState).toBe('failed');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({ releasedMinor: '0', remainingMinor: JOB_AMOUNT });

    // Pending rail: funds held in pending; reconcile with no lookup keeps them pending.
    rail.queue('op-rail-pending', { status: 'pending', externalRef: 'rail-p1', reason: null });
    const pending = await wallet.release(
      releaseRequest({
        operationKey: 'op-rail-pending',
        reservationRef,
        amountMinor: '10000000',
        allocations: [
          { beneficiaryId: WORKER_PRINCIPAL, walletId: WORKER_WALLET, role: 'worker', amountMinor: '10000000' },
        ],
      })
    );
    expect(pending.status).toBe('pending');
    expect(pending.externalState).toBe('pending');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      releasedMinor: '0',
      pendingMinor: '10000000',
      remainingMinor: '90000000',
    });
    const stillPending = await wallet.reconcile('op-rail-pending');
    expect(stillPending?.status).toBe('pending');

    // Rail confirms: reconcile settles the pending release.
    rail.setLookup('op-rail-pending', { status: 'succeeded', externalRef: 'rail-p1', reason: null });
    const settled = await wallet.reconcile('op-rail-pending');
    expect(settled?.status).toBe('succeeded');
    expect(settled?.externalState).toBe('confirmed');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      releasedMinor: '10000000',
      pendingMinor: '0',
      remainingMinor: '90000000',
    });
    expect((await wallet.getBalance(REQUESTER_WALLET))?.pendingMinor).toBe('0');

    // Unknown rail: held as unknown; reconcile to failed restores the reservation.
    rail.queue('op-rail-unknown', { status: 'unknown', externalRef: 'rail-u1', reason: 'timeout' });
    const unknown = await wallet.refund({
      operationKey: 'op-rail-unknown',
      walletId: REQUESTER_WALLET,
      reservationRef,
      jobId: 'job-wallet-1',
      milestoneId: null,
      amountMinor: '20000000',
      currency: CURRENCY,
    });
    expect(unknown.status).toBe('unknown');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      refundedMinor: '0',
      pendingMinor: '20000000',
      remainingMinor: '70000000',
    });
    rail.setLookup('op-rail-unknown', { status: 'failed', externalRef: 'rail-u1', reason: 'rejected' });
    const restored = await wallet.reconcile('op-rail-unknown');
    expect(restored?.status).toBe('failed');
    expect(await wallet.getReservation(reservationRef)).toMatchObject({
      refundedMinor: '0',
      pendingMinor: '0',
      remainingMinor: '90000000',
    });
    expect((await wallet.getBalance(REQUESTER_WALLET))?.pendingMinor).toBe('0');

    // Reconcile of an unknown operation key returns null.
    expect(await wallet.reconcile('op-never-seen')).toBeNull();
  });
});

describe('OrderEscrow policy checks and approval sets', () => {
  it('refuses reserve when the wallet owner, currency or approval policy does not match', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const escrow = new OrderEscrow(fixture.wallet, () => fixture.clock.now());

    const wrongOwner = structuredClone(view.order);
    wrongOwner.requester = { ...wrongOwner.requester, principal_id: WORKER_PRINCIPAL };
    const ownerOutcome = await escrow.reserve({
      operationKey: 'owner-check',
      order: wrongOwner,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(ownerOutcome.status).toBe('failed');
    expect(ownerOutcome.code).toBe('WALLET_NOT_OWNED');

    const wrongPolicy = structuredClone(view.order);
    wrongPolicy.requester = { ...wrongPolicy.requester, approval_policy_id: 'apol_wrong' };
    const policyOutcome = await escrow.reserve({
      operationKey: 'policy-check',
      order: wrongPolicy,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(policyOutcome.status).toBe('failed');
    expect(policyOutcome.code).toBe('APPROVAL_POLICY_MISMATCH');

    const wrongAmount = await escrow.reserve({
      operationKey: 'amount-check',
      order: view.order,
      amountMinor: '99000000',
      approvals: [],
    });
    expect(wrongAmount.status).toBe('failed');
    expect(wrongAmount.code).toBe('AMOUNT_MISMATCH');

    const noApprovals = await escrow.reserve({
      operationKey: 'approval-check',
      order: view.order,
      amountMinor: job.amountMinor,
      approvals: [],
    });
    expect(noApprovals.status).toBe('failed');
    expect(noApprovals.code).toBe('INSUFFICIENT_APPROVALS');
    expect(noApprovals.checks.some((c) => c.rule === 'Approvals' && !c.passed)).toBe(true);
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');
  });

  it('verifyApprovalSet checks binding, policy revision, expiry, consumption, approver authorization and quorum', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const policy = (await fixture.wallet.getPolicy(REQUESTER_WALLET))!;
    const expected = {
      action: 'fund' as const,
      job_id: job.jobId,
      milestone_id: null,
      amount_minor: job.amountMinor,
      currency: CURRENCY,
      beneficiary_ids: [WORKER_PRINCIPAL],
      wallet_id: REQUESTER_WALLET,
      terms_digest: job.acceptedTermsDigest,
      policy_revision: rev,
    };
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-unit-1',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: job.amountMinor,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-unit-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    const recorded = await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-unit-1');
    expect(recorded.status).toBe(201);
    const decision = (await fixture.service.getJob(fixture.requester, job.jobId)).approvals[0];

    const ok = verifyApprovalSet({
      approvals: [decision],
      required: 1,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(ok).toMatchObject({ ok: true, distinctApprovers: 1 });

    const zeroRequired = verifyApprovalSet({
      approvals: [],
      required: 0,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(zeroRequired.ok).toBe(true);

    const insufficient = verifyApprovalSet({
      approvals: [decision],
      required: 2,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(insufficient).toMatchObject({ ok: false, code: 'INSUFFICIENT_APPROVALS' });

    const wrongBinding = verifyApprovalSet({
      approvals: [decision],
      required: 1,
      expected: { ...expected, amount_minor: '99000000' },
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(wrongBinding).toMatchObject({ ok: false, code: 'APPROVAL_BINDING_MISMATCH' });

    const stalePolicy = verifyApprovalSet({
      approvals: [decision],
      required: 1,
      expected,
      policy: { ...policy, policyRevision: rev + 1 },
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(stalePolicy).toMatchObject({ ok: false, code: 'APPROVAL_STALE_POLICY' });

    const expired = verifyApprovalSet({
      approvals: [decision],
      required: 1,
      expected,
      policy,
      now: new Date(Date.parse(decision.expires_at) + 1000),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(expired).toMatchObject({ ok: false, code: 'APPROVAL_EXPIRED' });

    const consumed = verifyApprovalSet({
      approvals: [{ ...decision, consumed_at: fixture.clock.now().toISOString() }],
      required: 1,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(consumed).toMatchObject({ ok: false, code: 'APPROVAL_REPLAYED' });

    const rejected = verifyApprovalSet({
      approvals: [{ ...decision, decision: 'reject' }],
      required: 1,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(rejected).toMatchObject({ ok: false, code: 'APPROVAL_REJECTED' });

    const unauthorized = verifyApprovalSet({
      approvals: [decision],
      required: 1,
      expected,
      policy: { ...policy, approverIds: ['someone-else'] },
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(unauthorized).toMatchObject({ ok: false, code: 'APPROVER_NOT_AUTHORIZED' });

    const model = verifyApprovalSet({
      approvals: [{ ...decision, approver_kind: 'model' as never }],
      required: 1,
      expected,
      policy,
      now: fixture.clock.now(),
      requesterPrincipalId: REQUESTER_PRINCIPAL,
    });
    expect(model).toMatchObject({ ok: false, code: 'MODEL_APPROVAL_FORBIDDEN' });
  });

  it('escrowOutcomeFromOperation maps wallet operations to typed outcomes', () => {
    const base = {
      operationKey: 'op-map',
      kind: 'release' as const,
      status: 'succeeded' as const,
      walletId: REQUESTER_WALLET,
      jobId: 'job-1',
      milestoneId: 'ms-1',
      reservationRef: 'resv_1',
      amountMinor: MS1_AMOUNT,
      currency: CURRENCY,
      allocations: [],
      transactionRefs: ['tx-1'],
      externalRef: 'rail-1',
      externalState: 'confirmed' as const,
      reason: null,
      code: null,
      balanceAfter: null,
      createdAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z',
    };
    const succeeded = escrowOutcomeFromOperation(base);
    expect(succeeded).toMatchObject({
      status: 'succeeded',
      externalState: 'confirmed',
      transactionRefs: ['tx-1'],
      externalRef: 'rail-1',
    });
    const failed = escrowOutcomeFromOperation({ ...base, status: 'failed', externalState: 'failed', code: 'RAIL_FAILED', reason: 'nope' });
    expect(failed).toMatchObject({ status: 'failed', code: 'RAIL_FAILED', reason: 'nope' });
    const pending = escrowOutcomeFromOperation({ ...base, status: 'pending', externalState: 'pending' });
    expect(pending.status).toBe('pending');
    const unknown = escrowOutcomeFromOperation({ ...base, status: 'unknown', externalState: 'unknown' });
    expect(unknown.status).toBe('unknown');
  });
});
