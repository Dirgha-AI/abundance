/**
 * x402 `payment-identifier` extension — client-supplied idempotency keys.
 *
 * The client attaches `extensions["payment-identifier"].info.id` (16–128
 * characters of `[A-Za-z0-9_-]`) to its `PaymentPayload`. The resource server
 * binds the id to a normalized fingerprint of the paid operation:
 *
 *   - new id                          → process normally, cache the response
 *   - same id, same fingerprint       → return the cached response
 *   - same id, different fingerprint  → 409 Conflict (never a second operation)
 *   - `required: true`, no id         → 400 Bad Request
 *
 * The id is scoped by tenant/route so one backend serving several paid
 * resources cannot collide ids across them. Two stores implement the same
 * contract: an in-process store for tests and the dev daemon, and a Postgres
 * store in `x402_payment_identifiers` for durable deployments.
 */

import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { PaymentPayload } from '@x402/core/types';
import { getPool } from '../db/pool.js';

export const PAYMENT_IDENTIFIER = 'payment-identifier';
export const PAYMENT_ID_MIN_LENGTH = 16;
export const PAYMENT_ID_MAX_LENGTH = 128;
export const PAYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export interface PaymentIdentifierInfo {
  required: boolean;
  id?: string;
}

export interface PaymentIdentifierExtension {
  info: PaymentIdentifierInfo;
  schema: Record<string, unknown>;
}

const PAYMENT_IDENTIFIER_SCHEMA: Record<string, unknown> = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    required: { type: 'boolean' },
    id: { type: 'string', minLength: PAYMENT_ID_MIN_LENGTH, maxLength: PAYMENT_ID_MAX_LENGTH },
  },
  required: ['required'],
};

/** Advertise the extension in `PaymentRequired.extensions`. */
export function declarePaymentIdentifierExtension(
  required = false
): Record<string, PaymentIdentifierExtension> {
  return {
    [PAYMENT_IDENTIFIER]: {
      info: { required },
      schema: PAYMENT_IDENTIFIER_SCHEMA,
    },
  };
}

/** Whether a value is a well-formed payment identifier. */
export function isValidPaymentId(value: unknown): value is string {
  return typeof value === 'string' && PAYMENT_ID_PATTERN.test(value);
}

export interface ExtractedPaymentIdentifier {
  /** Whether the payload carried an id at all. */
  present: boolean;
  id?: string;
  /** The server-required flag echoed by the client. */
  required: boolean;
  /** Whether the id (when present) is well-formed. */
  valid: boolean;
}

/** Read the extension from a decoded `PaymentPayload`. */
export function extractPaymentIdentifier(
  payload: PaymentPayload | null | undefined
): ExtractedPaymentIdentifier {
  const extensions = payload?.extensions as
    | Record<string, { info?: { id?: unknown; required?: unknown } } | undefined>
    | undefined;
  const info = extensions?.[PAYMENT_IDENTIFIER]?.info;
  const required = info?.required === true;
  if (!info || info.id === undefined || info.id === null || info.id === '') {
    return { present: false, required, valid: !required };
  }
  return {
    present: true,
    id: String(info.id),
    required,
    valid: isValidPaymentId(info.id),
  };
}

export interface PaymentIdentifierProblem {
  status: 400;
  error: 'invalid_payment_identifier';
  message: string;
}

/**
 * The 400 problem for a missing required id or a malformed id, or null when
 * the request may proceed. `requiredOverride` lets the server enforce its own
 * policy regardless of what the client echoed.
 */
export function paymentIdentifierProblem(
  extracted: ExtractedPaymentIdentifier,
  requiredOverride?: boolean
): PaymentIdentifierProblem | null {
  const required = requiredOverride ?? extracted.required;
  if (!extracted.present) {
    return required
      ? {
          status: 400,
          error: 'invalid_payment_identifier',
          message: 'payment-identifier is required for this resource',
        }
      : null;
  }
  if (!extracted.valid) {
    return {
      status: 400,
      error: 'invalid_payment_identifier',
      message: `payment-identifier id must be ${PAYMENT_ID_MIN_LENGTH}-${PAYMENT_ID_MAX_LENGTH} characters of [A-Za-z0-9_-]`,
    };
  }
  return null;
}

export interface PaymentFingerprintInput {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  /** Resource path or URL the payment buys. */
  resource: string;
  method?: string;
  /** Application-level operation or order identifier, when one exists. */
  operationId?: string;
  /** Digest of the signed payload, so a replay must present the same payment. */
  payloadDigest?: string;
}

/**
 * Normalized fingerprint of the paid operation. Covers the terms that make the
 * request unique (scheme, network, asset, amount, payTo, resource, method) so
 * the same id with different terms is a conflict rather than a cache hit.
 */
export function paymentFingerprint(input: PaymentFingerprintInput): string {
  const canonical = JSON.stringify({
    scheme: input.scheme,
    network: input.network,
    asset: input.asset.toLowerCase(),
    amount: String(input.amount),
    payTo: input.payTo.toLowerCase(),
    resource: input.resource,
    method: (input.method ?? 'GET').toUpperCase(),
    operationId: input.operationId ?? null,
    payloadDigest: input.payloadDigest ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Digest of the signed payment payload. Binding it into the fingerprint means
 * a cached response is only replayed to the holder of the same signed payment,
 * never to another caller who merely knows the id.
 */
export function payloadDigest(payload: PaymentPayload | null | undefined): string {
  return createHash('sha256').update(JSON.stringify(payload?.payload ?? null)).digest('hex');
}

export interface X402IdempotencyRecord {
  fingerprint: string;
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  createdAt: string;
  completedAt?: string;
}

export type X402IdempotencyLookup =
  | { kind: 'new' }
  | { kind: 'replay'; record: X402IdempotencyRecord }
  | { kind: 'conflict'; existingFingerprint: string }
  | { kind: 'in_progress' };

export interface X402IdempotencyStore {
  readonly kind: 'memory' | 'postgres';
  /** Claim an id for processing, or report the cached/conflicting state. */
  claim(scope: string, id: string, fingerprint: string): Promise<X402IdempotencyLookup>;
  /** Store the completed response for an id claimed by this request. */
  complete(scope: string, id: string, record: X402IdempotencyRecord): Promise<void>;
  /** Release a claim that did not produce a response (failed settlement). */
  release(scope: string, id: string): Promise<void>;
  /** Clear every record (tests only). */
  reset(): void | Promise<void>;
}

interface MemoryEntry {
  fingerprint: string;
  state: 'in_flight' | 'complete';
  claimedAt: number;
  record?: X402IdempotencyRecord;
}

/** How long an in-flight claim may sit before a retry may take it over. */
export const DEFAULT_IDEMPOTENCY_STALE_MS = 5 * 60 * 1000;

/** In-process store. Development and tests only: a restart forgets every id. */
export class InMemoryX402IdempotencyStore implements X402IdempotencyStore {
  readonly kind = 'memory' as const;
  private readonly entries = new Map<string, MemoryEntry>();

  constructor(private readonly staleAfterMs: number = DEFAULT_IDEMPOTENCY_STALE_MS) {}

  private key(scope: string, id: string): string {
    return `${scope}\u0000${id}`;
  }

  async claim(scope: string, id: string, fingerprint: string): Promise<X402IdempotencyLookup> {
    const key = this.key(scope, id);
    const existing = this.entries.get(key);
    if (!existing) {
      this.entries.set(key, { fingerprint, state: 'in_flight', claimedAt: Date.now() });
      return { kind: 'new' };
    }
    if (existing.state === 'in_flight' && Date.now() - existing.claimedAt > this.staleAfterMs) {
      // A crashed or failed request left the claim behind; let a retry take it.
      this.entries.set(key, { fingerprint, state: 'in_flight', claimedAt: Date.now() });
      return { kind: 'new' };
    }
    if (existing.fingerprint !== fingerprint) {
      return { kind: 'conflict', existingFingerprint: existing.fingerprint };
    }
    if (existing.state === 'in_flight') return { kind: 'in_progress' };
    return { kind: 'replay', record: existing.record! };
  }

  async complete(scope: string, id: string, record: X402IdempotencyRecord): Promise<void> {
    const key = this.key(scope, id);
    const existing = this.entries.get(key);
    // Only the current in-flight claim for these terms may complete: a slow
    // request whose stale claim was taken over must not clobber the new claim.
    if (!existing || existing.state !== 'in_flight' || existing.fingerprint !== record.fingerprint) {
      return;
    }
    this.entries.set(key, {
      fingerprint: record.fingerprint,
      state: 'complete',
      claimedAt: Date.now(),
      record,
    });
  }

  async release(scope: string, id: string): Promise<void> {
    const key = this.key(scope, id);
    const existing = this.entries.get(key);
    if (existing?.state === 'in_flight') this.entries.delete(key);
  }

  reset(): void {
    this.entries.clear();
  }
}

/**
 * Durable store: one row per (scope, identifier) in `x402_payment_identifiers`.
 * The primary key makes the claim atomic across replicas.
 */
export class PostgresX402IdempotencyStore implements X402IdempotencyStore {
  readonly kind = 'postgres' as const;

  constructor(
    private readonly pool: Pool,
    private readonly staleAfterMs: number = DEFAULT_IDEMPOTENCY_STALE_MS
  ) {}

  async claim(scope: string, id: string, fingerprint: string): Promise<X402IdempotencyLookup> {
    const inserted = await this.pool.query(
      `INSERT INTO x402_payment_identifiers (scope, identifier, fingerprint, state)
       VALUES ($1, $2, $3, 'in_flight')
       ON CONFLICT (scope, identifier) DO NOTHING
       RETURNING identifier`,
      [scope, id, fingerprint]
    );
    if ((inserted.rowCount ?? 0) > 0) return { kind: 'new' };

    // A crashed or failed request can leave an in_flight row behind; a retry
    // after the stale window takes it over instead of being stuck forever.
    const takenOver = await this.pool.query(
      `UPDATE x402_payment_identifiers
       SET fingerprint = $3, created_at = NOW()
       WHERE scope = $1 AND identifier = $2 AND state = 'in_flight'
         AND created_at < NOW() - ($4 * interval '1 millisecond')
       RETURNING identifier`,
      [scope, id, fingerprint, this.staleAfterMs]
    );
    if ((takenOver.rowCount ?? 0) > 0) return { kind: 'new' };

    const existing = await this.pool.query<{
      fingerprint: string;
      state: 'in_flight' | 'complete';
      response_status: number | null;
      response_body: unknown;
      response_headers: Record<string, string> | null;
      created_at: string;
      completed_at: string | null;
    }>(
      `SELECT fingerprint, state, response_status, response_body, response_headers, created_at, completed_at
       FROM x402_payment_identifiers WHERE scope = $1 AND identifier = $2`,
      [scope, id]
    );
    const row = existing.rows[0];
    if (!row) return { kind: 'new' };
    if (row.fingerprint !== fingerprint) {
      return { kind: 'conflict', existingFingerprint: row.fingerprint };
    }
    if (row.state === 'in_flight') return { kind: 'in_progress' };
    return {
      kind: 'replay',
      record: {
        fingerprint: row.fingerprint,
        status: row.response_status ?? 200,
        body: row.response_body,
        ...(row.response_headers ? { headers: row.response_headers } : {}),
        createdAt: row.created_at,
        ...(row.completed_at ? { completedAt: row.completed_at } : {}),
      },
    };
  }

  async complete(scope: string, id: string, record: X402IdempotencyRecord): Promise<void> {
    // Guarded on the claim still being in flight for the same terms: a slow
    // request whose stale claim was taken over must not clobber the new claim.
    await this.pool.query(
      `UPDATE x402_payment_identifiers
       SET state = 'complete', response_status = $3, response_body = $4, response_headers = $5, completed_at = NOW()
       WHERE scope = $1 AND identifier = $2 AND state = 'in_flight' AND fingerprint = $6`,
      [
        scope,
        id,
        record.status,
        JSON.stringify(record.body),
        JSON.stringify(record.headers ?? {}),
        record.fingerprint,
      ]
    );
  }

  async release(scope: string, id: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM x402_payment_identifiers WHERE scope = $1 AND identifier = $2 AND state = 'in_flight'`,
      [scope, id]
    );
  }

  async reset(): Promise<void> {
    await this.pool.query('DELETE FROM x402_payment_identifiers');
  }
}

/** Pick the store from the environment: durable Postgres when a database URL is set. */
export function createX402IdempotencyStore(
  env: NodeJS.ProcessEnv = process.env
): X402IdempotencyStore {
  const url = env.DATABASE_URL || env.NEON_DATABASE_URL;
  if (url) return new PostgresX402IdempotencyStore(getPool(url));
  return new InMemoryX402IdempotencyStore();
}

/** Shared store for the routes. */
export const x402IdempotencyStore: X402IdempotencyStore = createX402IdempotencyStore();
