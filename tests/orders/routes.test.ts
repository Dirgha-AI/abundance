/**
 * HTTP surface for the order protocol: auth, strict JSON, Idempotency-Key,
 * status mapping (200/201/202/400/401/403/404/409/413/422), pagination,
 * public directory without auth, and no private data on public routes.
 */

import { describe, it, expect } from 'vitest';
import { createOrdersRouter } from '../../src/routes/orders.js';
import { walletOperationKey } from '../../src/orders/service.js';
import {
  APPROVER_A,
  APPROVER_B,
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  MS2_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  RESOLVER_PRINCIPAL,
  WORKER_PRINCIPAL,
  createFixture,
  makeApprovalInput,
  makeBidInput,
  makeJobDraft,
  policyRevision,
  signBid,
  type Fixture,
} from './helpers.js';

const TOKENS: Record<string, string> = {
  'requester-token': REQUESTER_PRINCIPAL,
  'worker-token': WORKER_PRINCIPAL,
  'resolver-token': RESOLVER_PRINCIPAL,
  'approver-a-token': APPROVER_A,
  'approver-b-token': APPROVER_B,
};

function makeApp(fixture: Fixture) {
  return createOrdersRouter({
    service: fixture.service,
    authenticate: (c) => {
      const header = c.req.header('authorization');
      if (!header || !header.startsWith('Bearer ')) return null;
      const principalId = TOKENS[header.slice('Bearer '.length)];
      return principalId ? { principalId } : null;
    },
  });
}

interface RequestOptions {
  token?: string;
  body?: unknown;
  rawBody?: string;
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

async function call(
  app: ReturnType<typeof makeApp>,
  method: string,
  path: string,
  options: RequestOptions = {}
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['content-type'] = 'application/json';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  const response = await app.request(path, { method, headers, body });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

describe('authentication, idempotency and strict JSON at the HTTP boundary', () => {
  it('returns 401 without a valid bearer token', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const noToken = await call(app, 'POST', '/api/v1/jobs', { body: makeJobDraft(fixture.clock), idempotencyKey: 'k1' });
    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe('UNAUTHENTICATED');
    const badToken = await call(app, 'GET', '/api/v1/jobs', { token: 'nope' });
    expect(badToken.status).toBe(401);
    const unknownPrincipal = await call(app, 'GET', '/api/v1/jobs', { token: 'requester-token' });
    expect(unknownPrincipal.status).toBe(200);
  });

  it('requires an Idempotency-Key and rejects malformed JSON, duplicate keys and oversized bodies', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const draft = makeJobDraft(fixture.clock);

    const missingKey = await call(app, 'POST', '/api/v1/jobs', { token: 'requester-token', body: draft });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const badKey = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: draft,
      idempotencyKey: 'bad key!',
    });
    expect(badKey.status).toBe(400);
    expect(badKey.body.error.code).toBe('INVALID_IDEMPOTENCY_KEY');

    const malformed = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      rawBody: '{"broken":',
      idempotencyKey: 'k-malformed',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('INVALID_JSON');

    const duplicateKeys = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      rawBody: '{"a":1,"a":2}',
      idempotencyKey: 'k-duplicate',
    });
    expect(duplicateKeys.status).toBe(400);
    expect(duplicateKeys.body.error.code).toBe('INVALID_JSON');

    const nonObject = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      rawBody: '[1,2,3]',
      idempotencyKey: 'k-array',
    });
    expect(nonObject.status).toBe(422);
    expect(nonObject.body.error.code).toBe('INVALID_TYPE');

    const tooLarge = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      rawBody: JSON.stringify({ padding: 'x'.repeat(300 * 1024) }),
      idempotencyKey: 'k-large',
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    const emptyBody = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      rawBody: '',
      idempotencyKey: 'k-empty',
    });
    expect(emptyBody.status).toBe(400);
    expect(emptyBody.body.error.code).toBe('INVALID_JSON');
  });

  it('replays an idempotent request and refuses key reuse with a different payload', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const draft = makeJobDraft(fixture.clock);
    const first = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: draft,
      idempotencyKey: 'create-http-1',
    });
    expect(first.status).toBe(201);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    const replay = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: draft,
      idempotencyKey: 'create-http-1',
    });
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);

    const changed = makeJobDraft(fixture.clock, { expires_at: '2027-02-01T10:00:00.000Z' });
    const conflict = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: changed,
      idempotencyKey: 'create-http-1',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('full HTTP lifecycle and status mapping', () => {
  it('runs the order lifecycle over HTTP and returns typed envelopes', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const draft = makeJobDraft(fixture.clock);

    const created = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: draft,
      idempotencyKey: 'http-create',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ job_state: 'draft', funds_state: 'unfunded', revision: 1 });
    const jobId = created.body.job_id as string;
    const termsDigest = created.body.terms_digest as string;

    const published = await call(app, 'POST', `/api/v1/jobs/${jobId}/publish`, {
      token: 'requester-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-publish',
    });
    expect(published.status).toBe(200);
    expect(published.body.job_state).toBe('published');

    const bid = signBid(
      makeBidInput({ jobId, jobRevision: 1, termsDigest, clock: fixture.clock, bidId: 'bid-http-1' }),
      fixture.keys.worker.privateKeyPem
    );
    const submitted = await call(app, 'POST', `/api/v1/jobs/${jobId}/bids`, {
      token: 'worker-token',
      body: bid,
      idempotencyKey: 'http-bid',
    });
    expect(submitted.status).toBe(201);
    expect(submitted.body.bid_id).toBe('bid-http-1');

    const accepted = await call(app, 'POST', `/api/v1/jobs/${jobId}/bids/bid-http-1/accept`, {
      token: 'requester-token',
      body: { expected_revision: 2 },
      idempotencyKey: 'http-accept',
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.job_state).toBe('accepted');
    const acceptedTermsDigest = accepted.body.accepted_terms_digest as string;

    const rev = await policyRevision(fixture);
    const fundApproval = makeApprovalInput(
      {
        approvalId: 'apr-http-fund',
        action: 'fund',
        jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-http-fund',
      },
      fixture.keys.requester.privateKeyPem
    );
    const approvalRes = await call(app, 'POST', `/api/v1/jobs/${jobId}/approvals`, {
      token: 'requester-token',
      body: fundApproval,
      idempotencyKey: 'http-approval-fund',
    });
    expect(approvalRes.status).toBe(201);

    const funded = await call(app, 'POST', `/api/v1/jobs/${jobId}/fund`, {
      token: 'requester-token',
      body: { expected_revision: 3, approval_ids: [fundApproval.approval_id] },
      idempotencyKey: 'http-fund',
    });
    expect(funded.status).toBe(200);
    expect(funded.body).toMatchObject({ job_state: 'active', funds_state: 'reserved', operation_status: 'succeeded' });
    const operationId = funded.body.operation_id as string;

    const operation = await call(app, 'GET', `/api/v1/operations/${operationId}`, { token: 'requester-token' });
    expect(operation.status).toBe(200);
    expect(operation.body).toMatchObject({ operation_id: operationId, kind: 'fund', status: 'succeeded' });

    const delivered = await call(app, 'POST', `/api/v1/jobs/${jobId}/deliveries`, {
      token: 'worker-token',
      body: {
        expected_revision: funded.body.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence-http'],
        evidence_digests: [`sha256:${'a'.repeat(64)}`],
      },
      idempotencyKey: 'http-deliver-1',
    });
    expect(delivered.status).toBe(200);
    expect(delivered.body).toMatchObject({ job_state: 'review', delivery_status: 'submitted' });

    const verified = await call(app, 'POST', `/api/v1/jobs/${jobId}/milestones/ms-1/verify`, {
      token: 'requester-token',
      body: { expected_revision: delivered.body.revision, decision: 'accepted' },
      idempotencyKey: 'http-verify-1',
    });
    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ job_state: 'release-pending', milestone_state: 'verified' });

    const releaseApproval = makeApprovalInput(
      {
        approvalId: 'apr-http-release-1',
        action: 'release',
        jobId,
        milestoneId: 'ms-1',
        amountMinor: MS1_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-http-release-1',
      },
      fixture.keys.requester.privateKeyPem
    );
    const releaseApprovalRes = await call(app, 'POST', `/api/v1/jobs/${jobId}/approvals`, {
      token: 'requester-token',
      body: releaseApproval,
      idempotencyKey: 'http-approval-release-1',
    });
    expect(releaseApprovalRes.status).toBe(201);
    const released = await call(app, 'POST', `/api/v1/jobs/${jobId}/milestones/ms-1/release`, {
      token: 'requester-token',
      body: {
        expected_revision: verified.body.revision,
        approval_ids: [releaseApproval.approval_id],
        amount_minor: MS1_AMOUNT,
      },
      idempotencyKey: 'http-release-1',
    });
    expect(released.status).toBe(200);
    expect(released.body).toMatchObject({
      job_state: 'active',
      funds_state: 'partially-released',
      milestone_state: 'released',
    });

    const receipts = await call(app, 'GET', `/api/v1/jobs/${jobId}/receipts`, { token: 'requester-token' });
    expect(receipts.status).toBe(200);
    expect(receipts.body.schema).toBe('abundance.order-receipt.v1');
    expect(receipts.body.financial.paid).toBe(false);
    expect(receipts.body.execution.deliveries).toHaveLength(1);

    const events = await call(app, 'GET', `/api/v1/jobs/${jobId}/events?after_seq=0`, { token: 'requester-token' });
    expect(events.status).toBe(200);
    expect(events.body.events.length).toBeGreaterThan(5);
    expect(events.body.last_seq).toBe(events.body.events[events.body.events.length - 1].seq);
    const afterSeq = events.body.last_seq as number;
    const noNewEvents = await call(app, 'GET', `/api/v1/jobs/${jobId}/events?after_seq=${afterSeq}`, {
      token: 'requester-token',
    });
    expect(noNewEvents.body.events).toEqual([]);
    expect(noNewEvents.body.last_seq).toBe(afterSeq);

    // Worker sees the job but not the requester's approvals; a non-party gets 403.
    const workerView = await call(app, 'GET', `/api/v1/jobs/${jobId}`, { token: 'worker-token' });
    expect(workerView.status).toBe(200);
    expect(workerView.body.approvals).toEqual([]);
    const outsider = await call(app, 'GET', `/api/v1/jobs/${jobId}`, { token: 'approver-a-token' });
    expect(outsider.status).toBe(403);
    expect(outsider.body.error.code).toBe('FORBIDDEN');
  });

  it('maps stale revisions, illegal transitions, unknown resources and role denials to 409/404/403', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const created = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: makeJobDraft(fixture.clock),
      idempotencyKey: 'http-create-2',
    });
    const jobId = created.body.job_id as string;

    const stale = await call(app, 'POST', `/api/v1/jobs/${jobId}/publish`, {
      token: 'requester-token',
      body: { expected_revision: 99 },
      idempotencyKey: 'http-publish-stale',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('STALE_REVISION');
    expect(stale.body.job_id).toBe(jobId);

    const wrongActor = await call(app, 'POST', `/api/v1/jobs/${jobId}/publish`, {
      token: 'worker-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-publish-worker',
    });
    expect(wrongActor.status).toBe(403);
    expect(wrongActor.body.error.code).toBe('FORBIDDEN');

    const unknownJob = await call(app, 'GET', '/api/v1/jobs/job_missing', { token: 'requester-token' });
    expect(unknownJob.status).toBe(404);
    expect(unknownJob.body.error.code).toBe('JOB_NOT_FOUND');

    const unknownOperation = await call(app, 'GET', '/api/v1/operations/op_missing', { token: 'requester-token' });
    expect(unknownOperation.status).toBe(404);
    expect(unknownOperation.body.error.code).toBe('OPERATION_NOT_FOUND');

    const unknownBid = await call(app, 'POST', `/api/v1/jobs/${jobId}/bids/bid_missing/accept`, {
      token: 'requester-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-accept-missing',
    });
    expect(unknownBid.status).toBe(409);
    expect(unknownBid.body.error.code).toBe('ILLEGAL_TRANSITION');

    const invalidLimit = await call(app, 'GET', '/api/v1/jobs?limit=abc', { token: 'requester-token' });
    expect(invalidLimit.status).toBe(422);
    expect(invalidLimit.body.error.code).toBe('INVALID_LIMIT');

    const invalidCursor = await call(app, 'GET', '/api/v1/jobs?cursor=not-a-cursor', { token: 'requester-token' });
    expect(invalidCursor.status).toBe(422);
    expect(invalidCursor.body.error.code).toBe('INVALID_CURSOR');

    const invalidAfterSeq = await call(app, 'GET', `/api/v1/jobs/${jobId}/events?after_seq=-1`, {
      token: 'requester-token',
    });
    expect(invalidAfterSeq.status).toBe(422);
    expect(invalidAfterSeq.body.error.code).toBe('INVALID_AFTER_SEQ');
  });

  it('returns 202 with an operation handle for a pending rail outcome and settles on reconcile', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const created = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: makeJobDraft(fixture.clock),
      idempotencyKey: 'http-pending-create',
    });
    const jobId = created.body.job_id as string;
    const termsDigest = created.body.terms_digest as string;
    await call(app, 'POST', `/api/v1/jobs/${jobId}/publish`, {
      token: 'requester-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-pending-publish',
    });
    const bid = signBid(
      makeBidInput({ jobId, jobRevision: 1, termsDigest, clock: fixture.clock, bidId: 'bid-http-pending' }),
      fixture.keys.worker.privateKeyPem
    );
    await call(app, 'POST', `/api/v1/jobs/${jobId}/bids`, {
      token: 'worker-token',
      body: bid,
      idempotencyKey: 'http-pending-bid',
    });
    const accepted = await call(app, 'POST', `/api/v1/jobs/${jobId}/bids/bid-http-pending/accept`, {
      token: 'requester-token',
      body: { expected_revision: 2 },
      idempotencyKey: 'http-pending-accept',
    });
    const acceptedTermsDigest = accepted.body.accepted_terms_digest as string;
    const rev = await policyRevision(fixture);
    const fundApproval = makeApprovalInput(
      {
        approvalId: 'apr-http-pending-fund',
        action: 'fund',
        jobId,
        amountMinor: JOB_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-http-pending-fund',
      },
      fixture.keys.requester.privateKeyPem
    );
    await call(app, 'POST', `/api/v1/jobs/${jobId}/approvals`, {
      token: 'requester-token',
      body: fundApproval,
      idempotencyKey: 'http-pending-approval-fund',
    });
    const funded = await call(app, 'POST', `/api/v1/jobs/${jobId}/fund`, {
      token: 'requester-token',
      body: { expected_revision: 3, approval_ids: [fundApproval.approval_id] },
      idempotencyKey: 'http-pending-fund',
    });
    expect(funded.status).toBe(200);
    const delivered = await call(app, 'POST', `/api/v1/jobs/${jobId}/deliveries`, {
      token: 'worker-token',
      body: {
        expected_revision: funded.body.revision,
        milestone_id: 'ms-1',
        evidence_refs: ['ipfs://evidence'],
        evidence_digests: [`sha256:${'a'.repeat(64)}`],
      },
      idempotencyKey: 'http-pending-deliver',
    });
    const verified = await call(app, 'POST', `/api/v1/jobs/${jobId}/milestones/ms-1/verify`, {
      token: 'requester-token',
      body: { expected_revision: delivered.body.revision, decision: 'accepted' },
      idempotencyKey: 'http-pending-verify',
    });
    const releaseApproval = makeApprovalInput(
      {
        approvalId: 'apr-http-pending-release',
        action: 'release',
        jobId,
        milestoneId: 'ms-1',
        amountMinor: MS1_AMOUNT,
        beneficiaryIds: [WORKER_PRINCIPAL],
        termsDigest: acceptedTermsDigest,
        policyRevision: rev,
        approverId: REQUESTER_PRINCIPAL,
        approverKind: 'organization',
        clock: fixture.clock,
        nonce: 'nonce-http-pending-release',
      },
      fixture.keys.requester.privateKeyPem
    );
    await call(app, 'POST', `/api/v1/jobs/${jobId}/approvals`, {
      token: 'requester-token',
      body: releaseApproval,
      idempotencyKey: 'http-pending-approval-release',
    });
    const opKey = walletOperationKey(jobId, 'release', 'ms-1', 'http-pending-release');
    fixture.rail.queue(opKey, { status: 'pending', externalRef: 'rail-http-pending', reason: null });
    const pending = await call(app, 'POST', `/api/v1/jobs/${jobId}/milestones/ms-1/release`, {
      token: 'requester-token',
      body: {
        expected_revision: verified.body.revision,
        approval_ids: [releaseApproval.approval_id],
        amount_minor: MS1_AMOUNT,
      },
      idempotencyKey: 'http-pending-release',
    });
    expect(pending.status).toBe(202);
    expect(pending.body).toMatchObject({
      operation_status: 'pending',
      external_state: 'pending',
      funds_state: 'release-pending',
      job_state: 'release-pending',
    });
    const operationId = pending.body.operation_id as string;

    const reconcilePending = await call(app, 'POST', `/api/v1/jobs/${jobId}/operations/${operationId}/reconcile`, {
      token: 'requester-token',
      body: { expected_revision: pending.body.revision },
      idempotencyKey: 'http-reconcile-1',
    });
    expect(reconcilePending.status).toBe(202);
    expect(reconcilePending.body.operation_status).toBe('pending');

    fixture.rail.setLookup(opKey, { status: 'succeeded', externalRef: 'rail-http-confirmed', reason: null });
    const current = await call(app, 'GET', `/api/v1/jobs/${jobId}`, { token: 'requester-token' });
    const reconciled = await call(app, 'POST', `/api/v1/jobs/${jobId}/operations/${operationId}/reconcile`, {
      token: 'requester-token',
      body: { expected_revision: current.body.order.revision },
      idempotencyKey: 'http-reconcile-2',
    });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body).toMatchObject({
      operation_status: 'succeeded',
      external_state: 'confirmed',
      milestone_state: 'released',
      funds_state: 'partially-released',
    });
  });
});

describe('pagination and the public directory', () => {
  it('paginates private job listings with a cursor', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    for (let i = 0; i < 3; i++) {
      fixture.clock.advance(1000);
      const res = await call(app, 'POST', '/api/v1/jobs', {
        token: 'requester-token',
        body: makeJobDraft(fixture.clock),
        idempotencyKey: `http-page-create-${i}`,
      });
      expect(res.status).toBe(201);
    }
    const page1 = await call(app, 'GET', '/api/v1/jobs?limit=2&role=buyer', { token: 'requester-token' });
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.next_cursor).toBeTruthy();
    const page2 = await call(app, 'GET', `/api/v1/jobs?limit=2&role=buyer&cursor=${page1.body.next_cursor}`, {
      token: 'requester-token',
    });
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.next_cursor).toBeNull();
    const ids = [...page1.body.items, ...page2.body.items].map((j: any) => j.job_id);
    expect(new Set(ids).size).toBe(3);

    const workerList = await call(app, 'GET', '/api/v1/jobs?role=seller', { token: 'worker-token' });
    expect(workerList.status).toBe(200);
    expect(workerList.body.items).toEqual([]);
  });

  it('serves public jobs and public events without auth and never leaks private data', async () => {
    const fixture = createFixture();
    const app = makeApp(fixture);
    const privateDraft = makeJobDraft(fixture.clock);
    const privateCreated = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: privateDraft,
      idempotencyKey: 'http-private-create',
    });
    const privateJobId = privateCreated.body.job_id as string;
    await call(app, 'POST', `/api/v1/jobs/${privateJobId}/publish`, {
      token: 'requester-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-private-publish',
    });

    const publicDraft = makeJobDraft(fixture.clock, {
      discovery: { visibility: 'public', public_summary_ref: 'summary://http-public' },
    });
    const publicCreated = await call(app, 'POST', '/api/v1/jobs', {
      token: 'requester-token',
      body: publicDraft,
      idempotencyKey: 'http-public-create',
    });
    const publicJobId = publicCreated.body.job_id as string;
    const missingSummary = await call(app, 'POST', `/api/v1/jobs/${publicJobId}/publish`, {
      token: 'requester-token',
      body: { expected_revision: 1 },
      idempotencyKey: 'http-public-publish-no-summary',
    });
    expect(missingSummary.status).toBe(422);
    expect(missingSummary.body.error.code).toBe('PUBLIC_SUMMARY_REQUIRED');
    const published = await call(app, 'POST', `/api/v1/jobs/${publicJobId}/publish`, {
      token: 'requester-token',
      body: {
        expected_revision: 1,
        public_summary: { title: 'Public compute job', summary: 'Train a policy on 10k frames.' },
      },
      idempotencyKey: 'http-public-publish',
    });
    expect(published.status).toBe(200);
    const publicId = published.body.public_job_id as string;

    // No auth required for public routes.
    const list = await call(app, 'GET', '/api/v1/public/jobs');
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].public_job_id).toBe(publicId);
    const listText = JSON.stringify(list.body);
    expect(listText).not.toContain(privateJobId);
    expect(listText).not.toContain(publicJobId);
    expect(listText).not.toContain(REQUESTER_PRINCIPAL);
    expect(listText).not.toContain(REQUESTER_WALLET);
    expect(listText).not.toContain(WORKER_PRINCIPAL);

    const filtered = await call(app, 'GET', '/api/v1/public/jobs?kind=compute&jurisdiction=US-DE&party_type=agent');
    expect(filtered.status).toBe(200);
    expect(filtered.body.items).toHaveLength(1);
    const filteredOut = await call(app, 'GET', '/api/v1/public/jobs?kind=logistics');
    expect(filteredOut.body.items).toHaveLength(0);

    const detail = await call(app, 'GET', `/api/v1/public/jobs/${publicId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.title).toBe('Public compute job');
    const missing = await call(app, 'GET', '/api/v1/public/jobs/pub_missing');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('PUBLIC_JOB_NOT_FOUND');

    const publicEvents = await call(app, 'GET', '/api/v1/public/events');
    expect(publicEvents.status).toBe(200);
    expect(publicEvents.body.events.length).toBeGreaterThan(0);
    expect(publicEvents.body.events.every((e: any) => e.type.startsWith('public.'))).toBe(true);
    const publicEventsText = JSON.stringify(publicEvents.body);
    expect(publicEventsText).not.toContain(privateJobId);
    expect(publicEventsText).not.toContain(publicJobId);
    expect(publicEventsText).not.toContain(REQUESTER_PRINCIPAL);
    expect(publicEventsText).not.toContain('bid-');
    const afterSeq = publicEvents.body.last_seq as number;
    const later = await call(app, 'GET', `/api/v1/public/events?after_seq=${afterSeq}`);
    expect(later.body.events).toEqual([]);
  });
});
