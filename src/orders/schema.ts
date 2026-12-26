/**
 * Pinned `dirgha.job.v1` validator and order records for Abundance.
 *
 * Abundance owns accepted job records and the money around them; the canonical
 * envelope definition is `dirgha.job.v1` (ARCHITECTURE.md §1.3). This module is
 * the pinned validator for that schema: strict about unknown fields, exact
 * about minor-unit amounts, and fail-closed on zero-rake violations.
 *
 * Money rules enforced here:
 *   - amounts are decimal strings (or safe integers on input) in minor units,
 *     never floating point; normalized to canonical decimal strings;
 *   - `payment.zero_rake` must be true, `platform_fee_minor` must be 0 and
 *     `escrow_policy` must be `full-reservation-before-start`;
 *   - milestone amounts sum to the job maximum price and to the accepted bid;
 *   - beneficiary allocations sum to the accepted amount and may not carry a
 *     platform/protocol/treasury/fee role;
 *   - timestamps are RFC 3339 with an explicit timezone, normalized to UTC.
 */

import {
  canonicalBytes,
  canonicalDigest,
  isDigestRef,
  normalizeTimestamp,
  type JsonObject,
  type JsonValue,
} from './canonical.js';
import type {
  ActorRole,
  BidStatus,
  ExecutionState,
  ExternalState,
  FundsState,
  JobState,
  MilestoneState,
  ObligationStatus,
  OperationStatus,
} from './transitions.js';

export type { JsonObject, JsonValue };

export const JOB_SCHEMA = 'dirgha.job.v1' as const;
export const ORDER_SCHEMA_VERSION = 1;
export const RECEIPT_SCHEMA = 'abundance.order-receipt.v1' as const;

export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_SCHEMA_BYTES = 16 * 1024;
export const MAX_MILESTONES = 64;
export const MAX_ALLOCATIONS = 64;
export const MAX_LIST_ITEMS = 64;
export const MAX_ID_LENGTH = 128;
export const MAX_TEXT_LENGTH = 4096;
export const MAX_TITLE_LENGTH = 512;
export const MAX_AMOUNT_MINOR = 10n ** 18n;
export const MAX_REVISION = 1_000_000;
export const MAX_APPROVALS = 16;
export const MAX_EVIDENCE_REFS = 32;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_PAGE_LIMIT = 25;

export class OrderValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly path?: string
  ) {
    super(message);
    this.name = 'OrderValidationError';
  }
}

function fail(code: string, message: string, path?: string): never {
  throw new OrderValidationError(code, path ? `${path}: ${message}` : message, path);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail('INVALID_TYPE', 'expected an object', path);
  return value as Record<string, unknown>;
}

function assertKnownKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) fail('UNKNOWN_FIELD', `unknown field "${key}"`, path);
  }
}

function requireKeys(obj: Record<string, unknown>, required: readonly string[], path: string): void {
  for (const key of required) {
    if (!(key in obj) || obj[key] === undefined) fail('MISSING_FIELD', `missing field "${key}"`, path);
  }
}

function readString(
  value: unknown,
  path: string,
  opts: { min?: number; max?: number; pattern?: RegExp; trim?: boolean } = {}
): string {
  if (typeof value !== 'string') fail('INVALID_TYPE', 'expected a string', path);
  const s = opts.trim ? (value as string).trim() : (value as string);
  const min = opts.min ?? 1;
  const max = opts.max ?? MAX_TEXT_LENGTH;
  if (s.length < min) fail('INVALID_VALUE', `must be at least ${min} character(s)`, path);
  if (s.length > max) fail('TOO_LARGE', `must be at most ${max} characters`, path);
  if (opts.pattern && !opts.pattern.test(s)) fail('INVALID_VALUE', 'has an invalid format', path);
  return s;
}

function readOptionalString(
  value: unknown,
  path: string,
  opts: { min?: number; max?: number; pattern?: RegExp } = {}
): string | null {
  if (value === undefined || value === null) return null;
  return readString(value, path, opts);
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail('INVALID_TYPE', 'expected a boolean', path);
  return value as boolean;
}

function readInteger(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    fail('INVALID_TYPE', 'expected a safe integer', path);
  }
  const n = value as number;
  if (n < min || n > max) fail('INVALID_VALUE', `must be between ${min} and ${max}`, path);
  return n;
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail('INVALID_ENUM', `expected one of ${allowed.join(', ')}`, path);
  }
  return value as T;
}

function readStringArray(
  value: unknown,
  path: string,
  opts: { min?: number; max?: number; itemMax?: number; pattern?: RegExp } = {}
): string[] {
  if (!Array.isArray(value)) fail('INVALID_TYPE', 'expected an array', path);
  const arr = value as unknown[];
  const min = opts.min ?? 0;
  const max = opts.max ?? MAX_LIST_ITEMS;
  if (arr.length < min) fail('INVALID_VALUE', `must contain at least ${min} item(s)`, path);
  if (arr.length > max) fail('TOO_MANY', `must contain at most ${max} items`, path);
  return arr.map((item, i) =>
    readString(item, `${path}[${i}]`, { max: opts.itemMax ?? 256, pattern: opts.pattern })
  );
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;
const RAIL_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const NONCE_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const JURISDICTION_PATTERN = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

export function normalizeId(value: unknown, path: string): string {
  return readString(value, path, { max: MAX_ID_LENGTH, pattern: ID_PATTERN });
}

export function normalizeCurrency(value: unknown, path: string): string {
  return readString(value, path, { max: 32, pattern: CURRENCY_PATTERN });
}

export function normalizeDigestRef(value: unknown, path: string): string {
  if (typeof value !== 'string' || !isDigestRef(value)) {
    fail('INVALID_DIGEST', 'expected sha256:<64 hex>', path);
  }
  return value as string;
}

export function normalizeSignature(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SIGNATURE_PATTERN.test(value)) {
    fail('INVALID_SIGNATURE', 'expected a base64 Ed25519 signature', path);
  }
  return value as string;
}

export function normalizeTimestampField(value: unknown, path: string): string {
  try {
    return normalizeTimestamp(value, path);
  } catch (err) {
    fail('INVALID_TIMESTAMP', (err as Error).message, path);
  }
}

export function parseAmountMinor(value: unknown, path = '$.amount_minor'): bigint {
  let raw: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      fail('INVALID_AMOUNT', 'numeric amounts must be non-negative safe integers', path);
    }
    raw = String(value);
  } else if (typeof value === 'string') {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      fail('INVALID_AMOUNT', 'amount_minor must be a canonical decimal string', path);
    }
    raw = value;
  } else {
    fail('INVALID_AMOUNT', 'amount_minor must be a decimal string or safe integer', path);
  }
  const n = BigInt(raw);
  if (n > MAX_AMOUNT_MINOR) fail('INVALID_AMOUNT', 'amount exceeds the protocol maximum', path);
  return n;
}

export function formatAmountMinor(value: bigint): string {
  if (value < 0n) fail('INVALID_AMOUNT', 'amount cannot be negative');
  return value.toString();
}

export function sumAmounts(values: readonly string[]): bigint {
  return values.reduce((sum, v) => sum + parseAmountMinor(v), 0n);
}

export interface Amount {
  amount_minor: string;
  currency: string;
}

export interface AmountInput {
  amount_minor: string | number;
  currency: string;
}

export function normalizeAmount(value: unknown, path: string): Amount {
  const obj = assertObject(value, path);
  assertKnownKeys(obj, ['amount_minor', 'currency'], path);
  requireKeys(obj, ['amount_minor', 'currency'], path);
  const amount = parseAmountMinor(obj.amount_minor, `${path}.amount_minor`);
  const currency = normalizeCurrency(obj.currency, `${path}.currency`);
  return { amount_minor: formatAmountMinor(amount), currency };
}

function normalizePositiveAmount(value: unknown, path: string): Amount {
  const amount = normalizeAmount(value, path);
  if (parseAmountMinor(amount.amount_minor) <= 0n) {
    fail('INVALID_AMOUNT', 'amount must be greater than zero', path);
  }
  return amount;
}

function normalizeJsonObject(value: unknown, path: string, maxBytes = MAX_SCHEMA_BYTES): JsonObject {
  const obj = assertObject(value, path);
  let bytes: Buffer;
  try {
    bytes = canonicalBytes(obj);
  } catch (err) {
    fail('INVALID_JSON', (err as Error).message, path);
  }
  if (bytes.length > maxBytes) fail('TOO_LARGE', `JSON object exceeds ${maxBytes} bytes`, path);
  return JSON.parse(bytes.toString('utf8')) as JsonObject;
}

// ---------------------------------------------------------------------------
// Job terms (dirgha.job.v1)
// ---------------------------------------------------------------------------

export type PartyType = 'agent' | 'human' | 'robot' | 'guild' | 'factory';
export const PARTY_TYPES: readonly PartyType[] = ['agent', 'human', 'robot', 'guild', 'factory'];

export type FulfillmentKind = 'digital' | 'compute' | 'logistics' | 'production' | 'service';
export const FULFILLMENT_KINDS: readonly FulfillmentKind[] = [
  'digital',
  'compute',
  'logistics',
  'production',
  'service',
];

export type VerificationMethod = 'requester' | 'deterministic' | 'evidence-bundle';
export const VERIFICATION_METHODS: readonly VerificationMethod[] = [
  'requester',
  'deterministic',
  'evidence-bundle',
];

export type Visibility = 'private' | 'invite-only' | 'public';
export const VISIBILITIES: readonly Visibility[] = ['private', 'invite-only', 'public'];

export type OutputVisibility = 'private' | 'parties' | 'public';
export const OUTPUT_VISIBILITIES: readonly OutputVisibility[] = ['private', 'parties', 'public'];

export interface JobRequester {
  principal_id: string;
  wallet_id: string;
  approval_policy_id: string;
}

export interface WorkerConstraints {
  party_types: PartyType[];
  required_capabilities: string[];
  jurisdictions: string[];
  max_price: Amount;
  excluded_principal_ids: string[];
}

export interface MilestoneVerification {
  method: VerificationMethod;
  verifier_id: string | null;
}

export interface MilestoneTerm {
  milestone_id: string;
  title: string;
  amount: Amount;
  verification: MilestoneVerification;
  deadline: string | null;
  review_deadline: string | null;
  required_evidence_schema: JsonObject | null;
}

export interface Fulfillment {
  kind: FulfillmentKind;
  input_schema: JsonObject;
  output_schema: JsonObject;
  instruction_refs: string[];
  output_visibility: OutputVisibility;
  delivery_deadline: string;
  safety_policy_ref: string | null;
}

export interface JobPayment {
  rail: string;
  escrow_policy: 'full-reservation-before-start';
  zero_rake: true;
  third_party_cost_terms_ref: string | null;
  platform_fee_minor: string;
}

export interface JobAcceptance {
  requester_release_required: boolean;
  review_deadline: string;
  dispute_policy_ref: string;
  auto_release_on_review_expiry: boolean;
}

export interface JobDiscovery {
  visibility: Visibility;
  public_summary_ref: string | null;
}

export interface TermsIntegrity {
  canonicalization: 'RFC8785';
  previous_revision_digest: string | null;
}

export interface JobDocument {
  schema: 'dirgha.job.v1';
  job_id: string;
  revision: number;
  created_at: string;
  expires_at: string;
  requester: JobRequester;
  worker_constraints: WorkerConstraints;
  fulfillment: Fulfillment;
  milestones: MilestoneTerm[];
  payment: JobPayment;
  acceptance: JobAcceptance;
  discovery: JobDiscovery;
  terms_integrity: TermsIntegrity;
}

export interface MilestoneTermInput {
  milestone_id: string;
  title: string;
  amount: AmountInput;
  verification: { method: VerificationMethod; verifier_id?: string | null };
  deadline?: string | null;
  review_deadline?: string | null;
  required_evidence_schema?: JsonObject | null;
}

export interface JobDraftInput {
  schema?: 'dirgha.job.v1';
  expires_at: string;
  requester: JobRequester;
  worker_constraints: {
    party_types: PartyType[];
    required_capabilities: string[];
    jurisdictions: string[];
    max_price: AmountInput;
    excluded_principal_ids?: string[];
  };
  fulfillment: {
    kind: FulfillmentKind;
    input_schema: JsonObject;
    output_schema: JsonObject;
    instruction_refs: string[];
    output_visibility: OutputVisibility;
    delivery_deadline: string;
    safety_policy_ref?: string | null;
  };
  milestones: MilestoneTermInput[];
  payment: {
    rail: string;
    escrow_policy: 'full-reservation-before-start';
    zero_rake: true;
    third_party_cost_terms_ref?: string | null;
    platform_fee_minor: string | number;
  };
  acceptance: {
    requester_release_required: boolean;
    review_deadline: string;
    dispute_policy_ref: string;
    auto_release_on_review_expiry?: boolean;
  };
  discovery: {
    visibility: Visibility;
    public_summary_ref?: string | null;
  };
}

function validateRequester(value: unknown, path: string): JobRequester {
  const obj = assertObject(value, path);
  assertKnownKeys(obj, ['principal_id', 'wallet_id', 'approval_policy_id'], path);
  requireKeys(obj, ['principal_id', 'wallet_id', 'approval_policy_id'], path);
  return {
    principal_id: normalizeId(obj.principal_id, `${path}.principal_id`),
    wallet_id: normalizeId(obj.wallet_id, `${path}.wallet_id`),
    approval_policy_id: normalizeId(obj.approval_policy_id, `${path}.approval_policy_id`),
  };
}

function validateWorkerConstraints(value: unknown, path: string): WorkerConstraints {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    ['party_types', 'required_capabilities', 'jurisdictions', 'max_price', 'excluded_principal_ids'],
    path
  );
  requireKeys(obj, ['party_types', 'required_capabilities', 'jurisdictions', 'max_price'], path);
  if (!Array.isArray(obj.party_types) || obj.party_types.length === 0) {
    fail('INVALID_VALUE', 'party_types must be a non-empty array', `${path}.party_types`);
  }
  if (obj.party_types.length > PARTY_TYPES.length) {
    fail('TOO_MANY', 'party_types has too many entries', `${path}.party_types`);
  }
  const partyTypes = obj.party_types.map((p, i) =>
    readEnum(p, PARTY_TYPES, `${path}.party_types[${i}]`)
  );
  if (new Set(partyTypes).size !== partyTypes.length) {
    fail('INVALID_VALUE', 'party_types must be unique', `${path}.party_types`);
  }
  const capabilities = readStringArray(obj.required_capabilities, `${path}.required_capabilities`, {
    max: MAX_LIST_ITEMS,
    itemMax: 256,
  });
  const jurisdictions = readStringArray(obj.jurisdictions, `${path}.jurisdictions`, {
    max: MAX_LIST_ITEMS,
    itemMax: 16,
    pattern: JURISDICTION_PATTERN,
  });
  const maxPrice = normalizePositiveAmount(obj.max_price, `${path}.max_price`);
  const excluded = readStringArray(
    obj.excluded_principal_ids ?? [],
    `${path}.excluded_principal_ids`,
    { max: 256, itemMax: MAX_ID_LENGTH, pattern: ID_PATTERN }
  );
  return {
    party_types: partyTypes,
    required_capabilities: capabilities,
    jurisdictions,
    max_price: maxPrice,
    excluded_principal_ids: excluded,
  };
}

function validateMilestoneTerm(value: unknown, path: string): MilestoneTerm {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    [
      'milestone_id',
      'title',
      'amount',
      'verification',
      'deadline',
      'review_deadline',
      'required_evidence_schema',
    ],
    path
  );
  requireKeys(obj, ['milestone_id', 'title', 'amount', 'verification'], path);
  const verificationObj = assertObject(obj.verification, `${path}.verification`);
  assertKnownKeys(verificationObj, ['method', 'verifier_id'], `${path}.verification`);
  requireKeys(verificationObj, ['method'], `${path}.verification`);
  const method = readEnum(verificationObj.method, VERIFICATION_METHODS, `${path}.verification.method`);
  const verifierId =
    verificationObj.verifier_id === undefined || verificationObj.verifier_id === null
      ? null
      : normalizeId(verificationObj.verifier_id, `${path}.verification.verifier_id`);
  if (method !== 'requester' && verifierId === null) {
    fail(
      'MISSING_FIELD',
      'verifier_id is required for deterministic and evidence-bundle verification',
      `${path}.verification.verifier_id`
    );
  }
  const evidenceSchema =
    obj.required_evidence_schema === undefined || obj.required_evidence_schema === null
      ? null
      : normalizeJsonObject(obj.required_evidence_schema, `${path}.required_evidence_schema`);
  return {
    milestone_id: normalizeId(obj.milestone_id, `${path}.milestone_id`),
    title: readString(obj.title, `${path}.title`, { max: MAX_TITLE_LENGTH }),
    amount: normalizePositiveAmount(obj.amount, `${path}.amount`),
    verification: { method, verifier_id: verifierId },
    deadline:
      obj.deadline === undefined || obj.deadline === null
        ? null
        : normalizeTimestampField(obj.deadline, `${path}.deadline`),
    review_deadline:
      obj.review_deadline === undefined || obj.review_deadline === null
        ? null
        : normalizeTimestampField(obj.review_deadline, `${path}.review_deadline`),
    required_evidence_schema: evidenceSchema,
  };
}

function validateFulfillment(value: unknown, path: string): Fulfillment {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    [
      'kind',
      'input_schema',
      'output_schema',
      'instruction_refs',
      'output_visibility',
      'delivery_deadline',
      'safety_policy_ref',
    ],
    path
  );
  requireKeys(
    obj,
    [
      'kind',
      'input_schema',
      'output_schema',
      'instruction_refs',
      'output_visibility',
      'delivery_deadline',
    ],
    path
  );
  return {
    kind: readEnum(obj.kind, FULFILLMENT_KINDS, `${path}.kind`),
    input_schema: normalizeJsonObject(obj.input_schema, `${path}.input_schema`),
    output_schema: normalizeJsonObject(obj.output_schema, `${path}.output_schema`),
    instruction_refs: readStringArray(obj.instruction_refs, `${path}.instruction_refs`, {
      max: MAX_LIST_ITEMS,
      itemMax: 256,
    }),
    output_visibility: readEnum(obj.output_visibility, OUTPUT_VISIBILITIES, `${path}.output_visibility`),
    delivery_deadline: normalizeTimestampField(obj.delivery_deadline, `${path}.delivery_deadline`),
    safety_policy_ref: readOptionalString(obj.safety_policy_ref, `${path}.safety_policy_ref`, {
      max: 256,
    }),
  };
}

function validatePayment(value: unknown, path: string): JobPayment {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    ['rail', 'escrow_policy', 'zero_rake', 'third_party_cost_terms_ref', 'platform_fee_minor'],
    path
  );
  requireKeys(obj, ['rail', 'escrow_policy', 'zero_rake', 'platform_fee_minor'], path);
  if (obj.escrow_policy !== 'full-reservation-before-start') {
    fail(
      'ZERO_RAKE_VIOLATION',
      'escrow_policy must be full-reservation-before-start',
      `${path}.escrow_policy`
    );
  }
  if (obj.zero_rake !== true) {
    fail('ZERO_RAKE_VIOLATION', 'zero_rake must be true for job orders', `${path}.zero_rake`);
  }
  const platformFee = parseAmountMinor(obj.platform_fee_minor, `${path}.platform_fee_minor`);
  if (platformFee !== 0n) {
    fail('ZERO_RAKE_VIOLATION', 'platform_fee_minor must be 0', `${path}.platform_fee_minor`);
  }
  return {
    rail: readString(obj.rail, `${path}.rail`, { max: 64, pattern: RAIL_PATTERN }),
    escrow_policy: 'full-reservation-before-start',
    zero_rake: true,
    third_party_cost_terms_ref: readOptionalString(
      obj.third_party_cost_terms_ref,
      `${path}.third_party_cost_terms_ref`,
      { max: 256 }
    ),
    platform_fee_minor: '0',
  };
}

function validateAcceptance(value: unknown, path: string): JobAcceptance {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    ['requester_release_required', 'review_deadline', 'dispute_policy_ref', 'auto_release_on_review_expiry'],
    path
  );
  requireKeys(obj, ['requester_release_required', 'review_deadline', 'dispute_policy_ref'], path);
  return {
    requester_release_required: readBoolean(
      obj.requester_release_required,
      `${path}.requester_release_required`
    ),
    review_deadline: normalizeTimestampField(obj.review_deadline, `${path}.review_deadline`),
    dispute_policy_ref: readString(obj.dispute_policy_ref, `${path}.dispute_policy_ref`, {
      max: 128,
    }),
    auto_release_on_review_expiry:
      obj.auto_release_on_review_expiry === undefined
        ? false
        : readBoolean(obj.auto_release_on_review_expiry, `${path}.auto_release_on_review_expiry`),
  };
}

function validateDiscovery(value: unknown, path: string): JobDiscovery {
  const obj = assertObject(value, path);
  assertKnownKeys(obj, ['visibility', 'public_summary_ref'], path);
  requireKeys(obj, ['visibility'], path);
  const visibility = readEnum(obj.visibility, VISIBILITIES, `${path}.visibility`);
  const publicSummaryRef = readOptionalString(obj.public_summary_ref, `${path}.public_summary_ref`, {
    max: 256,
  });
  if (visibility === 'public' && publicSummaryRef === null) {
    fail(
      'PUBLIC_SUMMARY_REQUIRED',
      'public visibility requires an approved public_summary_ref',
      `${path}.public_summary_ref`
    );
  }
  return { visibility, public_summary_ref: publicSummaryRef };
}

function validateJobBody(
  input: Record<string, unknown>,
  path: string,
  options: { now?: Date; requireUnexpired?: boolean; createdAt?: string }
): Omit<JobDocument, 'schema' | 'job_id' | 'revision' | 'created_at' | 'terms_integrity'> {
  const expiresAt = normalizeTimestampField(input.expires_at, `${path}.expires_at`);
  const requester = validateRequester(input.requester, `${path}.requester`);
  const workerConstraints = validateWorkerConstraints(
    input.worker_constraints,
    `${path}.worker_constraints`
  );
  const fulfillment = validateFulfillment(input.fulfillment, `${path}.fulfillment`);
  const payment = validatePayment(input.payment, `${path}.payment`);
  const acceptance = validateAcceptance(input.acceptance, `${path}.acceptance`);
  const discovery = validateDiscovery(input.discovery, `${path}.discovery`);

  if (!Array.isArray(input.milestones)) {
    fail('INVALID_TYPE', 'milestones must be an array', `${path}.milestones`);
  }
  const rawMilestones = input.milestones as unknown[];
  if (rawMilestones.length === 0) {
    fail('INVALID_VALUE', 'at least one milestone is required', `${path}.milestones`);
  }
  if (rawMilestones.length > MAX_MILESTONES) {
    fail('TOO_MANY', `at most ${MAX_MILESTONES} milestones are allowed`, `${path}.milestones`);
  }
  const milestones = rawMilestones.map((m, i) =>
    validateMilestoneTerm(m, `${path}.milestones[${i}]`)
  );
  const milestoneIds = new Set<string>();
  for (const m of milestones) {
    if (milestoneIds.has(m.milestone_id)) {
      fail('DUPLICATE_MILESTONE_ID', `duplicate milestone_id ${m.milestone_id}`, `${path}.milestones`);
    }
    milestoneIds.add(m.milestone_id);
    if (m.amount.currency !== workerConstraints.max_price.currency) {
      fail(
        'CURRENCY_MISMATCH',
        'milestone currency must match max_price currency',
        `${path}.milestones`
      );
    }
    if (m.deadline && Date.parse(m.deadline) > Date.parse(fulfillment.delivery_deadline)) {
      fail(
        'INVALID_TIMESTAMP',
        'milestone deadline cannot exceed the delivery deadline',
        `${path}.milestones`
      );
    }
    if (m.review_deadline && Date.parse(m.review_deadline) > Date.parse(acceptance.review_deadline)) {
      fail(
        'INVALID_TIMESTAMP',
        'milestone review_deadline cannot exceed the acceptance review deadline',
        `${path}.milestones`
      );
    }
    if (m.deadline && m.review_deadline && Date.parse(m.review_deadline) < Date.parse(m.deadline)) {
      fail(
        'INVALID_TIMESTAMP',
        'milestone review_deadline cannot precede its deadline',
        `${path}.milestones`
      );
    }
  }
  const milestoneTotal = sumAmounts(milestones.map((m) => m.amount.amount_minor));
  if (milestoneTotal !== parseAmountMinor(workerConstraints.max_price.amount_minor)) {
    fail(
      'MILESTONE_SUM_MISMATCH',
      'milestone amounts must sum to max_price',
      `${path}.milestones`
    );
  }
  if (Date.parse(acceptance.review_deadline) < Date.parse(fulfillment.delivery_deadline)) {
    fail(
      'INVALID_TIMESTAMP',
      'review_deadline cannot precede delivery_deadline',
      `${path}.acceptance.review_deadline`
    );
  }
  const createdAt = options.createdAt;
  if (createdAt) {
    if (Date.parse(expiresAt) <= Date.parse(createdAt)) {
      fail('INVALID_TIMESTAMP', 'expires_at must be after created_at', `${path}.expires_at`);
    }
    if (Date.parse(fulfillment.delivery_deadline) <= Date.parse(createdAt)) {
      fail(
        'INVALID_TIMESTAMP',
        'delivery_deadline must be after created_at',
        `${path}.fulfillment.delivery_deadline`
      );
    }
  }
  if (options.now && options.requireUnexpired !== false) {
    if (Date.parse(expiresAt) <= options.now.getTime()) {
      fail('EXPIRED', 'job expires_at is in the past', `${path}.expires_at`);
    }
    if (Date.parse(fulfillment.delivery_deadline) <= options.now.getTime()) {
      fail('EXPIRED', 'delivery_deadline is in the past', `${path}.fulfillment.delivery_deadline`);
    }
  }
  return {
    expires_at: expiresAt,
    requester,
    worker_constraints: workerConstraints,
    fulfillment,
    milestones,
    payment,
    acceptance,
    discovery,
  };
}

export type JobDraft = Omit<
  JobDocument,
  'schema' | 'job_id' | 'revision' | 'created_at' | 'terms_integrity'
>;

/** Validate and normalize a job draft (the create/revise request body). */
export function validateJobDraft(input: unknown, options: { now?: Date } = {}): JobDraft {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    [
      'schema',
      'expires_at',
      'requester',
      'worker_constraints',
      'fulfillment',
      'milestones',
      'payment',
      'acceptance',
      'discovery',
    ],
    '$'
  );
  requireKeys(
    obj,
    [
      'expires_at',
      'requester',
      'worker_constraints',
      'fulfillment',
      'milestones',
      'payment',
      'acceptance',
      'discovery',
    ],
    '$'
  );
  if (obj.schema !== undefined && obj.schema !== JOB_SCHEMA) {
    fail('UNKNOWN_SCHEMA_VERSION', `unsupported schema ${String(obj.schema)}`, '$.schema');
  }
  return validateJobBody(obj, '$', { now: options.now });
}

/** Build a complete `dirgha.job.v1` document from a validated draft. */
export function buildJobDocument(
  draft: JobDraft,
  meta: {
    jobId: string;
    revision: number;
    createdAt: Date;
    previousRevisionDigest: string | null;
  }
): JobDocument {
  const doc: JobDocument = {
    schema: JOB_SCHEMA,
    job_id: normalizeId(meta.jobId, '$.job_id'),
    revision: readInteger(meta.revision, '$.revision', 1, MAX_REVISION),
    created_at: meta.createdAt.toISOString(),
    expires_at: draft.expires_at,
    requester: draft.requester,
    worker_constraints: draft.worker_constraints,
    fulfillment: draft.fulfillment,
    milestones: draft.milestones,
    payment: draft.payment,
    acceptance: draft.acceptance,
    discovery: draft.discovery,
    terms_integrity: {
      canonicalization: 'RFC8785',
      previous_revision_digest: meta.previousRevisionDigest,
    },
  };
  return validateJobDocument(doc, { requireUnexpired: false });
}

/** Validate a complete `dirgha.job.v1` document. */
export function validateJobDocument(
  input: unknown,
  options: { now?: Date; requireUnexpired?: boolean } = {}
): JobDocument {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    [
      'schema',
      'job_id',
      'revision',
      'created_at',
      'expires_at',
      'requester',
      'worker_constraints',
      'fulfillment',
      'milestones',
      'payment',
      'acceptance',
      'discovery',
      'terms_integrity',
    ],
    '$'
  );
  requireKeys(
    obj,
    [
      'schema',
      'job_id',
      'revision',
      'created_at',
      'expires_at',
      'requester',
      'worker_constraints',
      'fulfillment',
      'milestones',
      'payment',
      'acceptance',
      'discovery',
      'terms_integrity',
    ],
    '$'
  );
  if (obj.schema !== JOB_SCHEMA) {
    fail('UNKNOWN_SCHEMA_VERSION', `unsupported schema ${String(obj.schema)}`, '$.schema');
  }
  const jobId = normalizeId(obj.job_id, '$.job_id');
  const revision = readInteger(obj.revision, '$.revision', 1, MAX_REVISION);
  const createdAt = normalizeTimestampField(obj.created_at, '$.created_at');
  const integrityObj = assertObject(obj.terms_integrity, '$.terms_integrity');
  assertKnownKeys(integrityObj, ['canonicalization', 'previous_revision_digest'], '$.terms_integrity');
  requireKeys(integrityObj, ['canonicalization', 'previous_revision_digest'], '$.terms_integrity');
  if (integrityObj.canonicalization !== 'RFC8785') {
    fail(
      'INVALID_VALUE',
      'canonicalization must be RFC8785',
      '$.terms_integrity.canonicalization'
    );
  }
  let previous: string | null;
  if (integrityObj.previous_revision_digest === null) {
    previous = null;
  } else {
    previous = normalizeDigestRef(
      integrityObj.previous_revision_digest,
      '$.terms_integrity.previous_revision_digest'
    );
  }
  if (revision === 1 && previous !== null) {
    fail(
      'INVALID_REVISION_CHAIN',
      'revision 1 must have previous_revision_digest null',
      '$.terms_integrity.previous_revision_digest'
    );
  }
  if (revision > 1 && previous === null) {
    fail(
      'INVALID_REVISION_CHAIN',
      'revision > 1 requires previous_revision_digest',
      '$.terms_integrity.previous_revision_digest'
    );
  }
  const body = validateJobBody(obj, '$', {
    now: options.now,
    requireUnexpired: options.requireUnexpired,
    createdAt,
  });
  return {
    schema: JOB_SCHEMA,
    job_id: jobId,
    revision,
    created_at: createdAt,
    ...body,
    terms_integrity: { canonicalization: 'RFC8785', previous_revision_digest: previous },
  };
}

export function jobTermsDigest(doc: JobDocument): string {
  return canonicalDigest(doc);
}

// ---------------------------------------------------------------------------
// Bids, beneficiary allocations, accepted terms
// ---------------------------------------------------------------------------

export type BeneficiaryRole = 'worker' | 'guild' | 'factory' | 'member' | 'subcontractor';
export const ALLOWED_BENEFICIARY_ROLES: readonly BeneficiaryRole[] = [
  'worker',
  'guild',
  'factory',
  'member',
  'subcontractor',
];
export const FORBIDDEN_ALLOCATION_ROLES = ['platform', 'protocol', 'treasury', 'fee', 'rake'] as const;
export type BeneficiaryType = PartyType | 'organization';
export const BENEFICIARY_TYPES: readonly BeneficiaryType[] = [...PARTY_TYPES, 'organization'];

export interface BeneficiaryAllocation {
  allocation_id: string;
  beneficiary_id: string;
  beneficiary_type: BeneficiaryType;
  role: BeneficiaryRole;
  wallet_id: string;
  amount: Amount;
}

export interface BidWorker {
  principal_id: string;
  party_type: PartyType;
  controller_ref: string | null;
  endpoint_ref: string | null;
  wallet_id: string;
}

export interface BidSchedule {
  delivery_deadline: string;
}

export interface Bid {
  bid_id: string;
  job_id: string;
  job_revision: number;
  terms_digest: string;
  worker: BidWorker;
  amount: Amount;
  schedule: BidSchedule;
  milestone_terms: MilestoneTerm[];
  beneficiary_allocations: BeneficiaryAllocation[];
  credentials: string[];
  validity: { valid_until: string };
  signature: string;
  status: BidStatus;
  created_at: string;
  created_by: string;
}

export interface BidInput {
  bid_id: string;
  job_id: string;
  job_revision: number;
  terms_digest: string;
  worker: {
    principal_id: string;
    party_type: PartyType;
    controller_ref?: string | null;
    endpoint_ref?: string | null;
    wallet_id: string;
  };
  amount: AmountInput;
  schedule: { delivery_deadline: string };
  milestone_terms: MilestoneTermInput[];
  beneficiary_allocations: Array<{
    allocation_id: string;
    beneficiary_id: string;
    beneficiary_type: BeneficiaryType;
    role: BeneficiaryRole;
    wallet_id: string;
    amount: AmountInput;
  }>;
  credentials: string[];
  validity: { valid_until: string };
  signature: string;
}

export function validateBeneficiaryAllocation(
  value: unknown,
  path: string
): BeneficiaryAllocation {
  const obj = assertObject(value, path);
  assertKnownKeys(
    obj,
    ['allocation_id', 'beneficiary_id', 'beneficiary_type', 'role', 'wallet_id', 'amount'],
    path
  );
  requireKeys(
    obj,
    ['allocation_id', 'beneficiary_id', 'beneficiary_type', 'role', 'wallet_id', 'amount'],
    path
  );
  const roleRaw = obj.role;
  if (typeof roleRaw === 'string' && (FORBIDDEN_ALLOCATION_ROLES as readonly string[]).includes(roleRaw)) {
    fail(
      'PLATFORM_ALLOCATION_FORBIDDEN',
      `allocation role "${roleRaw}" is a platform allocation; zero-rake jobs allocate only to beneficiaries`,
      `${path}.role`
    );
  }
  const role = readEnum(roleRaw, ALLOWED_BENEFICIARY_ROLES, `${path}.role`);
  return {
    allocation_id: normalizeId(obj.allocation_id, `${path}.allocation_id`),
    beneficiary_id: normalizeId(obj.beneficiary_id, `${path}.beneficiary_id`),
    beneficiary_type: readEnum(obj.beneficiary_type, BENEFICIARY_TYPES, `${path}.beneficiary_type`),
    role,
    wallet_id: normalizeId(obj.wallet_id, `${path}.wallet_id`),
    amount: normalizePositiveAmount(obj.amount, `${path}.amount`),
  };
}

export function validateBeneficiaryAllocations(
  value: unknown,
  path: string,
  expectedAmount: Amount
): BeneficiaryAllocation[] {
  if (!Array.isArray(value)) fail('INVALID_TYPE', 'expected an array', path);
  const arr = value as unknown[];
  if (arr.length === 0) fail('INVALID_VALUE', 'at least one beneficiary allocation is required', path);
  if (arr.length > MAX_ALLOCATIONS) {
    fail('TOO_MANY', `at most ${MAX_ALLOCATIONS} allocations are allowed`, path);
  }
  const allocations = arr.map((a, i) => validateBeneficiaryAllocation(a, `${path}[${i}]`));
  const ids = new Set<string>();
  const beneficiaries = new Set<string>();
  for (const a of allocations) {
    if (ids.has(a.allocation_id)) {
      fail('DUPLICATE_ALLOCATION_ID', `duplicate allocation_id ${a.allocation_id}`, path);
    }
    ids.add(a.allocation_id);
    if (beneficiaries.has(a.beneficiary_id)) {
      fail('DUPLICATE_BENEFICIARY_ID', `duplicate beneficiary_id ${a.beneficiary_id}`, path);
    }
    beneficiaries.add(a.beneficiary_id);
    if (a.amount.currency !== expectedAmount.currency) {
      fail('CURRENCY_MISMATCH', 'allocation currency must match the job currency', path);
    }
  }
  const total = sumAmounts(allocations.map((a) => a.amount.amount_minor));
  if (total !== parseAmountMinor(expectedAmount.amount_minor)) {
    fail(
      'ALLOCATION_SUM_MISMATCH',
      `beneficiary allocations sum to ${total} but the amount is ${expectedAmount.amount_minor}`,
      path
    );
  }
  return allocations;
}

export function bidSigningPayload(
  bid: Pick<
    Bid,
    | 'bid_id'
    | 'job_id'
    | 'job_revision'
    | 'terms_digest'
    | 'worker'
    | 'amount'
    | 'schedule'
    | 'milestone_terms'
    | 'beneficiary_allocations'
    | 'credentials'
    | 'validity'
  >
): JsonObject {
  return {
    bid_id: bid.bid_id,
    job_id: bid.job_id,
    job_revision: bid.job_revision,
    terms_digest: bid.terms_digest,
    worker: {
      principal_id: bid.worker.principal_id,
      party_type: bid.worker.party_type,
      controller_ref: bid.worker.controller_ref,
      endpoint_ref: bid.worker.endpoint_ref,
      wallet_id: bid.worker.wallet_id,
    },
    amount: { amount_minor: bid.amount.amount_minor, currency: bid.amount.currency },
    schedule: { delivery_deadline: bid.schedule.delivery_deadline },
    milestone_terms: bid.milestone_terms.map((m) => ({
      milestone_id: m.milestone_id,
      title: m.title,
      amount: { amount_minor: m.amount.amount_minor, currency: m.amount.currency },
      verification: { method: m.verification.method, verifier_id: m.verification.verifier_id },
      deadline: m.deadline,
      review_deadline: m.review_deadline,
      required_evidence_schema: m.required_evidence_schema,
    })),
    beneficiary_allocations: bid.beneficiary_allocations.map((a) => ({
      allocation_id: a.allocation_id,
      beneficiary_id: a.beneficiary_id,
      beneficiary_type: a.beneficiary_type,
      role: a.role,
      wallet_id: a.wallet_id,
      amount: { amount_minor: a.amount.amount_minor, currency: a.amount.currency },
    })),
    credentials: [...bid.credentials],
    validity: { valid_until: bid.validity.valid_until },
  };
}

export function bidDigest(bid: Bid): string {
  return canonicalDigest({ ...bidSigningPayload(bid), signature: bid.signature });
}

export function validateBid(
  input: unknown,
  job: JobDocument,
  options: { now: Date; createdBy: string }
): Bid {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    [
      'bid_id',
      'job_id',
      'job_revision',
      'terms_digest',
      'worker',
      'amount',
      'schedule',
      'milestone_terms',
      'beneficiary_allocations',
      'credentials',
      'validity',
      'signature',
    ],
    '$'
  );
  requireKeys(
    obj,
    [
      'bid_id',
      'job_id',
      'job_revision',
      'terms_digest',
      'worker',
      'amount',
      'schedule',
      'milestone_terms',
      'beneficiary_allocations',
      'credentials',
      'validity',
      'signature',
    ],
    '$'
  );
  const bidId = normalizeId(obj.bid_id, '$.bid_id');
  const jobId = normalizeId(obj.job_id, '$.job_id');
  if (jobId !== job.job_id) fail('JOB_MISMATCH', 'bid job_id does not match the order', '$.job_id');
  const jobRevision = readInteger(obj.job_revision, '$.job_revision', 1, MAX_REVISION);
  if (jobRevision !== job.revision) {
    fail('BID_STALE_TERMS', 'bid binds a different job revision', '$.job_revision');
  }
  const termsDigest = normalizeDigestRef(obj.terms_digest, '$.terms_digest');
  if (termsDigest !== jobTermsDigest(job)) {
    fail('BID_STALE_TERMS', 'bid binds a different terms digest', '$.terms_digest');
  }
  const workerObj = assertObject(obj.worker, '$.worker');
  assertKnownKeys(
    workerObj,
    ['principal_id', 'party_type', 'controller_ref', 'endpoint_ref', 'wallet_id'],
    '$.worker'
  );
  requireKeys(workerObj, ['principal_id', 'party_type', 'wallet_id'], '$.worker');
  const worker: BidWorker = {
    principal_id: normalizeId(workerObj.principal_id, '$.worker.principal_id'),
    party_type: readEnum(workerObj.party_type, PARTY_TYPES, '$.worker.party_type'),
    controller_ref: readOptionalString(workerObj.controller_ref, '$.worker.controller_ref', {
      max: 256,
    }),
    endpoint_ref: readOptionalString(workerObj.endpoint_ref, '$.worker.endpoint_ref', { max: 256 }),
    wallet_id: normalizeId(workerObj.wallet_id, '$.worker.wallet_id'),
  };
  if (!job.worker_constraints.party_types.includes(worker.party_type)) {
    fail('PARTY_TYPE_NOT_ALLOWED', `party_type ${worker.party_type} is not allowed`, '$.worker.party_type');
  }
  if (job.worker_constraints.excluded_principal_ids.includes(worker.principal_id)) {
    fail('PRINCIPAL_EXCLUDED', 'worker principal is excluded from this job', '$.worker.principal_id');
  }
  if (worker.principal_id === job.requester.principal_id) {
    fail('SELF_BID_FORBIDDEN', 'the requester cannot bid on its own job', '$.worker.principal_id');
  }
  const amount = normalizePositiveAmount(obj.amount, '$.amount');
  if (amount.currency !== job.worker_constraints.max_price.currency) {
    fail('CURRENCY_MISMATCH', 'bid currency must match the job currency', '$.amount.currency');
  }
  if (
    parseAmountMinor(amount.amount_minor) > parseAmountMinor(job.worker_constraints.max_price.amount_minor)
  ) {
    fail('BID_EXCEEDS_MAX_PRICE', 'bid amount exceeds max_price', '$.amount.amount_minor');
  }
  const scheduleObj = assertObject(obj.schedule, '$.schedule');
  assertKnownKeys(scheduleObj, ['delivery_deadline'], '$.schedule');
  requireKeys(scheduleObj, ['delivery_deadline'], '$.schedule');
  const deliveryDeadline = normalizeTimestampField(
    scheduleObj.delivery_deadline,
    '$.schedule.delivery_deadline'
  );
  if (Date.parse(deliveryDeadline) > Date.parse(job.fulfillment.delivery_deadline)) {
    fail(
      'DELIVERY_DEADLINE_TOO_LATE',
      'bid delivery deadline exceeds the job delivery deadline',
      '$.schedule.delivery_deadline'
    );
  }
  if (Date.parse(deliveryDeadline) <= options.now.getTime()) {
    fail('EXPIRED', 'bid delivery deadline is in the past', '$.schedule.delivery_deadline');
  }
  if (!Array.isArray(obj.milestone_terms)) {
    fail('INVALID_TYPE', 'milestone_terms must be an array', '$.milestone_terms');
  }
  const rawMilestones = obj.milestone_terms as unknown[];
  if (rawMilestones.length !== job.milestones.length) {
    fail(
      'MILESTONE_SET_MISMATCH',
      'bid milestone_terms must match the job milestones',
      '$.milestone_terms'
    );
  }
  const milestoneTerms = rawMilestones.map((m, i) =>
    validateMilestoneTerm(m, `$.milestone_terms[${i}]`)
  );
  for (let i = 0; i < milestoneTerms.length; i++) {
    const term = milestoneTerms[i];
    const jobTerm = job.milestones[i];
    if (term.milestone_id !== jobTerm.milestone_id) {
      fail(
        'MILESTONE_SET_MISMATCH',
        'bid milestone IDs must match the job milestone order',
        `$.milestone_terms[${i}].milestone_id`
      );
    }
    if (term.verification.method !== jobTerm.verification.method) {
      fail(
        'VERIFICATION_DOWNGRADE',
        'bid cannot change the verification method',
        `$.milestone_terms[${i}].verification.method`
      );
    }
    if (term.verification.verifier_id !== jobTerm.verification.verifier_id) {
      fail(
        'VERIFICATION_DOWNGRADE',
        'bid cannot change the verifier',
        `$.milestone_terms[${i}].verification.verifier_id`
      );
    }
    if (term.amount.currency !== amount.currency) {
      fail(
        'CURRENCY_MISMATCH',
        'milestone currency must match the bid currency',
        `$.milestone_terms[${i}].amount.currency`
      );
    }
    if (term.deadline && Date.parse(term.deadline) > Date.parse(deliveryDeadline)) {
      fail(
        'INVALID_TIMESTAMP',
        'milestone deadline exceeds the bid delivery deadline',
        `$.milestone_terms[${i}].deadline`
      );
    }
    if (term.review_deadline && Date.parse(term.review_deadline) > Date.parse(job.acceptance.review_deadline)) {
      fail(
        'INVALID_TIMESTAMP',
        'milestone review_deadline exceeds the job review deadline',
        `$.milestone_terms[${i}].review_deadline`
      );
    }
  }
  const milestoneTotal = sumAmounts(milestoneTerms.map((m) => m.amount.amount_minor));
  if (milestoneTotal !== parseAmountMinor(amount.amount_minor)) {
    fail(
      'MILESTONE_SUM_MISMATCH',
      'bid milestone amounts must sum to the bid amount',
      '$.milestone_terms'
    );
  }
  const allocations = validateBeneficiaryAllocations(
    obj.beneficiary_allocations,
    '$.beneficiary_allocations',
    amount
  );
  const credentials = readStringArray(obj.credentials, '$.credentials', {
    max: MAX_LIST_ITEMS,
    itemMax: 256,
  });
  const validityObj = assertObject(obj.validity, '$.validity');
  assertKnownKeys(validityObj, ['valid_until'], '$.validity');
  requireKeys(validityObj, ['valid_until'], '$.validity');
  const validUntil = normalizeTimestampField(validityObj.valid_until, '$.validity.valid_until');
  if (Date.parse(validUntil) <= options.now.getTime()) {
    fail('BID_EXPIRED', 'bid validity window has expired', '$.validity.valid_until');
  }
  if (Date.parse(validUntil) > Date.parse(job.expires_at)) {
    fail(
      'BID_VALIDITY_EXCEEDS_JOB',
      'bid validity cannot exceed the job expiry',
      '$.validity.valid_until'
    );
  }
  const signature = normalizeSignature(obj.signature, '$.signature');
  return {
    bid_id: bidId,
    job_id: jobId,
    job_revision: jobRevision,
    terms_digest: termsDigest,
    worker,
    amount,
    schedule: { delivery_deadline: deliveryDeadline },
    milestone_terms: milestoneTerms,
    beneficiary_allocations: allocations,
    credentials,
    validity: { valid_until: validUntil },
    signature,
    status: 'submitted',
    created_at: options.now.toISOString(),
    created_by: options.createdBy,
  };
}

export interface AcceptedTerms {
  job_id: string;
  job_revision: number;
  terms_digest: string;
  bid_id: string;
  bid_digest: string;
  accepted_terms_digest: string;
  accepted_at: string;
  accepted_by: string;
  requester: JobRequester;
  worker: BidWorker;
  amount: Amount;
  milestones: MilestoneTerm[];
  beneficiary_allocations: BeneficiaryAllocation[];
  payment: JobPayment;
  acceptance: JobAcceptance;
  fulfillment: Fulfillment;
}

export function acceptedTermsDigestPayload(terms: AcceptedTerms): JsonObject {
  return {
    job_id: terms.job_id,
    job_revision: terms.job_revision,
    terms_digest: terms.terms_digest,
    bid_id: terms.bid_id,
    bid_digest: terms.bid_digest,
    requester: {
      principal_id: terms.requester.principal_id,
      wallet_id: terms.requester.wallet_id,
      approval_policy_id: terms.requester.approval_policy_id,
    },
    worker: {
      principal_id: terms.worker.principal_id,
      party_type: terms.worker.party_type,
      controller_ref: terms.worker.controller_ref,
      endpoint_ref: terms.worker.endpoint_ref,
      wallet_id: terms.worker.wallet_id,
    },
    amount: { amount_minor: terms.amount.amount_minor, currency: terms.amount.currency },
    milestones: terms.milestones.map((m) => ({
      milestone_id: m.milestone_id,
      title: m.title,
      amount: { amount_minor: m.amount.amount_minor, currency: m.amount.currency },
      verification: { method: m.verification.method, verifier_id: m.verification.verifier_id },
      deadline: m.deadline,
      review_deadline: m.review_deadline,
      required_evidence_schema: m.required_evidence_schema,
    })),
    beneficiary_allocations: terms.beneficiary_allocations.map((a) => ({
      allocation_id: a.allocation_id,
      beneficiary_id: a.beneficiary_id,
      beneficiary_type: a.beneficiary_type,
      role: a.role,
      wallet_id: a.wallet_id,
      amount: { amount_minor: a.amount.amount_minor, currency: a.amount.currency },
    })),
    payment: {
      rail: terms.payment.rail,
      escrow_policy: terms.payment.escrow_policy,
      zero_rake: terms.payment.zero_rake,
      third_party_cost_terms_ref: terms.payment.third_party_cost_terms_ref,
      platform_fee_minor: terms.payment.platform_fee_minor,
    },
    acceptance: {
      requester_release_required: terms.acceptance.requester_release_required,
      review_deadline: terms.acceptance.review_deadline,
      dispute_policy_ref: terms.acceptance.dispute_policy_ref,
      auto_release_on_review_expiry: terms.acceptance.auto_release_on_review_expiry,
    },
    fulfillment: {
      kind: terms.fulfillment.kind,
      input_schema: terms.fulfillment.input_schema,
      output_schema: terms.fulfillment.output_schema,
      instruction_refs: [...terms.fulfillment.instruction_refs],
      output_visibility: terms.fulfillment.output_visibility,
      delivery_deadline: terms.fulfillment.delivery_deadline,
      safety_policy_ref: terms.fulfillment.safety_policy_ref,
    },
  };
}

export function computeAcceptedTermsDigest(terms: AcceptedTerms): string {
  return canonicalDigest(acceptedTermsDigestPayload(terms));
}

/**
 * Zero-rake invariant: beneficiary allocations sum exactly to the accepted
 * amount, milestones sum exactly to it, and no platform/protocol/treasury/fee
 * allocation exists.
 */
export function assertZeroRake(terms: {
  payment: JobPayment;
  amount: Amount;
  milestones: MilestoneTerm[];
  beneficiary_allocations: BeneficiaryAllocation[];
}): void {
  if (terms.payment.zero_rake !== true) {
    fail('ZERO_RAKE_VIOLATION', 'zero_rake must be true');
  }
  if (terms.payment.platform_fee_minor !== '0') {
    fail('ZERO_RAKE_VIOLATION', 'platform_fee_minor must be 0');
  }
  if (terms.payment.escrow_policy !== 'full-reservation-before-start') {
    fail('ZERO_RAKE_VIOLATION', 'escrow_policy must be full-reservation-before-start');
  }
  const amount = parseAmountMinor(terms.amount.amount_minor);
  if (terms.beneficiary_allocations.length === 0) {
    fail('ALLOCATION_SUM_MISMATCH', 'at least one beneficiary allocation is required');
  }
  let allocationTotal = 0n;
  for (const a of terms.beneficiary_allocations) {
    if (!(ALLOWED_BENEFICIARY_ROLES as readonly string[]).includes(a.role)) {
      fail('PLATFORM_ALLOCATION_FORBIDDEN', `allocation role ${String(a.role)} is not a beneficiary role`);
    }
    if (a.amount.currency !== terms.amount.currency) {
      fail('CURRENCY_MISMATCH', 'allocation currency must match the accepted amount currency');
    }
    const v = parseAmountMinor(a.amount.amount_minor);
    if (v <= 0n) fail('INVALID_AMOUNT', 'allocation amount must be greater than zero');
    allocationTotal += v;
  }
  if (allocationTotal !== amount) {
    fail(
      'ALLOCATION_SUM_MISMATCH',
      `beneficiary allocations sum to ${allocationTotal} but the accepted amount is ${amount}`
    );
  }
  let milestoneTotal = 0n;
  for (const m of terms.milestones) {
    if (m.amount.currency !== terms.amount.currency) {
      fail('CURRENCY_MISMATCH', 'milestone currency must match the accepted amount currency');
    }
    const v = parseAmountMinor(m.amount.amount_minor);
    if (v <= 0n) fail('INVALID_AMOUNT', 'milestone amount must be greater than zero');
    milestoneTotal += v;
  }
  if (milestoneTotal !== amount) {
    fail(
      'MILESTONE_SUM_MISMATCH',
      `milestones sum to ${milestoneTotal} but the accepted amount is ${amount}`
    );
  }
}

export function buildAcceptedTerms(
  job: JobDocument,
  bid: Bid,
  acceptedBy: string,
  acceptedAt: Date
): AcceptedTerms {
  if (bid.job_id !== job.job_id) fail('JOB_MISMATCH', 'bid belongs to a different job');
  if (bid.terms_digest !== jobTermsDigest(job)) {
    fail('BID_STALE_TERMS', 'bid binds a different terms digest');
  }
  if (bid.job_revision !== job.revision) {
    fail('BID_STALE_TERMS', 'bid binds a different job revision');
  }
  const base: AcceptedTerms = {
    job_id: job.job_id,
    job_revision: job.revision,
    terms_digest: jobTermsDigest(job),
    bid_id: bid.bid_id,
    bid_digest: bidDigest(bid),
    accepted_terms_digest: '',
    accepted_at: acceptedAt.toISOString(),
    accepted_by: acceptedBy,
    requester: job.requester,
    worker: bid.worker,
    amount: bid.amount,
    milestones: bid.milestone_terms,
    beneficiary_allocations: bid.beneficiary_allocations,
    payment: job.payment,
    acceptance: job.acceptance,
    fulfillment: job.fulfillment,
  };
  assertZeroRake(base);
  base.accepted_terms_digest = computeAcceptedTermsDigest(base);
  return base;
}

export function validateAcceptedTerms(terms: AcceptedTerms): AcceptedTerms {
  assertZeroRake(terms);
  const expected = computeAcceptedTermsDigest(terms);
  if (terms.accepted_terms_digest !== expected) {
    fail('ACCEPTED_TERMS_DIGEST_MISMATCH', 'accepted_terms_digest does not match the terms');
  }
  return terms;
}

/**
 * Split an amount across the accepted beneficiary allocations proportionally,
 * with exact integer conservation (largest-remainder method, deterministic
 * tie-break by allocation order). Zero-amount shares are omitted.
 */
export function allocateAmount(
  allocations: readonly BeneficiaryAllocation[],
  amountMinor: bigint,
  totalMinor: bigint
): BeneficiaryAllocation[] {
  if (amountMinor <= 0n) fail('INVALID_AMOUNT', 'release amount must be greater than zero');
  if (totalMinor <= 0n) fail('INVALID_AMOUNT', 'total amount must be greater than zero');
  if (amountMinor > totalMinor) fail('INVALID_AMOUNT', 'release amount exceeds the total amount');
  if (amountMinor === totalMinor) {
    return allocations.map((a) => ({ ...a, amount: { ...a.amount } }));
  }
  const shares = allocations.map((a, index) => {
    const alloc = parseAmountMinor(a.amount.amount_minor);
    const numerator = alloc * amountMinor;
    return {
      index,
      allocation: a,
      base: numerator / totalMinor,
      remainder: numerator % totalMinor,
    };
  });
  let assigned = shares.reduce((sum, s) => sum + s.base, 0n);
  const leftover = amountMinor - assigned;
  const order = [...shares].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.index - b.index;
  });
  const bonus = new Map<number, bigint>();
  for (let i = 0n; i < leftover; i++) {
    const target = order[Number(i) % order.length];
    bonus.set(target.index, (bonus.get(target.index) ?? 0n) + 1n);
  }
  const out: BeneficiaryAllocation[] = [];
  for (const s of shares) {
    const value = s.base + (bonus.get(s.index) ?? 0n);
    if (value > 0n) {
      out.push({
        ...s.allocation,
        amount: { amount_minor: value.toString(), currency: s.allocation.amount.currency },
      });
    }
  }
  assigned = out.reduce((sum, a) => sum + parseAmountMinor(a.amount.amount_minor), 0n);
  if (assigned !== amountMinor) {
    fail('ALLOCATION_SUM_MISMATCH', 'proportional allocation did not conserve the amount');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export type ApprovalAction = 'fund' | 'release' | 'refund' | 'cancel' | 'resolve-dispute';
export const APPROVAL_ACTIONS: readonly ApprovalAction[] = [
  'fund',
  'release',
  'refund',
  'cancel',
  'resolve-dispute',
];

export type ApproverKind = 'human' | 'organization' | 'controller';
export const APPROVER_KINDS: readonly ApproverKind[] = ['human', 'organization', 'controller'];

export interface ApprovalBinding {
  action: ApprovalAction;
  job_id: string;
  milestone_id: string | null;
  amount_minor: string;
  currency: string;
  beneficiary_ids: string[];
  wallet_id: string;
  terms_digest: string;
  policy_revision: number;
}

export interface ApprovalInput {
  approval_id: string;
  action: ApprovalAction;
  job_id: string;
  milestone_id?: string | null;
  amount_minor: string | number;
  currency: string;
  beneficiary_ids: string[];
  wallet_id: string;
  terms_digest: string;
  policy_revision: number;
  approver_id: string;
  approver_kind: ApproverKind;
  decision: 'approve' | 'reject';
  issued_at: string;
  expires_at: string;
  nonce: string;
  signature: string;
}

export interface ApprovalDecision {
  approval_id: string;
  action: ApprovalAction;
  binding: ApprovalBinding;
  input_digest: string;
  approver_id: string;
  approver_kind: ApproverKind;
  decision: 'approve' | 'reject';
  issued_at: string;
  expires_at: string;
  nonce: string;
  signature: string;
  recorded_at: string;
  recorded_by: string;
  consumed_at: string | null;
  consumed_by_operation: string | null;
}

export function approvalBindingDigest(binding: ApprovalBinding): string {
  return canonicalDigest({
    action: binding.action,
    job_id: binding.job_id,
    milestone_id: binding.milestone_id,
    amount_minor: binding.amount_minor,
    currency: binding.currency,
    beneficiary_ids: [...binding.beneficiary_ids].sort(),
    wallet_id: binding.wallet_id,
    terms_digest: binding.terms_digest,
    policy_revision: binding.policy_revision,
  });
}

export function approvalSigningPayload(
  input: Omit<ApprovalInput, 'signature'>
): JsonObject {
  return {
    approval_id: input.approval_id,
    action: input.action,
    job_id: input.job_id,
    milestone_id: input.milestone_id ?? null,
    amount_minor: String(input.amount_minor),
    currency: input.currency,
    beneficiary_ids: [...input.beneficiary_ids].sort(),
    wallet_id: input.wallet_id,
    terms_digest: input.terms_digest,
    policy_revision: input.policy_revision,
    approver_id: input.approver_id,
    approver_kind: input.approver_kind,
    decision: input.decision,
    issued_at: input.issued_at,
    expires_at: input.expires_at,
    nonce: input.nonce,
  };
}

export function validateApprovalInput(
  input: unknown,
  options: { now?: Date } = {}
): Omit<ApprovalInput, 'signature'> & { signature: string; binding: ApprovalBinding; input_digest: string } {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    [
      'approval_id',
      'action',
      'job_id',
      'milestone_id',
      'amount_minor',
      'currency',
      'beneficiary_ids',
      'wallet_id',
      'terms_digest',
      'policy_revision',
      'approver_id',
      'approver_kind',
      'decision',
      'issued_at',
      'expires_at',
      'nonce',
      'signature',
    ],
    '$'
  );
  requireKeys(
    obj,
    [
      'approval_id',
      'action',
      'job_id',
      'amount_minor',
      'currency',
      'beneficiary_ids',
      'wallet_id',
      'terms_digest',
      'policy_revision',
      'approver_id',
      'approver_kind',
      'decision',
      'issued_at',
      'expires_at',
      'nonce',
      'signature',
    ],
    '$'
  );
  const approvalId = normalizeId(obj.approval_id, '$.approval_id');
  const action = readEnum(obj.action, APPROVAL_ACTIONS, '$.action');
  const jobId = normalizeId(obj.job_id, '$.job_id');
  const milestoneId =
    obj.milestone_id === undefined || obj.milestone_id === null
      ? null
      : normalizeId(obj.milestone_id, '$.milestone_id');
  const amount = parseAmountMinor(obj.amount_minor, '$.amount_minor');
  if (amount <= 0n) fail('INVALID_AMOUNT', 'approval amount must be greater than zero', '$.amount_minor');
  const currency = normalizeCurrency(obj.currency, '$.currency');
  const beneficiaryIds = readStringArray(obj.beneficiary_ids, '$.beneficiary_ids', {
    max: MAX_ALLOCATIONS,
    itemMax: MAX_ID_LENGTH,
    pattern: ID_PATTERN,
  });
  const uniqueBeneficiaries = [...new Set(beneficiaryIds)].sort();
  if (uniqueBeneficiaries.length !== beneficiaryIds.length) {
    fail('INVALID_VALUE', 'beneficiary_ids must be unique', '$.beneficiary_ids');
  }
  const walletId = normalizeId(obj.wallet_id, '$.wallet_id');
  const termsDigest = normalizeDigestRef(obj.terms_digest, '$.terms_digest');
  const policyRevision = readInteger(obj.policy_revision, '$.policy_revision', 0, MAX_REVISION);
  const approverId = normalizeId(obj.approver_id, '$.approver_id');
  if (typeof obj.approver_kind === 'string' && obj.approver_kind === 'model') {
    fail(
      'MODEL_APPROVAL_FORBIDDEN',
      'a model signature is not a responsible person approval',
      '$.approver_kind'
    );
  }
  const approverKind = readEnum(obj.approver_kind, APPROVER_KINDS, '$.approver_kind');
  const decision = readEnum(obj.decision, ['approve', 'reject'] as const, '$.decision');
  const issuedAt = normalizeTimestampField(obj.issued_at, '$.issued_at');
  const expiresAt = normalizeTimestampField(obj.expires_at, '$.expires_at');
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    fail('INVALID_TIMESTAMP', 'expires_at must be after issued_at', '$.expires_at');
  }
  if (options.now) {
    if (Date.parse(expiresAt) <= options.now.getTime()) {
      fail('APPROVAL_EXPIRED', 'approval has expired', '$.expires_at');
    }
    if (Date.parse(issuedAt) > options.now.getTime() + 60_000) {
      fail('APPROVAL_NOT_YET_VALID', 'approval issued_at is in the future', '$.issued_at');
    }
  }
  const nonce = readString(obj.nonce, '$.nonce', { max: 128, pattern: NONCE_PATTERN });
  const signature = normalizeSignature(obj.signature, '$.signature');
  const binding: ApprovalBinding = {
    action,
    job_id: jobId,
    milestone_id: milestoneId,
    amount_minor: amount.toString(),
    currency,
    beneficiary_ids: uniqueBeneficiaries,
    wallet_id: walletId,
    terms_digest: termsDigest,
    policy_revision: policyRevision,
  };
  return {
    approval_id: approvalId,
    action,
    job_id: jobId,
    milestone_id: milestoneId,
    amount_minor: amount.toString(),
    currency,
    beneficiary_ids: uniqueBeneficiaries,
    wallet_id: walletId,
    terms_digest: termsDigest,
    policy_revision: policyRevision,
    approver_id: approverId,
    approver_kind: approverKind,
    decision,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce,
    signature,
    binding,
    input_digest: approvalBindingDigest(binding),
  };
}

// ---------------------------------------------------------------------------
// Deliveries, disputes, operations, obligations, principals
// ---------------------------------------------------------------------------

export interface DeliveryInput {
  milestone_id: string;
  evidence_refs: string[];
  evidence_digests: string[];
  execution_receipt_digest?: string | null;
  attestation_refs?: string[];
}

export interface DeliveryRecord {
  delivery_id: string;
  job_id: string;
  milestone_id: string;
  submitted_by: string;
  evidence_refs: string[];
  evidence_digests: string[];
  execution_receipt_digest: string | null;
  attestation_refs: string[];
  submitted_at: string;
  status: 'submitted' | 'superseded' | 'rejected' | 'accepted';
  supersedes_delivery_id: string | null;
}

export function validateDeliveryInput(
  input: unknown,
  milestone: { milestone_id: string; required_evidence_schema: JsonObject | null }
): DeliveryInput {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    ['milestone_id', 'evidence_refs', 'evidence_digests', 'execution_receipt_digest', 'attestation_refs'],
    '$'
  );
  requireKeys(obj, ['milestone_id', 'evidence_refs', 'evidence_digests'], '$');
  const milestoneId = normalizeId(obj.milestone_id, '$.milestone_id');
  if (milestoneId !== milestone.milestone_id) {
    fail('MILESTONE_MISMATCH', 'delivery milestone_id does not match the route', '$.milestone_id');
  }
  const evidenceRefs = readStringArray(obj.evidence_refs, '$.evidence_refs', {
    max: MAX_EVIDENCE_REFS,
    itemMax: 256,
  });
  if (!Array.isArray(obj.evidence_digests)) {
    fail('INVALID_TYPE', 'evidence_digests must be an array', '$.evidence_digests');
  }
  const rawDigests = obj.evidence_digests as unknown[];
  if (rawDigests.length > MAX_EVIDENCE_REFS) {
    fail('TOO_MANY', `at most ${MAX_EVIDENCE_REFS} evidence digests are allowed`, '$.evidence_digests');
  }
  const evidenceDigests = rawDigests.map((d, i) =>
    normalizeDigestRef(d, `$.evidence_digests[${i}]`)
  );
  if (evidenceRefs.length === 0 && evidenceDigests.length === 0) {
    fail('INVALID_VALUE', 'a delivery must carry evidence refs or digests', '$.evidence_refs');
  }
  const executionReceiptDigest =
    obj.execution_receipt_digest === undefined || obj.execution_receipt_digest === null
      ? null
      : normalizeDigestRef(obj.execution_receipt_digest, '$.execution_receipt_digest');
  const attestationRefs = readStringArray(obj.attestation_refs ?? [], '$.attestation_refs', {
    max: MAX_EVIDENCE_REFS,
    itemMax: 256,
  });
  return {
    milestone_id: milestoneId,
    evidence_refs: evidenceRefs,
    evidence_digests: evidenceDigests,
    execution_receipt_digest: executionReceiptDigest,
    attestation_refs: attestationRefs,
  };
}

export interface DisputeResolution {
  release_minor: string;
  refund_minor: string;
  rationale_ref: string;
  resolved_by: string;
  resolved_at: string;
}

export interface DisputeRecord {
  dispute_id: string;
  job_id: string;
  milestone_id: string;
  opened_by: string;
  opened_by_role: 'requester' | 'worker';
  reason: string;
  evidence_refs: string[];
  resolver_id: string;
  status: 'open' | 'resolution-pending' | 'resolved' | 'withdrawn';
  resolution: DisputeResolution | null;
  created_at: string;
  updated_at: string;
}

export interface DisputeInput {
  reason: string;
  evidence_refs: string[];
  resolver_id: string;
}

export function validateDisputeInput(input: unknown): DisputeInput {
  const obj = assertObject(input, '$');
  assertKnownKeys(obj, ['reason', 'evidence_refs', 'resolver_id'], '$');
  requireKeys(obj, ['reason', 'evidence_refs', 'resolver_id'], '$');
  return {
    reason: readString(obj.reason, '$.reason', { max: MAX_TEXT_LENGTH }),
    evidence_refs: readStringArray(obj.evidence_refs, '$.evidence_refs', {
      max: MAX_EVIDENCE_REFS,
      itemMax: 256,
    }),
    resolver_id: normalizeId(obj.resolver_id, '$.resolver_id'),
  };
}

export type OperationKind = 'fund' | 'release' | 'refund' | 'cancel' | 'dispute' | 'resolve';

export interface OperationRecord {
  operation_id: string;
  job_id: string;
  milestone_id: string | null;
  kind: OperationKind;
  status: OperationStatus;
  external_state: ExternalState;
  idempotency_key: string;
  request_digest: string;
  amount_minor: string | null;
  currency: string | null;
  reservation_ref: string | null;
  transaction_refs: string[];
  external_ref: string | null;
  reason_code: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface FundingObligation {
  obligation_id: string;
  job_id: string;
  milestone_id: string | null;
  wallet_id: string;
  cap_policy_revision: number;
  amount: Amount;
  beneficiary_allocations: BeneficiaryAllocation[];
  status: ObligationStatus;
  idempotency_scope: string;
  reservation_ref: string | null;
  transaction_refs: string[];
  created_at: string;
  updated_at: string;
  failure_reason: string | null;
}

export interface IdempotencyRecord {
  scope: string;
  key: string;
  request_hash: string;
  command: string;
  job_id: string | null;
  operation_id: string | null;
  response_status: number;
  response_body: JsonObject | null;
  created_at: string;
  updated_at: string;
}

export type PrincipalKind = PartyType | 'organization' | 'resolver' | 'verifier';
export const PRINCIPAL_KINDS: readonly PrincipalKind[] = [
  ...PARTY_TYPES,
  'organization',
  'resolver',
  'verifier',
];

export interface Principal {
  principal_id: string;
  kind: PrincipalKind;
  public_key_pem: string | null;
  wallet_id: string | null;
  controller_ref: string | null;
  display_name: string | null;
  created_at: string;
}

export interface PrincipalInput {
  principal_id: string;
  kind: PrincipalKind;
  public_key_pem?: string | null;
  wallet_id?: string | null;
  controller_ref?: string | null;
  display_name?: string | null;
}

export function validatePrincipalInput(input: unknown, now: Date): Principal {
  const obj = assertObject(input, '$');
  assertKnownKeys(
    obj,
    ['principal_id', 'kind', 'public_key_pem', 'wallet_id', 'controller_ref', 'display_name'],
    '$'
  );
  requireKeys(obj, ['principal_id', 'kind'], '$');
  const publicKeyPem = readOptionalString(obj.public_key_pem, '$.public_key_pem', { max: 4096 });
  if (publicKeyPem !== null && !publicKeyPem.includes('BEGIN PUBLIC KEY')) {
    fail('INVALID_VALUE', 'public_key_pem must be a PEM public key', '$.public_key_pem');
  }
  return {
    principal_id: normalizeId(obj.principal_id, '$.principal_id'),
    kind: readEnum(obj.kind, PRINCIPAL_KINDS, '$.kind'),
    public_key_pem: publicKeyPem,
    wallet_id:
      obj.wallet_id === undefined || obj.wallet_id === null
        ? null
        : normalizeId(obj.wallet_id, '$.wallet_id'),
    controller_ref: readOptionalString(obj.controller_ref, '$.controller_ref', { max: 256 }),
    display_name: readOptionalString(obj.display_name, '$.display_name', { max: 256 }),
    created_at: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Order projection records
// ---------------------------------------------------------------------------

export interface MilestoneRecord {
  milestone_id: string;
  title: string;
  amount: Amount;
  verification: MilestoneVerification;
  deadline: string | null;
  review_deadline: string | null;
  required_evidence_schema: JsonObject | null;
  state: MilestoneState;
  delivery_id: string | null;
  delivery_digest: string | null;
  verification_result: {
    decision: 'accepted' | 'rejected';
    verified_by: string;
    verified_at: string;
    reasons: string | null;
    evidence_refs: string[];
  } | null;
  released_amount_minor: string;
  refunded_amount_minor: string;
  dispute_id: string | null;
  release_operation_id: string | null;
  refund_operation_id: string | null;
  updated_at: string;
}

export interface ReservationSummary {
  reservation_ref: string;
  amount_minor: string;
  currency: string;
  released_minor: string;
  refunded_minor: string;
  pending_minor: string;
  remaining_minor: string;
}

export interface PublicJobProjection {
  public_job_id: string;
  title: string;
  summary: string;
  fulfillment_kind: FulfillmentKind;
  budget: { max_amount_minor: string; currency: string };
  jurisdictions: string[];
  party_types: PartyType[];
  milestone_count: number;
  delivery_deadline: string;
  review_deadline: string;
  zero_rake: true;
  platform_fee_minor: '0';
  payment_rail: string;
  visibility: 'public';
  published_at: string;
  expires_at: string;
  status: 'open' | 'closed';
}

export const PUBLIC_PROJECTION_KEYS: readonly string[] = [
  'public_job_id',
  'title',
  'summary',
  'fulfillment_kind',
  'budget',
  'jurisdictions',
  'party_types',
  'milestone_count',
  'delivery_deadline',
  'review_deadline',
  'zero_rake',
  'platform_fee_minor',
  'payment_rail',
  'visibility',
  'published_at',
  'expires_at',
  'status',
];

export function validatePublicSummary(input: unknown): { title: string; summary: string } {
  const obj = assertObject(input, '$');
  assertKnownKeys(obj, ['title', 'summary'], '$');
  requireKeys(obj, ['title', 'summary'], '$');
  return {
    title: readString(obj.title, '$.title', { max: 200 }),
    summary: readString(obj.summary, '$.summary', { max: 2000 }),
  };
}

export function validatePublicProjection(projection: unknown): PublicJobProjection {
  const obj = assertObject(projection, '$');
  assertKnownKeys(obj, PUBLIC_PROJECTION_KEYS, '$');
  requireKeys(obj, PUBLIC_PROJECTION_KEYS, '$');
  return projection as unknown as PublicJobProjection;
}

export interface RevisionRecord {
  revision: number;
  terms_digest: string;
  previous_revision_digest: string | null;
  created_at: string;
  created_by: string;
}

export interface LastOperationSummary {
  operation_id: string;
  kind: OperationKind;
  status: OperationStatus;
  external_state: ExternalState;
}

export interface JobOrder {
  schema_version: number;
  job_id: string;
  revision: number;
  terms_revision: number;
  created_at: string;
  created_by: string;
  updated_at: string;
  requester: JobRequester;
  terms: JobDocument;
  terms_digest: string;
  visibility: Visibility;
  job_state: JobState;
  funds_state: FundsState;
  execution_state: ExecutionState;
  accepted_bid_id: string | null;
  accepted_terms: AcceptedTerms | null;
  accepted_terms_digest: string | null;
  worker: BidWorker | null;
  milestones: MilestoneRecord[];
  escrow_ref: string | null;
  dispute_ref: string | null;
  reservation: ReservationSummary | null;
  public_projection: PublicJobProjection | null;
  public_job_id: string | null;
  revision_history: RevisionRecord[];
  last_operation: LastOperationSummary | null;
}

export type OrderEventType =
  | 'principal.registered'
  | 'job.created'
  | 'job.updated'
  | 'bid.submitted'
  | 'bid.status-changed'
  | 'approval.recorded'
  | 'approval.consumed'
  | 'delivery.submitted'
  | 'operation.created'
  | 'operation.updated'
  | 'obligation.updated'
  | 'dispute.opened'
  | 'dispute.updated'
  | 'idempotency.recorded'
  | 'public.job-published'
  | 'public.job-updated';

export interface OrderEvent {
  seq: number;
  event_id: string;
  job_id: string | null;
  type: OrderEventType;
  actor_id: string;
  actor_role: ActorRole;
  at: string;
  revision: number | null;
  payload: JsonObject;
  public: boolean;
  prev_hash: string;
  hash: string;
}

export interface PublicOrderEvent {
  seq: number;
  event_id: string;
  type: OrderEventType;
  at: string;
  payload: JsonObject;
  prev_hash: string;
  hash: string;
}

export interface ReceiptBundle {
  schema: typeof RECEIPT_SCHEMA;
  job_id: string;
  generated_at: string;
  terms: {
    terms_digest: string;
    terms_revision: number;
    accepted_terms_digest: string | null;
    bid_id: string | null;
    bid_digest: string | null;
  };
  execution: {
    execution_state: ExecutionState;
    deliveries: DeliveryRecord[];
    verification_results: Array<{
      milestone_id: string;
      decision: 'accepted' | 'rejected';
      verified_by: string;
      verified_at: string;
      reasons: string | null;
      evidence_refs: string[];
    }>;
  };
  financial: {
    funds_state: FundsState;
    obligations: FundingObligation[];
    operations: OperationRecord[];
    ledger_transaction_refs: string[];
    external_state: ExternalState;
    zero_rake: {
      platform_fee_minor: '0';
      beneficiary_allocations: BeneficiaryAllocation[];
      third_party_costs: Array<{ kind: string; amount_minor: string; currency: string; ref: string | null }>;
      conservation: {
        accepted_amount_minor: string;
        allocated_minor: string;
        released_minor: string;
        refunded_minor: string;
        remaining_minor: string;
      };
    };
    paid: boolean;
  };
  approvals: ApprovalDecision[];
  disputes: DisputeRecord[];
  events: {
    last_seq: number;
    chain_head: string;
    chain_valid: boolean;
  };
}
