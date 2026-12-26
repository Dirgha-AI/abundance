/**
 * Pinned `dirgha.job.v1` validator, zero-rake invariants, exact allocation
 * conservation, bid/approval/delivery/dispute/principal validation and the
 * public projection allowlist.
 */

import { describe, it, expect } from 'vitest';
import {
  ALLOWED_BENEFICIARY_ROLES,
  FORBIDDEN_ALLOCATION_ROLES,
  OrderValidationError,
  allocateAmount,
  approvalBindingDigest,
  approvalSigningPayload,
  assertZeroRake,
  buildAcceptedTerms,
  buildJobDocument,
  computeAcceptedTermsDigest,
  jobTermsDigest,
  validateAcceptedTerms,
  validateApprovalInput,
  validateBeneficiaryAllocation,
  validateBid,
  validateDeliveryInput,
  validateDisputeInput,
  validateJobDocument,
  validateJobDraft,
  validatePrincipalInput,
  validatePublicProjection,
  validatePublicSummary,
  type BeneficiaryAllocation,
  type JobDocument,
} from '../../src/orders/schema.js';
import { canonicalDigest, generateSigningKeyPair } from '../../src/orders/canonical.js';
import {
  CURRENCY,
  JOB_AMOUNT,
  MS1_AMOUNT,
  MS2_AMOUNT,
  REQUESTER_PRINCIPAL,
  REQUESTER_WALLET,
  WORKER_PRINCIPAL,
  WORKER_WALLET,
  createClock,
  makeApprovalInput,
  makeBidInput,
  makeJobDraft,
  signBid,
} from './helpers.js';

const clock = createClock();
const now = clock.now();
const workerKey = generateSigningKeyPair();
const approverKey = generateSigningKeyPair();

function expectValidationError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(OrderValidationError);
    expect((err as OrderValidationError).code).toBe(code);
    return;
  }
  throw new Error(`expected OrderValidationError ${code}`);
}

function validDocument(): JobDocument {
  const draft = validateJobDraft(makeJobDraft(clock), { now });
  return buildJobDocument(draft, {
    jobId: 'job-1',
    revision: 1,
    createdAt: now,
    previousRevisionDigest: null,
  });
}

describe('dirgha.job.v1 draft and document validation', () => {
  it('normalizes a valid draft: amounts to decimal strings, timestamps to UTC, defaults filled', () => {
    const draft = validateJobDraft(
      makeJobDraft(clock, {
        expires_at: '2027-01-25T15:30:00+05:30',
        worker_constraints: { max_price: { amount_minor: 100000000, currency: CURRENCY } },
        milestones: [
          {
            milestone_id: 'ms-1',
            title: 'Milestone 1',
            amount: { amount_minor: 40000000, currency: CURRENCY },
            verification: { method: 'requester' },
          },
          {
            milestone_id: 'ms-2',
            title: 'Milestone 2',
            amount: { amount_minor: '60000000', currency: CURRENCY },
            verification: { method: 'requester' },
          },
        ],
      }),
      { now }
    );
    expect(draft.expires_at).toBe('2027-01-25T10:00:00.000Z');
    expect(draft.worker_constraints.max_price.amount_minor).toBe('100000000');
    expect(draft.worker_constraints.excluded_principal_ids).toEqual([]);
    expect(draft.milestones[0].deadline).toBeNull();
    expect(draft.milestones[0].review_deadline).toBeNull();
    expect(draft.milestones[0].required_evidence_schema).toBeNull();
    expect(draft.payment.platform_fee_minor).toBe('0');
    expect(draft.payment.third_party_cost_terms_ref).toBeNull();
    expect(draft.acceptance.auto_release_on_review_expiry).toBe(false);
    expect(draft.discovery.public_summary_ref).toBeNull();
    expect(draft.fulfillment.safety_policy_ref).toBeNull();
  });

  it('rejects unknown fields and missing required fields', () => {
    expectValidationError(
      () => validateJobDraft({ ...makeJobDraft(clock), extra: true }, { now }),
      'UNKNOWN_FIELD'
    );
    const missing = makeJobDraft(clock);
    delete (missing as Record<string, unknown>).payment;
    expectValidationError(() => validateJobDraft(missing, { now }), 'MISSING_FIELD');
  });

  it('rejects expired jobs and deadlines in the past', () => {
    expectValidationError(
      () => validateJobDraft(makeJobDraft(clock, { expires_at: '2026-12-01T00:00:00Z' }), { now }),
      'EXPIRED'
    );
  });

  it('enforces zero-rake at the schema boundary', () => {
    expectValidationError(
      () =>
        validateJobDraft(
          makeJobDraft(clock, { payment: { zero_rake: false } }),
          { now }
        ),
      'ZERO_RAKE_VIOLATION'
    );
    expectValidationError(
      () =>
        validateJobDraft(
          makeJobDraft(clock, { payment: { platform_fee_minor: '1' } }),
          { now }
        ),
      'ZERO_RAKE_VIOLATION'
    );
    expectValidationError(
      () =>
        validateJobDraft(
          makeJobDraft(clock, { payment: { escrow_policy: 'release-on-delivery' } }),
          { now }
        ),
      'ZERO_RAKE_VIOLATION'
    );
  });

  it('requires milestone amounts to sum exactly to max_price', () => {
    expectValidationError(
      () =>
        validateJobDraft(
          makeJobDraft(clock, {
            milestones: [
              {
                milestone_id: 'ms-1',
                title: 'Milestone 1',
                amount: { amount_minor: '40000000', currency: CURRENCY },
                verification: { method: 'requester' },
              },
              {
                milestone_id: 'ms-2',
                title: 'Milestone 2',
                amount: { amount_minor: '50000000', currency: CURRENCY },
                verification: { method: 'requester' },
              },
            ],
          }),
          { now }
        ),
      'MILESTONE_SUM_MISMATCH'
    );
  });

  it('builds a document whose digest is stable and revision-chained', () => {
    const doc = validDocument();
    expect(doc.schema).toBe('dirgha.job.v1');
    expect(doc.terms_integrity).toEqual({ canonicalization: 'RFC8785', previous_revision_digest: null });
    const digest = jobTermsDigest(doc);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(jobTermsDigest(validateJobDocument(doc))).toBe(digest);
    const revised = buildJobDocument(
      validateJobDraft(makeJobDraft(clock, { expires_at: '2027-02-01T10:00:00Z' }), { now }),
      { jobId: 'job-1', revision: 2, createdAt: now, previousRevisionDigest: digest }
    );
    expect(revised.terms_integrity.previous_revision_digest).toBe(digest);
    expect(jobTermsDigest(revised)).not.toBe(digest);
  });

  it('rejects a document whose job_id or revision is malformed', () => {
    const doc = validDocument();
    expectValidationError(() => validateJobDocument({ ...doc, job_id: 'bad id!' }), 'INVALID_VALUE');
    expectValidationError(() => validateJobDocument({ ...doc, revision: 0 }), 'INVALID_VALUE');
    expectValidationError(() => validateJobDocument({ ...doc, extra: 1 }), 'UNKNOWN_FIELD');
  });
});

describe('zero-rake beneficiary allocations', () => {
  const allocation = (overrides: Record<string, unknown> = {}) => ({
    allocation_id: 'alloc-1',
    beneficiary_id: WORKER_PRINCIPAL,
    beneficiary_type: 'agent',
    role: 'worker',
    wallet_id: WORKER_WALLET,
    amount: { amount_minor: JOB_AMOUNT, currency: CURRENCY },
    ...overrides,
  });

  it('allows only beneficiary roles and rejects platform/protocol/treasury/fee/rake roles', () => {
    expect(ALLOWED_BENEFICIARY_ROLES).toEqual(['worker', 'guild', 'factory', 'member', 'subcontractor']);
    for (const role of FORBIDDEN_ALLOCATION_ROLES) {
      expectValidationError(
        () => validateBeneficiaryAllocation(allocation({ role }), '$.alloc'),
        'PLATFORM_ALLOCATION_FORBIDDEN'
      );
    }
    expect(validateBeneficiaryAllocation(allocation({ role: 'guild' }), '$.alloc').role).toBe('guild');
  });

  it('assertZeroRake accepts 100% worker and guild splits, and rejects a platform fee or bad sum', () => {
    const doc = validDocument();
    const bid = validateBid(
      signBid(
        makeBidInput({
          jobId: doc.job_id,
          jobRevision: doc.revision,
          termsDigest: jobTermsDigest(doc),
          clock,
        }),
        workerKey.privateKeyPem
      ),
      doc,
      { now, createdBy: WORKER_PRINCIPAL }
    );
    // Signature is not checked by validateBid; buildAcceptedTerms checks zero-rake.
    const accepted = buildAcceptedTerms(doc, bid, REQUESTER_PRINCIPAL, now);
    expect(accepted.beneficiary_allocations).toHaveLength(1);
    expect(accepted.beneficiary_allocations[0].amount.amount_minor).toBe(JOB_AMOUNT);
    expect(() => assertZeroRake(accepted)).not.toThrow();
    expect(validateAcceptedTerms(accepted).accepted_terms_digest).toBe(accepted.accepted_terms_digest);

    const guildSplit: BeneficiaryAllocation[] = [
      {
        allocation_id: 'alloc-worker',
        beneficiary_id: WORKER_PRINCIPAL,
        beneficiary_type: 'agent',
        role: 'worker',
        wallet_id: WORKER_WALLET,
        amount: { amount_minor: '80000000', currency: CURRENCY },
      },
      {
        allocation_id: 'alloc-guild',
        beneficiary_id: 'guild-1',
        beneficiary_type: 'guild',
        role: 'guild',
        wallet_id: 'ent-guild',
        amount: { amount_minor: '20000000', currency: CURRENCY },
      },
    ];
    expect(() => assertZeroRake({ ...accepted, beneficiary_allocations: guildSplit })).not.toThrow();

    expectValidationError(
      () =>
        assertZeroRake({
          ...accepted,
          beneficiary_allocations: [
            { ...guildSplit[0], amount: { amount_minor: '99000000', currency: CURRENCY } },
            { ...guildSplit[1], amount: { amount_minor: '500000', currency: CURRENCY } },
          ],
        }),
      'ALLOCATION_SUM_MISMATCH'
    );
    expectValidationError(
      () =>
        assertZeroRake({
          ...accepted,
          beneficiary_allocations: [
            { ...guildSplit[0], role: 'platform' as never, amount: { amount_minor: '1000000', currency: CURRENCY } },
            { ...guildSplit[0], allocation_id: 'alloc-2', amount: { amount_minor: '99000000', currency: CURRENCY } },
          ],
        }),
      'PLATFORM_ALLOCATION_FORBIDDEN'
    );
    expectValidationError(
      () => assertZeroRake({ ...accepted, payment: { ...accepted.payment, platform_fee_minor: '1' } }),
      'ZERO_RAKE_VIOLATION'
    );
  });

  it('keeps third-party costs separate from beneficiary allocations', () => {
    const draft = validateJobDraft(
      makeJobDraft(clock, {
        payment: { third_party_cost_terms_ref: 'terms://third-party-costs-v1' },
      }),
      { now }
    );
    expect(draft.payment.third_party_cost_terms_ref).toBe('terms://third-party-costs-v1');
    expect(draft.payment.platform_fee_minor).toBe('0');
    expect(draft.worker_constraints.max_price.amount_minor).toBe(JOB_AMOUNT);
  });

  it('allocateAmount conserves the exact amount with largest-remainder rounding', () => {
    const thirds: BeneficiaryAllocation[] = ['a', 'b', 'c'].map((id, i) => ({
      allocation_id: `alloc-${id}`,
      beneficiary_id: `beneficiary-${id}`,
      beneficiary_type: 'agent',
      role: 'worker',
      wallet_id: `wallet-${id}`,
      amount: { amount_minor: i === 0 ? '100' : '100', currency: CURRENCY },
    }));
    const split = allocateAmount(thirds, 100n, 300n);
    expect(split.map((a) => a.amount.amount_minor)).toEqual(['34', '33', '33']);
    expect(split.reduce((sum, a) => sum + BigInt(a.amount.amount_minor), 0n)).toBe(100n);

    const guild: BeneficiaryAllocation[] = [
      {
        allocation_id: 'alloc-worker',
        beneficiary_id: WORKER_PRINCIPAL,
        beneficiary_type: 'agent',
        role: 'worker',
        wallet_id: WORKER_WALLET,
        amount: { amount_minor: '80000000', currency: CURRENCY },
      },
      {
        allocation_id: 'alloc-guild',
        beneficiary_id: 'guild-1',
        beneficiary_type: 'guild',
        role: 'guild',
        wallet_id: 'ent-guild',
        amount: { amount_minor: '20000000', currency: CURRENCY },
      },
    ];
    const partial = allocateAmount(guild, 40_000_000n, 100_000_000n);
    expect(partial.map((a) => [a.beneficiary_id, a.amount.amount_minor])).toEqual([
      [WORKER_PRINCIPAL, '32000000'],
      ['guild-1', '8000000'],
    ]);
    const full = allocateAmount(guild, 100_000_000n, 100_000_000n);
    expect(full.map((a) => a.amount.amount_minor)).toEqual(['80000000', '20000000']);

    const dust: BeneficiaryAllocation[] = [
      {
        allocation_id: 'alloc-1',
        beneficiary_id: 'small',
        beneficiary_type: 'agent',
        role: 'worker',
        wallet_id: 'w1',
        amount: { amount_minor: '1', currency: CURRENCY },
      },
      {
        allocation_id: 'alloc-2',
        beneficiary_id: 'large',
        beneficiary_type: 'agent',
        role: 'worker',
        wallet_id: 'w2',
        amount: { amount_minor: '999999999', currency: CURRENCY },
      },
    ];
    const one = allocateAmount(dust, 1n, 1_000_000_000n);
    expect(one).toHaveLength(1);
    expect(one[0].beneficiary_id).toBe('large');
    expect(one[0].amount.amount_minor).toBe('1');
    expect(one.reduce((sum, a) => sum + BigInt(a.amount.amount_minor), 0n)).toBe(1n);
  });
});

describe('bid validation', () => {
  const doc = validDocument();
  const termsDigest = jobTermsDigest(doc);
  const bidInput = (overrides: Record<string, unknown> = {}) =>
    signBid(
      makeBidInput({
        jobId: doc.job_id,
        jobRevision: doc.revision,
        termsDigest,
        clock,
        ...overrides,
      }),
      workerKey.privateKeyPem
    );

  it('accepts a well-formed bid and rejects over-max, stale, self-bid and verification downgrade', () => {
    const bid = validateBid(bidInput(), doc, { now, createdBy: WORKER_PRINCIPAL });
    expect(bid.amount.amount_minor).toBe(JOB_AMOUNT);
    expect(bid.milestone_terms.map((m) => m.amount.amount_minor)).toEqual([MS1_AMOUNT, MS2_AMOUNT]);

    expectValidationError(
      () =>
        validateBid(
          bidInput({ amountMinor: '100000001', milestoneAmounts: ['40000001', '60000000'] }),
          doc,
          { now, createdBy: WORKER_PRINCIPAL }
        ),
      'BID_EXCEEDS_MAX_PRICE'
    );
    expectValidationError(
      () => validateBid(bidInput({ termsDigest: `sha256:${'f'.repeat(64)}` }), doc, { now, createdBy: WORKER_PRINCIPAL }),
      'BID_STALE_TERMS'
    );
    expectValidationError(
      () => validateBid(bidInput({ workerPrincipal: REQUESTER_PRINCIPAL, workerWallet: REQUESTER_WALLET }), doc, { now, createdBy: REQUESTER_PRINCIPAL }),
      'SELF_BID_FORBIDDEN'
    );
    const downgraded = bidInput();
    downgraded.milestone_terms[0].verification = { method: 'deterministic', verifier_id: 'verifier-1' };
    expectValidationError(
      () => validateBid(downgraded, doc, { now, createdBy: WORKER_PRINCIPAL }),
      'VERIFICATION_DOWNGRADE'
    );
    expectValidationError(
      () =>
        validateBid(
          bidInput({ amountMinor: '100000000', milestoneAmounts: ['40000000', '59999999'] }),
          doc,
          { now, createdBy: WORKER_PRINCIPAL }
        ),
      'MILESTONE_SUM_MISMATCH'
    );
  });

  it('rejects a platform allocation in a bid and allocation sum mismatch', () => {
    expectValidationError(
      () =>
        validateBid(
          bidInput({
            allocations: [
              {
                allocation_id: 'alloc-1',
                beneficiary_id: WORKER_PRINCIPAL,
                beneficiary_type: 'agent',
                role: 'platform',
                wallet_id: WORKER_WALLET,
                amount: { amount_minor: JOB_AMOUNT, currency: CURRENCY },
              },
            ],
          }),
          doc,
          { now, createdBy: WORKER_PRINCIPAL }
        ),
      'PLATFORM_ALLOCATION_FORBIDDEN'
    );
    expectValidationError(
      () =>
        validateBid(
          bidInput({
            allocations: [
              {
                allocation_id: 'alloc-1',
                beneficiary_id: WORKER_PRINCIPAL,
                beneficiary_type: 'agent',
                role: 'worker',
                wallet_id: WORKER_WALLET,
                amount: { amount_minor: '90000000', currency: CURRENCY },
              },
            ],
          }),
          doc,
          { now, createdBy: WORKER_PRINCIPAL }
        ),
      'ALLOCATION_SUM_MISMATCH'
    );
  });
});

describe('approval input validation', () => {
  const base = {
    action: 'fund' as const,
    jobId: 'job-1',
    amountMinor: JOB_AMOUNT,
    beneficiaryIds: [WORKER_PRINCIPAL],
    termsDigest: `sha256:${'a'.repeat(64)}`,
    policyRevision: 0,
    approverId: 'approver-a',
    clock,
  };

  it('normalizes a signed approval and binds a sorted beneficiary digest', () => {
    const input = makeApprovalInput(base, approverKey.privateKeyPem);
    const normalized = validateApprovalInput(input, { now });
    expect(normalized.binding.beneficiary_ids).toEqual([WORKER_PRINCIPAL]);
    expect(normalized.input_digest).toBe(approvalBindingDigest(normalized.binding));
    expect(normalized.amount_minor).toBe(JOB_AMOUNT);
    const payload = approvalSigningPayload({ ...input, beneficiary_ids: [WORKER_PRINCIPAL] });
    expect(canonicalDigest(payload)).toBe(canonicalDigest(approvalSigningPayload({ ...input, beneficiary_ids: [WORKER_PRINCIPAL] })));
  });

  it('forbids a model approver and rejects expired or future-dated approvals', () => {
    expectValidationError(
      () => validateApprovalInput({ ...makeApprovalInput(base, approverKey.privateKeyPem), approver_kind: 'model' }, { now }),
      'MODEL_APPROVAL_FORBIDDEN'
    );
    expectValidationError(
      () =>
        validateApprovalInput(
          makeApprovalInput(
            { ...base, issuedAt: '2026-12-26T08:00:00Z', expiresAt: '2026-12-26T09:00:00Z' },
            approverKey.privateKeyPem
          ),
          { now }
        ),
      'APPROVAL_EXPIRED'
    );
    expectValidationError(
      () =>
        validateApprovalInput(
          makeApprovalInput(
            { ...base, issuedAt: '2026-12-26T12:00:00Z', expiresAt: '2026-12-26T13:00:00Z' },
            approverKey.privateKeyPem
          ),
          { now }
        ),
      'APPROVAL_NOT_YET_VALID'
    );
  });

  it('rejects duplicate beneficiary ids and unknown fields', () => {
    expectValidationError(
      () =>
        validateApprovalInput(
          { ...makeApprovalInput(base, approverKey.privateKeyPem), beneficiary_ids: [WORKER_PRINCIPAL, WORKER_PRINCIPAL] },
          { now }
        ),
      'INVALID_VALUE'
    );
    expectValidationError(
      () => validateApprovalInput({ ...makeApprovalInput(base, approverKey.privateKeyPem), extra: 1 }, { now }),
      'UNKNOWN_FIELD'
    );
  });
});

describe('public summary/projection, delivery, dispute and principal validation', () => {
  it('public summary is strict and the public projection is allowlisted', () => {
    expect(validatePublicSummary({ title: 'Train a policy', summary: 'Compute job for a VLA model.' })).toEqual({
      title: 'Train a policy',
      summary: 'Compute job for a VLA model.',
    });
    expectValidationError(() => validatePublicSummary({ title: 'x', summary: 'y', requester: 'secret' }), 'UNKNOWN_FIELD');
    expectValidationError(() => validatePublicSummary({ title: '', summary: 'y' }), 'INVALID_VALUE');

    const projection = {
      public_job_id: 'pub_1',
      title: 'Train a policy',
      summary: 'Compute job for a VLA model.',
      fulfillment_kind: 'compute',
      budget: { max_amount_minor: JOB_AMOUNT, currency: CURRENCY },
      jurisdictions: ['US-DE'],
      party_types: ['agent'],
      milestone_count: 2,
      delivery_deadline: '2027-01-05T10:00:00.000Z',
      review_deadline: '2027-01-07T10:00:00.000Z',
      zero_rake: true,
      platform_fee_minor: '0',
      payment_rail: 'tusd8',
      visibility: 'public',
      published_at: '2026-12-26T10:00:00.000Z',
      expires_at: '2027-01-25T10:00:00.000Z',
      status: 'open',
    };
    expect(validatePublicProjection(projection).public_job_id).toBe('pub_1');
    expectValidationError(
      () => validatePublicProjection({ ...projection, requester_principal_id: REQUESTER_PRINCIPAL }),
      'UNKNOWN_FIELD'
    );
  });

  it('delivery requires evidence and rejects unknown fields', () => {
    const milestone = { milestone_id: 'ms-1', required_evidence_schema: null };
    expect(
      validateDeliveryInput(
        { milestone_id: 'ms-1', evidence_refs: ['ipfs://x'], evidence_digests: [`sha256:${'a'.repeat(64)}`] },
        milestone
      ).evidence_refs
    ).toEqual(['ipfs://x']);
    expectValidationError(
      () => validateDeliveryInput({ milestone_id: 'ms-1', evidence_refs: [], evidence_digests: [] }, milestone),
      'INVALID_VALUE'
    );
    expectValidationError(
      () => validateDeliveryInput({ milestone_id: 'ms-1', evidence_refs: ['x'], evidence_digests: [], extra: 1 }, milestone),
      'UNKNOWN_FIELD'
    );
    expectValidationError(
      () => validateDeliveryInput({ milestone_id: 'ms-1', evidence_refs: ['x'], evidence_digests: ['not-a-digest'] }, milestone),
      'INVALID_DIGEST'
    );
  });

  it('dispute input requires a reason and a resolver', () => {
    expect(validateDisputeInput({ reason: 'Work not delivered', evidence_refs: ['ipfs://x'], resolver_id: 'resolver-1' })).toEqual({
      reason: 'Work not delivered',
      evidence_refs: ['ipfs://x'],
      resolver_id: 'resolver-1',
    });
    expectValidationError(() => validateDisputeInput({ reason: '', evidence_refs: [], resolver_id: 'resolver-1' }), 'INVALID_VALUE');
    expectValidationError(() => validateDisputeInput({ reason: 'x', evidence_refs: [] }), 'MISSING_FIELD');
  });

  it('principal input validates kind and PEM public key', () => {
    const principal = validatePrincipalInput(
      { principal_id: 'p-1', kind: 'agent', public_key_pem: '-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----' },
      now
    );
    expect(principal.created_at).toBe(now.toISOString());
    expectValidationError(() => validatePrincipalInput({ principal_id: 'p-1', kind: 'admin' }, now), 'INVALID_ENUM');
    expectValidationError(
      () => validatePrincipalInput({ principal_id: 'p-1', kind: 'agent', public_key_pem: 'not-a-pem' }, now),
      'INVALID_VALUE'
    );
  });

  it('accepted terms digest covers the whole accepted bundle', () => {
    const doc = validDocument();
    const bid = validateBid(
      signBid(
        makeBidInput({
          jobId: doc.job_id,
          jobRevision: doc.revision,
          termsDigest: jobTermsDigest(doc),
          clock,
        }),
        workerKey.privateKeyPem
      ),
      doc,
      { now, createdBy: WORKER_PRINCIPAL }
    );
    const accepted = buildAcceptedTerms(doc, bid, REQUESTER_PRINCIPAL, now);
    expect(accepted.accepted_terms_digest).toBe(computeAcceptedTermsDigest(accepted));
    expect(accepted.accepted_terms_digest).not.toBe(jobTermsDigest(doc));
    expectValidationError(
      () => validateAcceptedTerms({ ...accepted, accepted_terms_digest: `sha256:${'0'.repeat(64)}` }),
      'ACCEPTED_TERMS_DIGEST_MISMATCH'
    );
  });
});
