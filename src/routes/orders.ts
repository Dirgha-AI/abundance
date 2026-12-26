/**
 * Typed HTTP service for the order protocol (`/api/v1/jobs`, `/api/v1/public/jobs`).
 *
 * The route layer is thin: it authenticates the actor principal, parses JSON
 * strictly, requires an Idempotency-Key on every command, and maps service
 * results and typed errors to HTTP status codes:
 *   - 200/201 command success, 202 pending/unknown operation handle,
 *   - 400 missing/invalid Idempotency-Key or malformed JSON,
 *   - 401 unauthenticated, 403 policy/role denial,
 *   - 404 unknown job/bid/milestone/operation,
 *   - 409 stale revision, illegal transition, replay/duplicate, idempotency conflict,
 *   - 413 payload too large, 422 invalid terms/evidence/signature.
 *
 * No secret is logged or embedded in URLs; private responses are `no-store`.
 */

import { Hono, type Context } from 'hono';
import { CanonicalJsonError, parseJsonStrict } from '../orders/canonical.js';
import { MAX_DOCUMENT_BYTES } from '../orders/schema.js';
import {
  OrderError,
  type Actor,
  type CancelJobRequest,
  type FundJobRequest,
  type OpenDisputeRequest,
  type OrderService,
  type ReconcileRequest,
  type RefundMilestoneRequest,
  type ReleaseMilestoneRequest,
  type ResolveDisputeRequest,
  type VerifyMilestoneRequest,
} from '../orders/service.js';
import { OrderStoreError } from '../orders/store.js';

export interface OrdersRouterOptions {
  service: OrderService;
  /**
   * Resolve the authenticated actor principal for a request. The daemon wires
   * this to the existing bank auth service; tests inject a deterministic map.
   * Returning null yields 401.
   */
  authenticate: (c: Context) => Promise<Actor | null> | Actor | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function readJsonBody(c: Context): Promise<unknown> {
  const contentLength = c.req.header('content-length');
  if (contentLength) {
    const size = Number(contentLength);
    if (Number.isFinite(size) && size > MAX_DOCUMENT_BYTES) {
      throw new OrderError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${MAX_DOCUMENT_BYTES} bytes`);
    }
  }
  const text = await c.req.text();
  if (text.length === 0) {
    throw new OrderError(400, 'INVALID_JSON', 'Request body is required');
  }
  try {
    return parseJsonStrict(text, { maxBytes: MAX_DOCUMENT_BYTES });
  } catch (err) {
    if (err instanceof CanonicalJsonError) {
      if (err.code === 'TOO_LARGE') {
        throw new OrderError(413, 'PAYLOAD_TOO_LARGE', err.message);
      }
      throw new OrderError(400, 'INVALID_JSON', err.message);
    }
    throw err;
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new OrderError(422, 'INVALID_BODY', 'Request body must be a JSON object');
  }
  return value;
}

function parseLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/.test(value)) {
    throw new OrderError(422, 'INVALID_LIMIT', 'limit must be a positive integer');
  }
  return Number(value);
}

function parseAfterSeq(value: string | undefined): number {
  if (value === undefined) return 0;
  if (!/^[0-9]+$/.test(value)) {
    throw new OrderError(422, 'INVALID_AFTER_SEQ', 'after_seq must be a non-negative integer');
  }
  return Number(value);
}

function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof OrderError) {
    return c.json(err.toBody(), err.status as 400);
  }
  if (err instanceof CanonicalJsonError) {
    return c.json({ error: { code: err.code, reason: err.message } }, 422);
  }
  if (err instanceof OrderStoreError) {
    return c.json({ error: { code: err.code, reason: err.message } }, 422);
  }
  return c.json({ error: { code: 'INTERNAL_ERROR', reason: 'Internal error' } }, 500);
}

export function createOrdersRouter(options: OrdersRouterOptions): Hono {
  const { service, authenticate } = options;
  const app = new Hono();

  app.use('/api/v1/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
  });

  const requireActor = async (c: Context): Promise<Actor> => {
    const actor = await authenticate(c);
    if (!actor || typeof actor.principalId !== 'string' || actor.principalId.length === 0) {
      throw new OrderError(401, 'UNAUTHENTICATED', 'Authentication is required');
    }
    return actor;
  };

  const idempotencyKey = (c: Context): string => c.req.header('idempotency-key') ?? '';

  const run = async (c: Context, fn: () => Promise<unknown>): Promise<Response> => {
    try {
      const result = await fn();
      if (result && typeof result === 'object' && 'status' in result && 'body' in result) {
        const r = result as { status: number; body: unknown };
        return c.json(r.body, r.status as 200);
      }
      return c.json(result as object, 200);
    } catch (err) {
      return errorResponse(c, err);
    }
  };

  // --- Private order commands ------------------------------------------------

  app.post('/api/v1/jobs', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = await readJsonBody(c);
      return service.createJob(actor, body, idempotencyKey(c));
    })
  );

  app.get('/api/v1/jobs', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const role = c.req.query('role');
      if (role !== undefined && role !== 'buyer' && role !== 'seller' && role !== 'any') {
        throw new OrderError(422, 'INVALID_ROLE', 'role must be buyer, seller or any');
      }
      return service.listJobs(actor, {
        role: role as 'buyer' | 'seller' | 'any' | undefined,
        state: c.req.query('state') as never,
        visibility: c.req.query('visibility') as never,
        limit: parseLimit(c.req.query('limit')),
        cursor: c.req.query('cursor') ?? null,
      });
    })
  );

  app.get('/api/v1/jobs/:jobId', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      return service.getJob(actor, c.req.param('jobId'));
    })
  );

  app.post('/api/v1/jobs/:jobId/revise', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.reviseJob(
        actor,
        c.req.param('jobId'),
        { expected_revision: body.expected_revision as number, terms: body.terms },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/publish', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.publishJob(
        actor,
        c.req.param('jobId'),
        {
          expected_revision: body.expected_revision as number,
          public_summary: body.public_summary as { title: string; summary: string } | null | undefined,
        },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/bids', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = await readJsonBody(c);
      return service.submitBid(actor, c.req.param('jobId'), body, idempotencyKey(c));
    })
  );

  app.post('/api/v1/jobs/:jobId/bids/:bidId/accept', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.acceptBid(
        actor,
        c.req.param('jobId'),
        c.req.param('bidId'),
        { expected_revision: body.expected_revision as number },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/approvals', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = await readJsonBody(c);
      return service.recordApproval(actor, c.req.param('jobId'), body, idempotencyKey(c));
    })
  );

  app.post('/api/v1/jobs/:jobId/fund', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.fundJob(
        actor,
        c.req.param('jobId'),
        {
          expected_revision: body.expected_revision as number,
          approval_ids: body.approval_ids as string[] | undefined,
        } satisfies FundJobRequest,
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/deliveries', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.submitDelivery(
        actor,
        c.req.param('jobId'),
        {
          expected_revision: body.expected_revision as number,
          milestone_id: body.milestone_id as string,
          evidence_refs: body.evidence_refs as string[],
          evidence_digests: body.evidence_digests as string[],
          execution_receipt_digest: body.execution_receipt_digest as string | null | undefined,
          attestation_refs: body.attestation_refs as string[] | undefined,
        },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/milestones/:milestoneId/verify', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.verifyMilestone(
        actor,
        c.req.param('jobId'),
        c.req.param('milestoneId'),
        {
          expected_revision: body.expected_revision as number,
          decision: body.decision as 'accepted' | 'rejected',
          reasons: body.reasons as string | null | undefined,
          evidence_refs: body.evidence_refs as string[] | undefined,
        } satisfies VerifyMilestoneRequest,
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/milestones/:milestoneId/release', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.releaseMilestone(
        actor,
        c.req.param('jobId'),
        c.req.param('milestoneId'),
        {
          expected_revision: body.expected_revision as number,
          approval_ids: body.approval_ids as string[] | undefined,
          amount_minor: body.amount_minor as string | number | undefined,
        } satisfies ReleaseMilestoneRequest,
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/milestones/:milestoneId/refund', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.refundMilestone(
        actor,
        c.req.param('jobId'),
        c.req.param('milestoneId'),
        {
          expected_revision: body.expected_revision as number,
          amount_minor: body.amount_minor as string | number | undefined,
          authorization: body.authorization as RefundMilestoneRequest['authorization'],
        },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/milestones/:milestoneId/dispute', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.openDispute(
        actor,
        c.req.param('jobId'),
        c.req.param('milestoneId'),
        {
          expected_revision: body.expected_revision as number,
          reason: body.reason as string,
          evidence_refs: body.evidence_refs as string[],
          resolver_id: body.resolver_id as string,
        } satisfies OpenDisputeRequest,
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/milestones/:milestoneId/resolve', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.resolveDispute(
        actor,
        c.req.param('jobId'),
        c.req.param('milestoneId'),
        {
          expected_revision: body.expected_revision as number,
          release_minor: body.release_minor as string | number,
          refund_minor: body.refund_minor as string | number,
          rationale_ref: body.rationale_ref as string,
        } satisfies ResolveDisputeRequest,
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/cancel', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.cancelJob(
        actor,
        c.req.param('jobId'),
        {
          expected_revision: body.expected_revision as number,
          authorization: body.authorization as CancelJobRequest['authorization'],
        },
        idempotencyKey(c)
      );
    })
  );

  app.post('/api/v1/jobs/:jobId/operations/:operationId/reconcile', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const body = asObject(await readJsonBody(c));
      return service.reconcileOperation(
        actor,
        c.req.param('jobId'),
        c.req.param('operationId'),
        { expected_revision: body.expected_revision as number } satisfies ReconcileRequest,
        idempotencyKey(c)
      );
    })
  );

  app.get('/api/v1/jobs/:jobId/receipts', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      return service.getReceipts(actor, c.req.param('jobId'));
    })
  );

  app.get('/api/v1/jobs/:jobId/events', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      const events = await service.getEvents(
        actor,
        c.req.param('jobId'),
        parseAfterSeq(c.req.query('after_seq'))
      );
      return { events, last_seq: events.length > 0 ? events[events.length - 1].seq : parseAfterSeq(c.req.query('after_seq')) };
    })
  );

  app.get('/api/v1/operations/:operationId', (c) =>
    run(c, async () => {
      const actor = await requireActor(c);
      return service.getOperation(actor, c.req.param('operationId'));
    })
  );

  // --- Public directory (no private data) ------------------------------------

  app.get('/api/v1/public/jobs', (c) =>
    run(c, async () => {
      return service.listPublicJobs({
        kind: c.req.query('kind'),
        jurisdiction: c.req.query('jurisdiction'),
        party_type: c.req.query('party_type'),
        limit: parseLimit(c.req.query('limit')),
        cursor: c.req.query('cursor') ?? null,
      });
    })
  );

  app.get('/api/v1/public/jobs/:publicJobId', (c) =>
    run(c, async () => {
      const projection = service.getPublicJob(c.req.param('publicJobId'));
      if (!projection) throw new OrderError(404, 'PUBLIC_JOB_NOT_FOUND', 'Public job not found');
      return projection;
    })
  );

  app.get('/api/v1/public/events', (c) =>
    run(c, async () => {
      const afterSeq = parseAfterSeq(c.req.query('after_seq'));
      const events = service.getPublicEvents(afterSeq);
      return { events, last_seq: events.length > 0 ? events[events.length - 1].seq : afterSeq };
    })
  );

  return app;
}
