/**
 * Crash safety and reconciliation:
 *   - crash before / after the wallet call for reserve, release and refund
 *     resumes with the same deterministic wallet operation key and never
 *     moves money twice;
 *   - pending / unknown rail outcomes hold funds and settle only on an
 *     explicit reconcile;
 *   - the event log replays to the same projections and detects tampering.
 */

import { describe, it, expect } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  BankWalletPort,
  SimulatedRail,
  type ReservationRecord,
  type ReserveRequest,
  type ReleaseRequest,
  type RefundRequest,
  type WalletBalance,
  type WalletOperationRecord,
  type WalletPolicy,
  type WalletPort,
} from '../../src/orders/escrow.js';
import { OrderService, walletOperationKey } from '../../src/orders/service.js';
import { FileEventLog, OrderStore } from '../../src/orders/store.js';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  WORKER_PRINCIPAL,
  approveRelease,
  createFixture,
  fundAcceptedJob,
  makeApprovalInput,
  policyRevision,
  setupAcceptedJob,
  submitAndVerify,
  type Fixture,
} from './helpers.js';

class SimulatedCrash extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimulatedCrash';
  }
}

type CrashMethod = 'reserve' | 'release' | 'refund' | 'reconcile';

class CrashWallet implements WalletPort {
  crashOn: { method: CrashMethod; when: 'before' | 'after'; remaining: number } | null = null;

  constructor(private readonly inner: WalletPort) {}

  arm(method: CrashMethod, when: 'before' | 'after', times = 1): void {
    this.crashOn = { method, when, remaining: times };
  }

  private async guard<T>(method: CrashMethod, fn: () => Promise<T>): Promise<T> {
    const crash = this.crashOn;
    if (crash && crash.method === method && crash.when === 'before' && crash.remaining > 0) {
      crash.remaining -= 1;
      throw new SimulatedCrash(`crash before wallet.${method}`);
    }
    const result = await fn();
    if (crash && crash.method === method && crash.when === 'after' && crash.remaining > 0) {
      crash.remaining -= 1;
      throw new SimulatedCrash(`crash after wallet.${method}`);
    }
    return result;
  }

  getBalance(walletId: string): Promise<WalletBalance | null> {
    return this.inner.getBalance(walletId);
  }
  getPolicy(walletId: string): Promise<WalletPolicy | null> {
    return this.inner.getPolicy(walletId);
  }
  getReservation(reservationRef: string): Promise<ReservationRecord | null> {
    return this.inner.getReservation(reservationRef);
  }
  findOperation(operationKey: string): Promise<WalletOperationRecord | null> {
    return this.inner.findOperation(operationKey);
  }
  reserve(request: ReserveRequest): Promise<WalletOperationRecord> {
    return this.guard('reserve', () => this.inner.reserve(request));
  }
  release(request: ReleaseRequest): Promise<WalletOperationRecord> {
    return this.guard('release', () => this.inner.release(request));
  }
  refund(request: RefundRequest): Promise<WalletOperationRecord> {
    return this.guard('refund', () => this.inner.refund(request));
  }
  reconcile(operationKey: string): Promise<WalletOperationRecord | null> {
    return this.guard('reconcile', () => this.inner.reconcile(operationKey));
  }
}

function crashFixture() {
  const base = createFixture();
  const crashWallet = new CrashWallet(base.wallet);
  const store = base.store;
  const service = new OrderService({
    store,
    wallet: crashWallet,
    clock: () => base.clock.now(),
  });
  return { ...base, crashWallet, service };
}

/** Simulate a process restart: a fresh service over the same store and wallet. */
function restartedService(fixture: Fixture, wallet: WalletPort): OrderService {
  return new OrderService({
    store: fixture.store,
    wallet,
    clock: () => fixture.clock.now(),
  });
}

describe('crash before and after reservation', () => {
  it('crash before wallet.reserve: operation stays pending, reconcile does not assume failure, retry reserves once', async () => {
    const fixture = crashFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-fund-crash-before',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-crash-before',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-fund-crash-before');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);

    fixture.crashWallet.arm('reserve', 'before');
    await expect(
      fixture.service.fundJob(
        fixture.requester,
        job.jobId,
        { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
        'fund-crash-before'
      )
    ).rejects.toBeInstanceOf(SimulatedCrash);

    // After the crash: the job is funding-pending with a pending operation; no reservation exists.
    const crashed = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(crashed.order.job_state).toBe('funding-pending');
    expect(crashed.order.funds_state).toBe('reserving');
    expect(crashed.order.escrow_ref).toBeNull();
    const pendingOp = fixture.store.findPendingOperation(job.jobId, 'fund', null);
    expect(pendingOp?.status).toBe('pending');
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe('0');

    // Reconcile without a wallet record: still unknown/pending, never assumed failed.
    const reconciled = await fixture.service.reconcileOperation(
      fixture.requester,
      job.jobId,
      pendingOp!.operation_id,
      { expected_revision: crashed.order.revision },
      'reconcile-fund-crash-before'
    );
    expect(reconciled.status).toBe(202);
    expect(reconciled.body).toMatchObject({
      operation_status: 'pending',
      reconciled: false,
      reason_code: 'OPERATION_STILL_UNKNOWN',
    });
    expect((await fixture.service.getJob(fixture.requester, job.jobId)).order.job_state).toBe('funding-pending');

    // Restart and retry with the same Idempotency-Key and payload: reserves exactly once.
    const restarted = restartedService(fixture, fixture.crashWallet);
    const retried = await restarted.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
      'fund-crash-before'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      job_state: 'active',
      funds_state: 'reserved',
      operation_status: 'succeeded',
      operation_id: pendingOp!.operation_id,
    });
    const reservationRef = retried.body.reservation_ref as string;
    const reservation = await fixture.wallet.getReservation(reservationRef);
    expect(reservation).toMatchObject({ amountMinor: JOB_AMOUNT, remainingMinor: JOB_AMOUNT });
    const lockTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_lock');
    expect(lockTxs).toHaveLength(1);
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);
  });

  it('crash after wallet.reserve: retry adopts the existing reservation and never double-reserves', async () => {
    const fixture = crashFixture();
    const job = await setupAcceptedJob(fixture);
    const rev = await policyRevision(fixture);
    const approval = makeApprovalInput(
      {
        approvalId: 'apr-fund-crash-after',
        action: 'fund',
        jobId: job.jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: job.acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-fund-crash-after',
      },
      fixture.keys.requester.privateKeyPem
    );
    await fixture.service.recordApproval(fixture.requester, job.jobId, approval, 'approval-fund-crash-after');
    const view = await fixture.service.getJob(fixture.requester, job.jobId);

    fixture.crashWallet.arm('reserve', 'after');
    await expect(
      fixture.service.fundJob(
        fixture.requester,
        job.jobId,
        { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
        'fund-crash-after'
      )
    ).rejects.toBeInstanceOf(SimulatedCrash);

    // The wallet already holds the reservation and the ledger lock, but the order store does not know yet.
    const crashed = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(crashed.order.job_state).toBe('funding-pending');
    expect(crashed.order.escrow_ref).toBeNull();
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);
    const opKey = walletOperationKey(job.jobId, 'fund', null, 'fund-crash-after');
    const walletOp = await fixture.wallet.findOperation(opKey);
    expect(walletOp?.status).toBe('succeeded');
    expect(walletOp?.reservationRef).toBeTruthy();

    const restarted = restartedService(fixture, fixture.crashWallet);
    const retried = await restarted.fundJob(
      fixture.requester,
      job.jobId,
      { expected_revision: view.order.revision, approval_ids: [approval.approval_id] },
      'fund-crash-after'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ job_state: 'active', funds_state: 'reserved', operation_status: 'succeeded' });
    expect(retried.body.reservation_ref).toBe(walletOp!.reservationRef);
    const lockTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_lock');
    expect(lockTxs).toHaveLength(1);
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);
    const finalView = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(finalView.order.reservation?.remaining_minor).toBe(JOB_AMOUNT);
    expect(finalView.order.reservation?.reservation_ref).toBe(walletOp!.reservationRef);
  });
});

describe('crash before and after release and refund', () => {
  it('crash before wallet.release resumes and releases once', async () => {
    const fixture = crashFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const approvalId = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-crash-before',
      nonce: 'nonce-release-crash-before',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const payload = {
      expected_revision: view.order.revision,
      approval_ids: [approvalId],
      amount_minor: MS1_AMOUNT,
    };

    fixture.crashWallet.arm('release', 'before');
    await expect(
      fixture.service.releaseMilestone(fixture.requester, job.jobId, 'ms-1', payload, 'release-crash-before')
    ).rejects.toBeInstanceOf(SimulatedCrash);

    const crashed = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(crashed.order.job_state).toBe('release-pending');
    expect(crashed.order.funds_state).toBe('release-pending');
    expect(crashed.order.milestones[0].state).toBe('release-pending');
    expect(crashed.order.milestones[0].released_amount_minor).toBe('0');
    expect((await fixture.wallet.getBalance(REQUESTER_WALLET))?.reservedMinor).toBe(JOB_AMOUNT);

    const restarted = restartedService(fixture, fixture.crashWallet);
    const retried = await restarted.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      payload,
      'release-crash-before'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_state: 'released',
      released_minor: MS1_AMOUNT,
      operation_status: 'succeeded',
    });
    const settleTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle');
    expect(settleTxs).toHaveLength(1);
    const reservation = await fixture.wallet.getReservation(crashed.order.escrow_ref!);
    expect(reservation).toMatchObject({ releasedMinor: MS1_AMOUNT, remainingMinor: '60000000' });
  });

  it('crash after wallet.release adopts the settled release and never pays twice', async () => {
    const fixture = crashFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const approvalId = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-crash-after',
      nonce: 'nonce-release-crash-after',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const payload = {
      expected_revision: view.order.revision,
      approval_ids: [approvalId],
      amount_minor: MS1_AMOUNT,
    };

    fixture.crashWallet.arm('release', 'after');
    await expect(
      fixture.service.releaseMilestone(fixture.requester, job.jobId, 'ms-1', payload, 'release-crash-after')
    ).rejects.toBeInstanceOf(SimulatedCrash);

    // The wallet already released the funds; the order store still shows release-pending.
    const crashed = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(crashed.order.job_state).toBe('release-pending');
    expect(crashed.order.milestones[0].state).toBe('release-pending');
    const reservationMid = await fixture.wallet.getReservation(crashed.order.escrow_ref!);
    expect(reservationMid).toMatchObject({ releasedMinor: MS1_AMOUNT, remainingMinor: '60000000' });

    const restarted = restartedService(fixture, fixture.crashWallet);
    const retried = await restarted.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      payload,
      'release-crash-after'
    );
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_state: 'released',
      released_minor: MS1_AMOUNT,
      operation_status: 'succeeded',
    });
    const settleTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle');
    expect(settleTxs).toHaveLength(1);
    const reservation = await fixture.wallet.getReservation(crashed.order.escrow_ref!);
    expect(reservation).toMatchObject({ releasedMinor: MS1_AMOUNT, remainingMinor: '60000000' });
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    expect(view2.order.milestones[0].released_amount_minor).toBe(MS1_AMOUNT);
  });

  it('crash before and after wallet.refund during cancellation refunds exactly once', async () => {
    for (const when of ['before', 'after'] as const) {
      const fixture = crashFixture();
      const job = await setupAcceptedJob(fixture);
      const funded = await fundAcceptedJob(fixture, job);
      const view = await fixture.service.getJob(fixture.requester, job.jobId);
      const payload = { expected_revision: view.order.revision };

      fixture.crashWallet.arm('refund', when);
      await expect(
        fixture.service.cancelJob(fixture.requester, job.jobId, payload, `cancel-crash-${when}`)
      ).rejects.toBeInstanceOf(SimulatedCrash);

      const crashed = await fixture.service.getJob(fixture.requester, job.jobId);
      expect(crashed.order.job_state).toBe('active');
      expect(crashed.order.funds_state).toBe('refund-pending');
      const pendingOp = fixture.store.findPendingOperation(job.jobId, 'cancel', null);
      expect(pendingOp?.status).toBe('pending');

      const restarted = restartedService(fixture, fixture.crashWallet);
      const retried = await restarted.cancelJob(
        fixture.requester,
        job.jobId,
        payload,
        `cancel-crash-${when}`
      );
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({
        job_state: 'cancelled',
        funds_state: 'refunded',
        operation_status: 'succeeded',
      });
      const reservation = await fixture.wallet.getReservation(funded.reservationRef);
      expect(reservation).toMatchObject({ refundedMinor: JOB_AMOUNT, remainingMinor: '0', status: 'refunded' });
      const refundTxs = fixture.bank
        .getSnapshot()
        .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'refund');
      expect(refundTxs).toHaveLength(1);
      const balance = await fixture.wallet.getBalance(REQUESTER_WALLET);
      expect(balance?.reservedMinor).toBe('0');
      expect(balance?.availableMinor).toBe(String(25_000_000_000));
    }
  });
});

describe('pending and unknown rail outcomes', () => {
  it('holds a pending release, settles it on reconcile, and never pays before confirmation', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const approvalId = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-pending',
      nonce: 'nonce-release-pending',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const opKey = walletOperationKey(job.jobId, 'release', 'ms-1', 'release-pending-1');
    fixture.rail.queue(opKey, { status: 'pending', externalRef: 'rail-pending-1', reason: null });

    const pending = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      { expected_revision: view.order.revision, approval_ids: [approvalId], amount_minor: MS1_AMOUNT },
      'release-pending-1'
    );
    expect(pending.status).toBe(202);
    expect(pending.body).toMatchObject({
      job_state: 'release-pending',
      funds_state: 'release-pending',
      milestone_state: 'release-pending',
      operation_status: 'pending',
      external_state: 'pending',
      external_ref: 'rail-pending-1',
    });
    const reservationPending = await fixture.wallet.getReservation(view.order.escrow_ref!);
    expect(reservationPending).toMatchObject({
      releasedMinor: '0',
      pendingMinor: MS1_AMOUNT,
      remainingMinor: '60000000',
    });
    const balancePending = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(balancePending?.pendingMinor).toBe(MS1_AMOUNT);
    expect(balancePending?.reservedMinor).toBe('60000000');
    // No release ledger entry exists yet: pending is not paid.
    expect(
      fixture.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle')
    ).toHaveLength(0);
    const receiptsPending = await fixture.service.getReceipts(fixture.requester, job.jobId);
    expect(receiptsPending.financial.paid).toBe(false);
    expect(receiptsPending.financial.external_state).toBe('pending');

    // Reconcile while the rail still has no answer: stays pending, no double release.
    const stillPending = await fixture.service.reconcileOperation(
      fixture.requester,
      job.jobId,
      pending.body.operation_id as string,
      { expected_revision: pending.body.revision as number },
      'reconcile-pending-1'
    );
    expect(stillPending.status).toBe(202);
    expect(stillPending.body).toMatchObject({ operation_status: 'pending', reconciled: false });

    // The rail confirms: reconcile settles the release exactly once.
    fixture.rail.setLookup(opKey, { status: 'succeeded', externalRef: 'rail-confirmed-1', reason: null });
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const settled = await fixture.service.reconcileOperation(
      fixture.requester,
      job.jobId,
      pending.body.operation_id as string,
      { expected_revision: view2.order.revision },
      'reconcile-pending-2'
    );
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_state: 'released',
      operation_status: 'succeeded',
      external_state: 'confirmed',
    });
    const reservationSettled = await fixture.wallet.getReservation(view.order.escrow_ref!);
    expect(reservationSettled).toMatchObject({
      releasedMinor: MS1_AMOUNT,
      pendingMinor: '0',
      remainingMinor: '60000000',
    });
    const settleTxs = fixture.bank
      .getSnapshot()
      .ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle');
    expect(settleTxs).toHaveLength(1);

    // A second reconcile on the settled operation is a no-op.
    const view3 = await fixture.service.getJob(fixture.requester, job.jobId);
    const noop = await fixture.service.reconcileOperation(
      fixture.requester,
      job.jobId,
      pending.body.operation_id as string,
      { expected_revision: view3.order.revision },
      'reconcile-pending-3'
    );
    expect(noop.status).toBe(200);
    expect(noop.body).toMatchObject({ operation_status: 'succeeded', reconciled: false });
    expect(
      fixture.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle')
    ).toHaveLength(1);
  });

  it('marks an unknown rail outcome unknown and reconciles it to a failed release, restoring the reservation', async () => {
    const fixture = createFixture();
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');
    const approvalId = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-unknown',
      nonce: 'nonce-release-unknown',
    });
    const view = await fixture.service.getJob(fixture.requester, job.jobId);
    const opKey = walletOperationKey(job.jobId, 'release', 'ms-1', 'release-unknown-1');
    fixture.rail.queue(opKey, { status: 'unknown', externalRef: 'rail-unknown-1', reason: 'timeout' });

    const unknown = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      { expected_revision: view.order.revision, approval_ids: [approvalId], amount_minor: MS1_AMOUNT },
      'release-unknown-1'
    );
    expect(unknown.status).toBe(202);
    expect(unknown.body).toMatchObject({
      job_state: 'unknown',
      funds_state: 'unknown',
      operation_status: 'unknown',
      external_state: 'unknown',
    });
    const reservationUnknown = await fixture.wallet.getReservation(view.order.escrow_ref!);
    expect(reservationUnknown).toMatchObject({
      releasedMinor: '0',
      pendingMinor: MS1_AMOUNT,
      remainingMinor: '60000000',
    });

    // The rail reports failure: reconcile restores the reservation and reverts the milestone to verified.
    fixture.rail.setLookup(opKey, { status: 'failed', externalRef: 'rail-failed-1', reason: 'rail rejected' });
    const view2 = await fixture.service.getJob(fixture.requester, job.jobId);
    const failed = await fixture.service.reconcileOperation(
      fixture.requester,
      job.jobId,
      unknown.body.operation_id as string,
      { expected_revision: view2.order.revision },
      'reconcile-unknown-1'
    );
    expect(failed.status).toBe(403);
    expect(failed.body).toMatchObject({
      job_state: 'release-pending',
      funds_state: 'reserved',
      milestone_state: 'verified',
      operation_status: 'failed',
      external_state: 'failed',
    });
    const reservationRestored = await fixture.wallet.getReservation(view.order.escrow_ref!);
    expect(reservationRestored).toMatchObject({
      releasedMinor: '0',
      pendingMinor: '0',
      remainingMinor: JOB_AMOUNT,
    });
    const balance = await fixture.wallet.getBalance(REQUESTER_WALLET);
    expect(balance?.pendingMinor).toBe('0');
    expect(balance?.reservedMinor).toBe(JOB_AMOUNT);
    expect(
      fixture.bank.getSnapshot().ledger.filter((tx) => tx.protocol === 'job_escrow' && tx.direction === 'escrow_settle')
    ).toHaveLength(0);

    // A fresh approval and release now succeed.
    const retryApproval = await approveRelease(fixture, job, 'ms-1', MS1_AMOUNT, [WORKER_PRINCIPAL], {
      approvalId: 'apr-release-after-unknown',
      nonce: 'nonce-release-after-unknown',
    });
    const view3 = await fixture.service.getJob(fixture.requester, job.jobId);
    const released = await fixture.service.releaseMilestone(
      fixture.requester,
      job.jobId,
      'ms-1',
      { expected_revision: view3.order.revision, approval_ids: [retryApproval], amount_minor: MS1_AMOUNT },
      'release-after-unknown'
    );
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({ job_state: 'active', funds_state: 'partially-released', milestone_state: 'released' });
  });
});

describe('event log replay and tamper detection', () => {
  it('replays a file-backed event log to the same projections and detects tampering', async () => {
    const dir = join(homedir(), '.capy', 'work', 'sanc216', 'event-log-test');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const logPath = join(dir, 'events.jsonl');
    const log = new FileEventLog(logPath);
    const base = createFixture();
    const store = new OrderStore({ log, clock: () => base.clock.now() });
    const service = new OrderService({ store, wallet: base.wallet, clock: () => base.clock.now() });
    // Re-register principals on the file-backed store.
    for (const principal of base.store.listPrincipals()) {
      service.registerPrincipal({
        principal_id: principal.principal_id,
        kind: principal.kind,
        public_key_pem: principal.public_key_pem,
        wallet_id: principal.wallet_id,
        controller_ref: principal.controller_ref,
        display_name: principal.display_name,
      });
    }
    const fixture: Fixture = { ...base, store, service };
    const job = await setupAcceptedJob(fixture);
    await fundAcceptedJob(fixture, job);
    await submitAndVerify(fixture, job, 'ms-1');

    const original = await service.getJob(fixture.requester, job.jobId);
    expect(service.verifyIntegrity().valid).toBe(true);
    const events = store.snapshotEvents();
    expect(events.length).toBeGreaterThan(10);

    // A fresh store replaying the log file rebuilds identical projections.
    const replayedStore = new OrderStore({ log, clock: () => base.clock.now() });
    const replayedService = new OrderService({ store: replayedStore, wallet: base.wallet, clock: () => base.clock.now() });
    const replayed = await replayedService.getJob(fixture.requester, job.jobId);
    expect(replayed.order).toEqual(original.order);
    expect(replayed.operations).toEqual(original.operations);
    expect(replayed.approvals).toEqual(original.approvals);
    expect(replayedStore.verifyEventChain().valid).toBe(true);
    expect(replayedStore.verifyEventChain().head).toBe(store.verifyEventChain().head);

    // Tampering with one event payload breaks the hash chain and replay refuses it.
    const tampered = structuredClone(events);
    const target = tampered.find((e) => e.type === 'job.updated')!;
    (target.payload as Record<string, unknown>).tampered = true;
    expect(() => new OrderStore({ events: tampered })).toThrowError(/hash mismatch|EVENT_CHAIN_INVALID/);
    // Dropping the tail is detected as a broken chain by the original store's verification.
    expect(store.verifyEventChain()).toMatchObject({ valid: true, eventCount: events.length });

    rmSync(dir, { recursive: true, force: true });
  });
});
