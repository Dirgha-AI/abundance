/**
 * Shared fixtures for the orders module tests.
 *
 * Every fixture uses the real AbundanceBankEngine demo state (two funded
 * entities: ent-helios-aic / agt-helios-cfo and ent-veridian-compute /
 * agt-veridian-orchestrator), real Ed25519 keys, and a deterministic clock.
 */

import { AbundanceBankEngine } from '../../src/bank/engine.js';
import {
  generateSigningKeyPair,
  signCanonical,
  type SigningKeyPair,
} from '../../src/orders/canonical.js';
import {
  BankWalletPort,
  SimulatedRail,
  type WalletPort,
} from '../../src/orders/escrow.js';
import {
  approvalSigningPayload,
  bidSigningPayload,
  type ApprovalInput,
  type BidInput,
  type JsonObject,
  type MilestoneTermInput,
} from '../../src/orders/schema.js';
import { OrderService, type Actor } from '../../src/orders/service.js';
import { OrderStore } from '../../src/orders/store.js';

export const REQUESTER_PRINCIPAL = 'agt-helios-cfo';
export const REQUESTER_WALLET = 'ent-helios-aic';
export const REQUESTER_APPROVAL_POLICY = 'apol_ent-helios-aic';
export const WORKER_PRINCIPAL = 'agt-veridian-orchestrator';
export const WORKER_WALLET = 'ent-veridian-compute';
export const RESOLVER_PRINCIPAL = 'resolver-1';
export const APPROVER_A = 'approver-a';
export const APPROVER_B = 'approver-b';
export const CURRENCY = 'tusd8_micro';
export const JOB_AMOUNT = '100000000'; // 100 tUSD8 in micro units
export const MS1_AMOUNT = '40000000';
export const MS2_AMOUNT = '60000000';

export interface TestClock {
  now(): Date;
  advance(ms: number): void;
  set(iso: string): void;
}

export function createClock(startIso = '2026-12-26T10:00:00.000Z'): TestClock {
  let current = new Date(startIso).getTime();
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
    set: (iso: string) => {
      current = new Date(iso).getTime();
    },
  };
}

export function isoPlus(clock: TestClock, ms: number): string {
  return new Date(clock.now().getTime() + ms).toISOString();
}

const DAY = 24 * 60 * 60 * 1000;

export interface Fixture {
  bank: AbundanceBankEngine;
  rail: SimulatedRail;
  wallet: WalletPort;
  store: OrderStore;
  service: OrderService;
  clock: TestClock;
  keys: {
    requester: SigningKeyPair;
    worker: SigningKeyPair;
    resolver: SigningKeyPair;
    approverA: SigningKeyPair;
    approverB: SigningKeyPair;
  };
  requester: Actor;
  worker: Actor;
  resolver: Actor;
  approverA: Actor;
  approverB: Actor;
}

export function createFixture(options: {
  rail?: SimulatedRail;
  wallet?: WalletPort;
  store?: OrderStore;
  bank?: AbundanceBankEngine;
  clock?: TestClock;
} = {}): Fixture {
  const clock = options.clock ?? createClock();
  const bank = options.bank ?? AbundanceBankEngine.withDemoState();
  const rail = options.rail ?? new SimulatedRail('succeeded');
  const wallet = options.wallet ?? new BankWalletPort(bank, rail);
  const clockFn = () => clock.now();
  const store = options.store ?? new OrderStore({ clock: clockFn });
  const service = new OrderService({ store, wallet, clock: clockFn });
  const keys = {
    requester: generateSigningKeyPair(),
    worker: generateSigningKeyPair(),
    resolver: generateSigningKeyPair(),
    approverA: generateSigningKeyPair(),
    approverB: generateSigningKeyPair(),
  };
  service.registerPrincipal({
    principal_id: REQUESTER_PRINCIPAL,
    kind: 'agent',
    public_key_pem: keys.requester.publicKeyPem,
    wallet_id: REQUESTER_WALLET,
  });
  service.registerPrincipal({
    principal_id: WORKER_PRINCIPAL,
    kind: 'agent',
    public_key_pem: keys.worker.publicKeyPem,
    wallet_id: WORKER_WALLET,
  });
  service.registerPrincipal({
    principal_id: RESOLVER_PRINCIPAL,
    kind: 'resolver',
    public_key_pem: keys.resolver.publicKeyPem,
  });
  service.registerPrincipal({
    principal_id: APPROVER_A,
    kind: 'human',
    public_key_pem: keys.approverA.publicKeyPem,
  });
  service.registerPrincipal({
    principal_id: APPROVER_B,
    kind: 'human',
    public_key_pem: keys.approverB.publicKeyPem,
  });
  return {
    bank,
    rail,
    wallet,
    store,
    service,
    clock,
    keys,
    requester: { principalId: REQUESTER_PRINCIPAL },
    worker: { principalId: WORKER_PRINCIPAL },
    resolver: { principalId: RESOLVER_PRINCIPAL },
    approverA: { principalId: APPROVER_A },
    approverB: { principalId: APPROVER_B },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

export function deepMerge<T>(base: T, overrides: unknown): T {
  if (overrides === undefined) return structuredClone(base);
  if (!isPlainObject(base) || !isPlainObject(overrides)) return structuredClone(overrides) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    out[key] = key in out ? deepMerge(out[key], value) : structuredClone(value);
  }
  return out as T;
}

export function makeJobDraft(clock: TestClock, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    expires_at: isoPlus(clock, 30 * DAY),
    requester: {
      principal_id: REQUESTER_PRINCIPAL,
      wallet_id: REQUESTER_WALLET,
      approval_policy_id: REQUESTER_APPROVAL_POLICY,
    },
    worker_constraints: {
      party_types: ['agent'],
      required_capabilities: ['compute'],
      jurisdictions: ['US-DE'],
      max_price: { amount_minor: JOB_AMOUNT, currency: CURRENCY },
    },
    fulfillment: {
      kind: 'compute',
      input_schema: { type: 'object', properties: { dataset: { type: 'string' } } },
      output_schema: { type: 'object', properties: { model: { type: 'string' } } },
      instruction_refs: ['ipfs://bafyinstructions'],
      output_visibility: 'parties',
      delivery_deadline: isoPlus(clock, 10 * DAY),
    },
    milestones: [
      {
        milestone_id: 'ms-1',
        title: 'Milestone 1 — data preparation',
        amount: { amount_minor: MS1_AMOUNT, currency: CURRENCY },
        verification: { method: 'requester' },
        deadline: isoPlus(clock, 5 * DAY),
        review_deadline: isoPlus(clock, 6 * DAY),
      },
      {
        milestone_id: 'ms-2',
        title: 'Milestone 2 — model delivery',
        amount: { amount_minor: MS2_AMOUNT, currency: CURRENCY },
        verification: { method: 'requester' },
        deadline: isoPlus(clock, 9 * DAY),
        review_deadline: isoPlus(clock, 10 * DAY),
      },
    ],
    payment: {
      rail: 'tusd8',
      escrow_policy: 'full-reservation-before-start',
      zero_rake: true,
      platform_fee_minor: '0',
    },
    acceptance: {
      requester_release_required: true,
      review_deadline: isoPlus(clock, 12 * DAY),
      dispute_policy_ref: 'dispute-v1',
      auto_release_on_review_expiry: false,
    },
    discovery: { visibility: 'private' },
  };
  return deepMerge(base, overrides);
}

export interface BidOptions {
  bidId?: string;
  jobId: string;
  jobRevision: number;
  termsDigest: string;
  clock: TestClock;
  amountMinor?: string;
  milestoneAmounts?: [string, string];
  workerPrincipal?: string;
  workerWallet?: string;
  workerPartyType?: 'agent' | 'human' | 'robot' | 'guild' | 'factory';
  allocations?: Array<{
    allocation_id: string;
    beneficiary_id: string;
    beneficiary_type: string;
    role: string;
    wallet_id: string;
    amount: { amount_minor: string; currency: string };
  }>;
  validUntil?: string;
  deliveryDeadline?: string;
}

export function makeBidInput(options: BidOptions): BidInput {
  const amountMinor = options.amountMinor ?? JOB_AMOUNT;
  const [ms1, ms2] = options.milestoneAmounts ?? [MS1_AMOUNT, MS2_AMOUNT];
  const workerPrincipal = options.workerPrincipal ?? WORKER_PRINCIPAL;
  const workerWallet = options.workerWallet ?? WORKER_WALLET;
  const workerPartyType = options.workerPartyType ?? 'agent';
  const allocations = options.allocations ?? [
    {
      allocation_id: 'alloc-worker',
      beneficiary_id: workerPrincipal,
      beneficiary_type: workerPartyType,
      role: 'worker',
      wallet_id: workerWallet,
      amount: { amount_minor: amountMinor, currency: CURRENCY },
    },
  ];
  const milestoneTerms: MilestoneTermInput[] = [
    {
      milestone_id: 'ms-1',
      title: 'Milestone 1 — data preparation',
      amount: { amount_minor: ms1, currency: CURRENCY },
      verification: { method: 'requester' },
      deadline: isoPlus(options.clock, 5 * DAY),
      review_deadline: isoPlus(options.clock, 6 * DAY),
    },
    {
      milestone_id: 'ms-2',
      title: 'Milestone 2 — model delivery',
      amount: { amount_minor: ms2, currency: CURRENCY },
      verification: { method: 'requester' },
      deadline: isoPlus(options.clock, 9 * DAY),
      review_deadline: isoPlus(options.clock, 10 * DAY),
    },
  ];
  return {
    bid_id: options.bidId ?? 'bid-1',
    job_id: options.jobId,
    job_revision: options.jobRevision,
    terms_digest: options.termsDigest,
    worker: {
      principal_id: workerPrincipal,
      party_type: workerPartyType,
      controller_ref: null,
      endpoint_ref: null,
      wallet_id: workerWallet,
    },
    amount: { amount_minor: amountMinor, currency: CURRENCY },
    schedule: { delivery_deadline: options.deliveryDeadline ?? isoPlus(options.clock, 9 * DAY) },
    milestone_terms: milestoneTerms,
    beneficiary_allocations: allocations as BidInput['beneficiary_allocations'],
    credentials: ['cap-compute'],
    validity: { valid_until: options.validUntil ?? isoPlus(options.clock, 7 * DAY) },
    signature: '',
  };
}

export function signBid(input: BidInput, privateKeyPem: string): BidInput {
  const normalized = {
    bid_id: input.bid_id,
    job_id: input.job_id,
    job_revision: input.job_revision,
    terms_digest: input.terms_digest,
    worker: {
      principal_id: input.worker.principal_id,
      party_type: input.worker.party_type,
      controller_ref: input.worker.controller_ref ?? null,
      endpoint_ref: input.worker.endpoint_ref ?? null,
      wallet_id: input.worker.wallet_id,
    },
    amount: {
      amount_minor: String(input.amount.amount_minor),
      currency: input.amount.currency,
    },
    schedule: { delivery_deadline: input.schedule.delivery_deadline },
    milestone_terms: input.milestone_terms.map((m) => ({
      milestone_id: m.milestone_id,
      title: m.title,
      amount: { amount_minor: String(m.amount.amount_minor), currency: m.amount.currency },
      verification: { method: m.verification.method, verifier_id: m.verification.verifier_id ?? null },
      deadline: m.deadline ?? null,
      review_deadline: m.review_deadline ?? null,
      required_evidence_schema: m.required_evidence_schema ?? null,
    })),
    beneficiary_allocations: input.beneficiary_allocations.map((a) => ({
      allocation_id: a.allocation_id,
      beneficiary_id: a.beneficiary_id,
      beneficiary_type: a.beneficiary_type,
      role: a.role,
      wallet_id: a.wallet_id,
      amount: { amount_minor: String(a.amount.amount_minor), currency: a.amount.currency },
    })),
    credentials: [...input.credentials],
    validity: { valid_until: input.validity.valid_until },
  };
  const payload = bidSigningPayload(normalized as never);
  return { ...input, signature: signCanonical(payload, privateKeyPem) };
}

export interface ApprovalOptions {
  approvalId?: string;
  action: ApprovalInput['action'];
  jobId: string;
  milestoneId?: string | null;
  amountMinor: string;
  beneficiaryIds: string[];
  walletId?: string;
  termsDigest: string;
  policyRevision: number;
  approverId: string;
  approverKind?: ApprovalInput['approver_kind'];
  decision?: 'approve' | 'reject';
  nonce?: string;
  issuedAt?: string;
  expiresAt?: string;
  clock: TestClock;
}

export function makeApprovalInput(options: ApprovalOptions, privateKeyPem: string): ApprovalInput {
  const issuedAt = options.issuedAt ?? options.clock.now().toISOString();
  const expiresAt = options.expiresAt ?? isoPlus(options.clock, 60 * 60 * 1000);
  const base = {
    approval_id: options.approvalId ?? `apr-${options.action}-${options.approverId}-${options.nonce ?? '1'}`,
    action: options.action,
    job_id: options.jobId,
    milestone_id: options.milestoneId ?? null,
    amount_minor: options.amountMinor,
    currency: CURRENCY,
    beneficiary_ids: [...options.beneficiaryIds].sort(),
    wallet_id: options.walletId ?? REQUESTER_WALLET,
    terms_digest: options.termsDigest,
    policy_revision: options.policyRevision,
    approver_id: options.approverId,
    approver_kind: options.approverKind ?? 'human',
    decision: options.decision ?? 'approve',
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce: options.nonce ?? `nonce-${options.action}-${options.approverId}-0001`,
  };
  const payload = approvalSigningPayload(base);
  const signature = signCanonical(payload, privateKeyPem);
  return { ...base, signature };
}

export async function policyRevision(fixture: Fixture): Promise<number> {
  const policy = await fixture.wallet.getPolicy(REQUESTER_WALLET);
  if (!policy) throw new Error('requester wallet policy missing');
  return policy.policyRevision;
}

export async function enableDualApproval(fixture: Fixture): Promise<number> {
  await fixture.bank.updateEntityPolicy(REQUESTER_WALLET, {
    approverSet: { members: [APPROVER_A, APPROVER_B], quorum: 2, thresholdMicro: 0 },
  });
  return policyRevision(fixture);
}

let setupCounter = 0;

export interface AcceptedJob {
  jobId: string;
  bidId: string;
  termsDigest: string;
  acceptedTermsDigest: string;
  draft: Record<string, unknown>;
  amountMinor: string;
  milestoneAmounts: [string, string];
}

export async function setupAcceptedJob(
  fixture: Fixture,
  options: {
    draftOverrides?: Record<string, unknown>;
    bidOptions?: Partial<BidOptions>;
    publicSummary?: { title: string; summary: string };
    skipPublish?: boolean;
  } = {}
): Promise<AcceptedJob> {
  const n = ++setupCounter;
  const draft = makeJobDraft(fixture.clock, options.draftOverrides ?? {});
  const created = await fixture.service.createJob(fixture.requester, draft, `create-${n}`);
  const jobId = created.body.job_id as string;
  const termsDigest = created.body.terms_digest as string;
  if (!options.skipPublish) {
    const published = await fixture.service.publishJob(
      fixture.requester,
      jobId,
      {
        expected_revision: created.body.revision,
        public_summary: options.publicSummary ?? null,
      },
      `publish-${n}`
    );
    if (published.status !== 200) throw new Error(`publish failed: ${JSON.stringify(published.body)}`);
  }
  const bidInput = signBid(
    makeBidInput({
      jobId,
      jobRevision: 1,
      termsDigest,
      clock: fixture.clock,
      bidId: `bid-${n}`,
      ...(options.bidOptions ?? {}),
    }),
    fixture.keys.worker.privateKeyPem
  );
  const bid = await fixture.service.submitBid(fixture.worker, jobId, bidInput, `bid-${n}`);
  if (bid.status !== 201) throw new Error(`bid failed: ${JSON.stringify(bid.body)}`);
  const current = await fixture.service.getJob(fixture.requester, jobId);
  const accepted = await fixture.service.acceptBid(
    fixture.requester,
    jobId,
    bidInput.bid_id,
    { expected_revision: current.order.revision },
    `accept-${n}`
  );
  if (accepted.status !== 200) throw new Error(`accept failed: ${JSON.stringify(accepted.body)}`);
  return {
    jobId,
    bidId: bidInput.bid_id,
    termsDigest,
    acceptedTermsDigest: accepted.body.accepted_terms_digest as string,
    draft,
    amountMinor: bidInput.amount.amount_minor as string,
    milestoneAmounts: [
      bidInput.milestone_terms[0].amount.amount_minor as string,
      bidInput.milestone_terms[1].amount.amount_minor as string,
    ],
  };
}

export async function fundAcceptedJob(
  fixture: Fixture,
  job: AcceptedJob,
  options: { idempotencyKey?: string; approvalIds?: string[] } = {}
): Promise<{ operationId: string; reservationRef: string }> {
  const rev = await policyRevision(fixture);
  const approval = makeApprovalInput(
    {
      action: 'fund',
      jobId: job.jobId,
      amountMinor: job.amountMinor,
      beneficiaryIds: [WORKER_PRINCIPAL],
      termsDigest: job.acceptedTermsDigest,
      policyRevision: rev,
      approverId: REQUESTER_PRINCIPAL,
      approverKind: 'organization',
      clock: fixture.clock,
      nonce: `nonce-fund-${job.jobId}`,
    },
    fixture.keys.requester.privateKeyPem
  );
  const recorded = await fixture.service.recordApproval(
    fixture.requester,
    job.jobId,
    approval,
    `approval-fund-${job.jobId}`
  );
  if (recorded.status !== 201) throw new Error(`approval failed: ${JSON.stringify(recorded.body)}`);
  const current = await fixture.service.getJob(fixture.requester, job.jobId);
  const funded = await fixture.service.fundJob(
    fixture.requester,
    job.jobId,
    {
      expected_revision: current.order.revision,
      approval_ids: options.approvalIds ?? [approval.approval_id],
    },
    options.idempotencyKey ?? `fund-${job.jobId}`
  );
  if (funded.status !== 200) throw new Error(`fund failed: ${JSON.stringify(funded.body)}`);
  return {
    operationId: funded.body.operation_id as string,
    reservationRef: funded.body.reservation_ref as string,
  };
}

export async function submitAndVerify(
  fixture: Fixture,
  job: AcceptedJob,
  milestoneId: string,
  options: { idempotencySuffix?: string } = {}
): Promise<{ deliveryId: string; revision: number }> {
  const suffix = options.idempotencySuffix ?? '1';
  const before = await fixture.service.getJob(fixture.worker, job.jobId);
  const delivered = await fixture.service.submitDelivery(
    fixture.worker,
    job.jobId,
    {
      expected_revision: before.order.revision,
      milestone_id: milestoneId,
      evidence_refs: [`ipfs://evidence-${milestoneId}`],
      evidence_digests: [`sha256:${'a'.repeat(64)}`],
      execution_receipt_digest: `sha256:${'b'.repeat(64)}`,
      attestation_refs: ['attestation://run-1'],
    },
    `deliver-${milestoneId}-${suffix}`
  );
  if (delivered.status !== 200) throw new Error(`deliver failed: ${JSON.stringify(delivered.body)}`);
  const afterDeliver = await fixture.service.getJob(fixture.requester, job.jobId);
  const verified = await fixture.service.verifyMilestone(
    fixture.requester,
    job.jobId,
    milestoneId,
    { expected_revision: afterDeliver.order.revision, decision: 'accepted' },
    `verify-${milestoneId}-${suffix}`
  );
  if (verified.status !== 200) throw new Error(`verify failed: ${JSON.stringify(verified.body)}`);
  return { deliveryId: delivered.body.delivery_id as string, revision: verified.body.revision as number };
}

export async function approveRelease(
  fixture: Fixture,
  job: AcceptedJob,
  milestoneId: string,
  amountMinor: string,
  beneficiaryIds: string[],
  options: { approverId?: string; approverKind?: ApprovalInput['approver_kind']; nonce?: string; approvalId?: string; key?: SigningKeyPair } = {}
): Promise<string> {
  const rev = await policyRevision(fixture);
  const approverId = options.approverId ?? REQUESTER_PRINCIPAL;
  const key = options.key ?? fixture.keys.requester;
  const approval = makeApprovalInput(
    {
      approvalId: options.approvalId ?? `apr-release-${milestoneId}-${amountMinor}-${approverId}`,
      action: 'release',
      jobId: job.jobId,
      milestoneId,
      amountMinor,
      beneficiaryIds,
      termsDigest: job.acceptedTermsDigest,
      policyRevision: rev,
      approverId,
      approverKind: options.approverKind ?? 'organization',
      clock: fixture.clock,
      nonce: options.nonce ?? `nonce-release-${milestoneId}-${amountMinor}-${approverId}`,
    },
    key.privateKeyPem
  );
  const actor: Actor = { principalId: approverId };
  const recorded = await fixture.service.recordApproval(
    actor,
    job.jobId,
    approval,
    `approval-${approval.approval_id}`
  );
  if (recorded.status !== 201) throw new Error(`release approval failed: ${JSON.stringify(recorded.body)}`);
  return approval.approval_id;
}

export async function releaseMilestoneFlow(
  fixture: Fixture,
  job: AcceptedJob,
  milestoneId: string,
  options: { amountMinor?: string; beneficiaryIds?: string[]; idempotencyKey?: string } = {}
): Promise<{ operationId: string; status: number; body: Record<string, unknown> }> {
  const amountMinor = options.amountMinor ?? job.milestoneAmounts[milestoneId === 'ms-1' ? 0 : 1];
  const beneficiaryIds = options.beneficiaryIds ?? [WORKER_PRINCIPAL];
  const idempotencyKey = options.idempotencyKey ?? `release-${milestoneId}`;
  const approvalId = await approveRelease(fixture, job, milestoneId, amountMinor, beneficiaryIds, {
    approvalId: `apr-${idempotencyKey}`,
    nonce: `nonce-${idempotencyKey}`,
  });
  const current = await fixture.service.getJob(fixture.requester, job.jobId);
  const released = await fixture.service.releaseMilestone(
    fixture.requester,
    job.jobId,
    milestoneId,
    { expected_revision: current.order.revision, approval_ids: [approvalId], amount_minor: amountMinor },
    idempotencyKey
  );
  return {
    operationId: released.body.operation_id as string,
    status: released.status,
    body: released.body as unknown as Record<string, unknown>,
  };
}

export function jsonBody(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
