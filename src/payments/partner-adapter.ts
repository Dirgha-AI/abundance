/**
 * Partner adapter interface: authorise -> settle -> confirm, behind one
 * receipt.
 *
 * A payment can reach settlement through more than one kind of partner: a
 * custodian that holds and moves the assets, or a fiat ramp that buys/sells
 * across the fiat boundary. Callers must not care which one is wired in, so
 * both sit behind the single `PartnerAdapter` interface below and every
 * operation returns the same typed results. In particular the receipt a
 * caller books is built by one canonical builder (`buildPartnerReceipt`)
 * shared by both adapters: swapping the partner cannot add, drop, rename or
 * retype a receipt field. Partner-specific ids (custody references, ramp
 * references) are normalised into the one `externalReference` field and
 * nothing partner-shaped leaks into the receipt.
 *
 * Fail-closed contract (the same house rule as `safe-protocol.ts` and the
 * ERC-4337 smart-account client):
 *   - No partner client configured (or an incomplete one) -> every operation
 *     throws PARTNER_UNCONFIGURED; `configured` is false. An unconfigured
 *     adapter never returns a fake success.
 *   - Malformed request -> PARTNER_INVALID_REQUEST (thrown, nothing booked).
 *   - Partner unreachable / reply malformed -> PARTNER_RPC_ERROR (thrown).
 *   - Partner declines, authorisation missing/expired/consumed, or
 *     confirmation pending/absent/failed -> a typed refusal result carrying
 *     a machine-readable `code`; the partner's settle/confirm entry point is
 *     not called for a refusal decided locally.
 *
 * Lifecycle, enforced per adapter instance:
 *   - settle requires an authorisation this instance issued for the same
 *     payment (paymentId, entityId, payer, payee, amount, currency and
 *     reference), still unexpired and unconsumed. The ledger stores the
 *     full authorised request, and the receipt is built from that stored
 *     authorisation — never from the settle request alone.
 *   - a successful settle consumes the authorisation (replay is refused);
 *     a refused settle does not.
 *   - re-authorising an already-settled paymentId is refused, and
 *     re-authorising a live paymentId with different parties/amount does
 *     not return the cached authorisation for the original payment.
 *   - confirm asks the partner about the receipt's `externalReference` and
 *     returns the caller's own receipt fields plus the confirmation verdict;
 *     amounts/payees are never taken from a partner reply.
 *
 * This module defines the seam and two implementations over injected partner
 * clients. It ships no real partner credentials and no network code: wiring
 * a concrete custodian or ramp means supplying its client (the raw response
 * shapes below are the slice each adapter consumes).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PartnerAdapterKind = 'custodian' | 'fiat-ramp';

/** One payment intent, in the units the rest of the ledger uses. */
export interface PartnerPaymentRequest {
  /** Caller-chosen idempotency key; one payment per paymentId. */
  paymentId: string;
  entityId: string;
  payer: string;
  payee: string;
  /** Amount in micro-units (6 decimals), matching the session-key ledger. */
  amountMicro: number;
  currency: string;
  reference?: string;
}

export interface PartnerAuthorisation {
  paymentId: string;
  /** Partner-issued authorisation id (normalised; partner flavour hidden). */
  authorisationId: string;
  /** ISO timestamp after which settle refuses; absent = no expiry given. */
  expiresAt?: string;
}

/**
 * The one receipt shape, identical for every adapter. Keys are fixed by
 * `buildPartnerReceipt`; `PARTNER_RECEIPT_KEYS` lists them in order.
 */
export interface PartnerReceipt {
  paymentId: string;
  entityId: string;
  payer: string;
  payee: string;
  amountMicro: number;
  currency: string;
  reference: string | null;
  /** Partner's settlement reference, normalised across adapter kinds. */
  externalReference: string;
  status: 'settled' | 'confirmed';
  settledAt: string;
  confirmedAt: string | null;
}

export const PARTNER_RECEIPT_KEYS = [
  'paymentId',
  'entityId',
  'payer',
  'payee',
  'amountMicro',
  'currency',
  'reference',
  'externalReference',
  'status',
  'settledAt',
  'confirmedAt',
] as const;

/** Machine-readable codes for refusals and thrown adapter errors. */
export type PartnerErrorCode =
  | 'PARTNER_UNCONFIGURED'
  | 'PARTNER_INVALID_REQUEST'
  | 'PARTNER_RPC_ERROR'
  | 'PARTNER_NOT_AUTHORISED'
  | 'PARTNER_AUTHORISATION_EXPIRED'
  | 'PARTNER_REFUSED'
  | 'PARTNER_CONFIRMATION_PENDING'
  | 'PARTNER_NOT_FOUND'
  | 'PARTNER_CONFIRMATION_FAILED';

export class PartnerAdapterError extends Error {
  readonly code: PartnerErrorCode;

  constructor(code: PartnerErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'PartnerAdapterError';
    this.code = code;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export type AuthoriseResult =
  | { authorised: true; authorisation: PartnerAuthorisation }
  | { authorised: false; code: PartnerErrorCode; reason: string };

export type SettleResult =
  | { settled: true; receipt: PartnerReceipt }
  | { settled: false; code: PartnerErrorCode; reason: string };

export type ConfirmResult =
  | { confirmed: true; receipt: PartnerReceipt }
  | { confirmed: false; code: PartnerErrorCode; reason: string };

/**
 * The partner seam. `kind`/`configured` are introspection only — results
 * never depend on them, which is the point: callers program against the
 * operations and the receipt, not the partner.
 */
export interface PartnerAdapter {
  readonly kind: PartnerAdapterKind;
  readonly configured: boolean;
  authorise(request: PartnerPaymentRequest): Promise<AuthoriseResult>;
  settle(
    request: PartnerPaymentRequest,
    authorisation: PartnerAuthorisation
  ): Promise<SettleResult>;
  confirm(receipt: PartnerReceipt): Promise<ConfirmResult>;
}

// ---------------------------------------------------------------------------
// Raw partner client slices (what each adapter consumes from its partner)
// ---------------------------------------------------------------------------

type PartnerConfirmationState = 'confirmed' | 'pending' | 'not_found' | 'failed';

/** Custodian-flavoured raw replies. Names are the custodian's, not ours. */
export interface CustodianAuthoriseResponse {
  authorisationId?: string;
  expiresAt?: string;
  refusalReason?: string;
}
export interface CustodianSettleResponse {
  custodyReference?: string;
  settledAt?: string;
  refusalReason?: string;
}
export interface CustodianConfirmResponse {
  state?: PartnerConfirmationState;
  confirmedAt?: string;
}
export interface CustodianClient {
  authorisePayment(args: PartnerPaymentRequest): Promise<CustodianAuthoriseResponse>;
  settlePayment(args: {
    paymentId: string;
    authorisationId: string;
    amountMicro: number;
    currency: string;
  }): Promise<CustodianSettleResponse>;
  confirmPayment(externalReference: string): Promise<CustodianConfirmResponse>;
}

/** Fiat-ramp-flavoured raw replies. Deliberately different names/shapes. */
export interface FiatRampAuthoriseResponse {
  rampAuthorisationId?: string;
  quoteExpiresAt?: string;
  refusalReason?: string;
}
export interface FiatRampSettleResponse {
  rampReference?: string;
  settledAt?: string;
  refusalReason?: string;
}
export interface FiatRampConfirmResponse {
  status?: PartnerConfirmationState;
  confirmedAt?: string;
}
export interface FiatRampClient {
  authoriseRamp(args: PartnerPaymentRequest): Promise<FiatRampAuthoriseResponse>;
  settleRamp(args: {
    paymentId: string;
    authorisationId: string;
    amountMicro: number;
    currency: string;
  }): Promise<FiatRampSettleResponse>;
  confirmRamp(externalReference: string): Promise<FiatRampConfirmResponse>;
}

export interface PartnerAdapterOptions {
  /** Clock override (ISO strings); production uses the wall clock. */
  now?: () => string;
}

// ---------------------------------------------------------------------------
// Validation (thrown PartnerAdapterError; nothing is booked on a throw)
// ---------------------------------------------------------------------------

function invalidRequest(message: string): PartnerAdapterError {
  return new PartnerAdapterError('PARTNER_INVALID_REQUEST', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validatePaymentRequest(request: PartnerPaymentRequest): void {
  if (!request || typeof request !== 'object') {
    throw invalidRequest('payment request is required');
  }
  for (const field of ['paymentId', 'entityId', 'payer', 'payee', 'currency'] as const) {
    if (!isNonEmptyString(request[field])) {
      throw invalidRequest(`${field} must be a non-empty string`);
    }
  }
  if (!Number.isSafeInteger(request.amountMicro) || request.amountMicro <= 0) {
    throw invalidRequest(
      `amountMicro must be a positive safe integer, got ${String(request.amountMicro)}`
    );
  }
  if (request.reference !== undefined && typeof request.reference !== 'string') {
    throw invalidRequest('reference must be a string when present');
  }
}

function validateReceiptForConfirm(receipt: PartnerReceipt): void {
  if (!receipt || typeof receipt !== 'object') {
    throw invalidRequest('receipt is required');
  }
  if (!isNonEmptyString(receipt.paymentId)) {
    throw invalidRequest('receipt.paymentId must be a non-empty string');
  }
  if (!isNonEmptyString(receipt.externalReference)) {
    throw invalidRequest('receipt.externalReference must be a non-empty string');
  }
  if (!Number.isSafeInteger(receipt.amountMicro) || receipt.amountMicro <= 0) {
    throw invalidRequest('receipt.amountMicro must be a positive safe integer');
  }
  if (receipt.status !== 'settled' && receipt.status !== 'confirmed') {
    throw invalidRequest(`receipt.status must be settled or confirmed, got ${String(receipt.status)}`);
  }
}

/** A partner-supplied timestamp must parse, or the reply is malformed. */
function requireValidTimestamp(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isNonEmptyString(value) || Number.isNaN(Date.parse(value))) {
    throw new PartnerAdapterError(
      'PARTNER_RPC_ERROR',
      `Partner returned a malformed ${field}: ${String(value)}`
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Canonical receipt — the single builder both adapters share
// ---------------------------------------------------------------------------

export function buildPartnerReceipt(args: {
  request: PartnerPaymentRequest;
  externalReference: string;
  settledAt: string;
}): PartnerReceipt {
  const { request } = args;
  return {
    paymentId: request.paymentId,
    entityId: request.entityId,
    payer: request.payer,
    payee: request.payee,
    amountMicro: request.amountMicro,
    currency: request.currency,
    reference: request.reference ?? null,
    externalReference: args.externalReference,
    status: 'settled',
    settledAt: args.settledAt,
    confirmedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Shared lifecycle (authorise/settle/confirm) over normalised raw outcomes
// ---------------------------------------------------------------------------

type RawAuthoriseOutcome =
  | { authorisationId: string; expiresAt?: string }
  | { refusalReason: string };

type RawSettleOutcome =
  | { externalReference: string; settledAt?: string }
  | { refusalReason: string };

interface LedgerEntry {
  authorisation: PartnerAuthorisation;
  /** The full payment as authorised (snapshot); settle/receipt bind to this. */
  request: PartnerPaymentRequest;
  consumed: boolean;
}

/** Two requests are the same payment only if every booked field matches. */
function samePayment(a: PartnerPaymentRequest, b: PartnerPaymentRequest): boolean {
  return (
    a.paymentId === b.paymentId &&
    a.entityId === b.entityId &&
    a.payer === b.payer &&
    a.payee === b.payee &&
    a.amountMicro === b.amountMicro &&
    a.currency === b.currency &&
    (a.reference ?? null) === (b.reference ?? null)
  );
}

abstract class BasePartnerAdapter implements PartnerAdapter {
  abstract readonly kind: PartnerAdapterKind;
  readonly configured: boolean;
  private readonly now: () => string;
  private readonly ledger = new Map<string, LedgerEntry>();

  protected constructor(clientConfigured: boolean, options?: PartnerAdapterOptions) {
    this.configured = clientConfigured;
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  protected abstract rawAuthorise(request: PartnerPaymentRequest): Promise<RawAuthoriseOutcome>;
  protected abstract rawSettle(args: {
    paymentId: string;
    authorisationId: string;
    amountMicro: number;
    currency: string;
  }): Promise<RawSettleOutcome>;
  protected abstract rawConfirm(
    externalReference: string
  ): Promise<{ state: PartnerConfirmationState; confirmedAt?: string }>;

  private requireConfigured(): void {
    if (!this.configured) {
      throw new PartnerAdapterError(
        'PARTNER_UNCONFIGURED',
        `No ${this.kind} partner client configured; refusing to fabricate a ` +
          'payment outcome. Supply a client to enable this adapter.'
      );
    }
  }

  /** Partner calls: any throw becomes PARTNER_RPC_ERROR, never a success. */
  private async callPartner<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      const result = await fn();
      if (!result || typeof result !== 'object') {
        throw new PartnerAdapterError(
          'PARTNER_RPC_ERROR',
          `Partner ${operation} returned a malformed (empty) response`
        );
      }
      return result;
    } catch (err) {
      if (err instanceof PartnerAdapterError) throw err;
      throw new PartnerAdapterError('PARTNER_RPC_ERROR', `Partner ${operation} failed`, err);
    }
  }

  private isExpired(authorisation: PartnerAuthorisation): boolean {
    return (
      authorisation.expiresAt !== undefined &&
      Date.parse(authorisation.expiresAt) <= Date.parse(this.now())
    );
  }

  async authorise(request: PartnerPaymentRequest): Promise<AuthoriseResult> {
    this.requireConfigured();
    validatePaymentRequest(request);

    const existing = this.ledger.get(request.paymentId);
    if (existing) {
      if (existing.consumed) {
        return {
          authorised: false,
          code: 'PARTNER_NOT_AUTHORISED',
          reason: `paymentId ${request.paymentId} was already settled through this adapter; refusing to authorise it again`,
        };
      }
      if (!this.isExpired(existing.authorisation)) {
        // Idempotent re-authorise is only safe for the identical payment.
        // A changed party/amount must never be handed the cached
        // authorisation for the original payment.
        if (!samePayment(existing.request, request)) {
          return {
            authorised: false,
            code: 'PARTNER_NOT_AUTHORISED',
            reason:
              `paymentId ${request.paymentId} was authorised for a different ` +
              'entity/payer/payee/amount/currency; refusing to return that ' +
              'authorisation for a changed payment',
          };
        }
        return { authorised: true, authorisation: existing.authorisation };
      }
      this.ledger.delete(request.paymentId);
    }

    const raw = await this.callPartner('authorisation', () => this.rawAuthorise(request));
    if ('refusalReason' in raw) {
      return { authorised: false, code: 'PARTNER_REFUSED', reason: raw.refusalReason };
    }
    if (!isNonEmptyString(raw.authorisationId)) {
      throw new PartnerAdapterError(
        'PARTNER_RPC_ERROR',
        'Partner authorisation response carries no authorisationId and no refusal reason'
      );
    }
    requireValidTimestamp(raw.expiresAt, 'authorisation expiry');

    const authorisation: PartnerAuthorisation = {
      paymentId: request.paymentId,
      authorisationId: raw.authorisationId,
      ...(raw.expiresAt !== undefined ? { expiresAt: raw.expiresAt } : {}),
    };
    this.ledger.set(request.paymentId, {
      authorisation,
      request: { ...request },
      consumed: false,
    });
    return { authorised: true, authorisation };
  }

  async settle(
    request: PartnerPaymentRequest,
    authorisation: PartnerAuthorisation
  ): Promise<SettleResult> {
    this.requireConfigured();
    validatePaymentRequest(request);
    if (!authorisation || typeof authorisation !== 'object') {
      return {
        settled: false,
        code: 'PARTNER_NOT_AUTHORISED',
        reason: 'settle requires an authorisation issued by this adapter',
      };
    }

    const entry = this.ledger.get(request.paymentId);
    if (!entry || entry.consumed) {
      return {
        settled: false,
        code: 'PARTNER_NOT_AUTHORISED',
        reason: entry?.consumed
          ? `authorisation for ${request.paymentId} was already consumed by a settlement`
          : `no authorisation for ${request.paymentId} was issued by this adapter; authorise before settling`,
      };
    }
    if (
      authorisation.paymentId !== request.paymentId ||
      authorisation.authorisationId !== entry.authorisation.authorisationId
    ) {
      return {
        settled: false,
        code: 'PARTNER_NOT_AUTHORISED',
        reason: 'supplied authorisation does not match the authorisation issued for this payment',
      };
    }
    if (!samePayment(entry.request, request)) {
      return {
        settled: false,
        code: 'PARTNER_NOT_AUTHORISED',
        reason:
          'settlement request differs from the authorised payment ' +
          '(entity/payer/payee/amount/currency/reference); refusing to settle a changed payment',
      };
    }
    if (this.isExpired(entry.authorisation)) {
      return {
        settled: false,
        code: 'PARTNER_AUTHORISATION_EXPIRED',
        reason: `authorisation for ${request.paymentId} expired at ${entry.authorisation.expiresAt}; re-authorise before settling`,
      };
    }

    const raw = await this.callPartner('settlement', () =>
      this.rawSettle({
        paymentId: entry.request.paymentId,
        authorisationId: entry.authorisation.authorisationId,
        amountMicro: entry.request.amountMicro,
        currency: entry.request.currency,
      })
    );
    if ('refusalReason' in raw) {
      // A refused settle does not consume the authorisation.
      return { settled: false, code: 'PARTNER_REFUSED', reason: raw.refusalReason };
    }
    if (!isNonEmptyString(raw.externalReference)) {
      throw new PartnerAdapterError(
        'PARTNER_RPC_ERROR',
        'Partner settlement response carries no reference and no refusal reason'
      );
    }
    const settledAt = requireValidTimestamp(raw.settledAt, 'settlement timestamp') ?? this.now();

    entry.consumed = true;
    return {
      settled: true,
      // The receipt is built from the authorised payment stored in the
      // ledger, not from the settle request: the receipt is bound to
      // what was authorised even if a caller tampers with settle input.
      receipt: buildPartnerReceipt({
        request: entry.request,
        externalReference: raw.externalReference,
        settledAt,
      }),
    };
  }

  async confirm(receipt: PartnerReceipt): Promise<ConfirmResult> {
    this.requireConfigured();
    validateReceiptForConfirm(receipt);

    const raw = await this.callPartner('confirmation', () =>
      this.rawConfirm(receipt.externalReference)
    );
    requireValidTimestamp(raw.confirmedAt, 'confirmation timestamp');

    switch (raw.state) {
      case 'confirmed': {
        const confirmed: PartnerReceipt = {
          ...receipt,
          status: 'confirmed',
          confirmedAt: raw.confirmedAt ?? receipt.confirmedAt ?? this.now(),
        };
        return { confirmed: true, receipt: confirmed };
      }
      case 'pending':
        return {
          confirmed: false,
          code: 'PARTNER_CONFIRMATION_PENDING',
          reason: `partner has not confirmed ${receipt.externalReference} yet`,
        };
      case 'not_found':
        return {
          confirmed: false,
          code: 'PARTNER_NOT_FOUND',
          reason: `partner knows no settlement with reference ${receipt.externalReference}`,
        };
      case 'failed':
        return {
          confirmed: false,
          code: 'PARTNER_CONFIRMATION_FAILED',
          reason: `partner reports settlement ${receipt.externalReference} failed`,
        };
      default:
        throw new PartnerAdapterError(
          'PARTNER_RPC_ERROR',
          `Partner confirmation returned an unknown state: ${String((raw as { state?: unknown }).state)}`
        );
    }
  }
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

function hasMethods<T extends object>(client: T | undefined, methods: string[]): boolean {
  if (!client) return false;
  const record = client as unknown as Record<string, unknown>;
  return methods.every((method) => typeof record[method] === 'function');
}

/**
 * Custodian partner: the partner holds/moves assets; its replies carry
 * custody references. Mapping to the canonical shapes happens here and
 * nowhere else — callers see only `PartnerAdapter` results.
 */
export class CustodianPartnerAdapter extends BasePartnerAdapter {
  readonly kind = 'custodian' as const;
  private readonly client?: CustodianClient;

  constructor(client?: CustodianClient, options?: PartnerAdapterOptions) {
    const usable = hasMethods(client, ['authorisePayment', 'settlePayment', 'confirmPayment'])
      ? client
      : undefined;
    super(usable !== undefined, options);
    this.client = usable;
  }

  protected override async rawAuthorise(
    request: PartnerPaymentRequest
  ): Promise<RawAuthoriseOutcome> {
    const res = await this.client!.authorisePayment(request);
    if (isNonEmptyString(res?.refusalReason)) return { refusalReason: res.refusalReason };
    return { authorisationId: res?.authorisationId ?? '', expiresAt: res?.expiresAt };
  }

  protected override async rawSettle(args: {
    paymentId: string;
    authorisationId: string;
    amountMicro: number;
    currency: string;
  }): Promise<RawSettleOutcome> {
    const res = await this.client!.settlePayment(args);
    if (isNonEmptyString(res?.refusalReason)) return { refusalReason: res.refusalReason };
    return { externalReference: res?.custodyReference ?? '', settledAt: res?.settledAt };
  }

  protected override async rawConfirm(
    externalReference: string
  ): Promise<{ state: PartnerConfirmationState; confirmedAt?: string }> {
    const res = await this.client!.confirmPayment(externalReference);
    return { state: res?.state as PartnerConfirmationState, confirmedAt: res?.confirmedAt };
  }
}

/**
 * Fiat-ramp partner: the partner converts across the fiat boundary; its
 * replies carry ramp/quote references. Behind the same interface, the same
 * results, the same receipt.
 */
export class FiatRampPartnerAdapter extends BasePartnerAdapter {
  readonly kind = 'fiat-ramp' as const;
  private readonly client?: FiatRampClient;

  constructor(client?: FiatRampClient, options?: PartnerAdapterOptions) {
    const usable = hasMethods(client, ['authoriseRamp', 'settleRamp', 'confirmRamp'])
      ? client
      : undefined;
    super(usable !== undefined, options);
    this.client = usable;
  }

  protected override async rawAuthorise(
    request: PartnerPaymentRequest
  ): Promise<RawAuthoriseOutcome> {
    const res = await this.client!.authoriseRamp(request);
    if (isNonEmptyString(res?.refusalReason)) return { refusalReason: res.refusalReason };
    return { authorisationId: res?.rampAuthorisationId ?? '', expiresAt: res?.quoteExpiresAt };
  }

  protected override async rawSettle(args: {
    paymentId: string;
    authorisationId: string;
    amountMicro: number;
    currency: string;
  }): Promise<RawSettleOutcome> {
    const res = await this.client!.settleRamp(args);
    if (isNonEmptyString(res?.refusalReason)) return { refusalReason: res.refusalReason };
    return { externalReference: res?.rampReference ?? '', settledAt: res?.settledAt };
  }

  protected override async rawConfirm(
    externalReference: string
  ): Promise<{ state: PartnerConfirmationState; confirmedAt?: string }> {
    const res = await this.client!.confirmRamp(externalReference);
    return { state: res?.status as PartnerConfirmationState, confirmedAt: res?.confirmedAt };
  }
}
