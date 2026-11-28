/**
 * S6 — MPP on top of x402 `exact`.
 *
 * The Machine Payments Protocol standardises the HTTP 402 negotiation: a server
 * answers with a Challenge in `WWW-Authenticate: Payment …`, the client retries
 * with a Credential in `Authorization: Payment …`, and the server acknowledges
 * with a `Payment-Receipt`. MPP is payment-method agnostic; `exact` is the method
 * that carries an x402 `PaymentRequired` object inline, which is exactly what
 * this server already produces for x402 V2.
 *
 * So this module is a translation layer, not a second payment stack: the same
 * offer, the same EIP-3009 signature, the same settlement and the same replay
 * registry, reachable by a counterparty that speaks MPP instead of x402.
 *
 * Wire format (mpp.dev/protocol):
 *   WWW-Authenticate: Payment id="…", method="exact", intent="charge", request="<b64url JSON>"
 *   Authorization: Payment <b64url {"challengeId","method","intent","payload"}>
 *   Payment-Receipt: <b64url {"challengeId","method","reference","settledAt"}>
 *
 * Status codes: `402` for a fresh Challenge (missing, malformed, unknown or
 * failed proof — all retryable), `403` when the payment is already consumed or
 * policy refuses it after a valid payment, `200` with a Receipt when granted.
 */

import { encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired } from '@x402/core/types';

export const MPP_METHOD_EXACT = 'exact' as const;
export const MPP_INTENT_CHARGE = 'charge' as const;
export const MPP_CREDENTIAL_SCHEME = 'Payment' as const;
export const MPP_RECEIPT_HEADER = 'Payment-Receipt';

export interface MppChallenge {
  /** Server-chosen id; a Credential must name it. */
  id: string;
  /** Payment method: `exact` carries an x402 `PaymentRequired` inline. */
  method: string;
  /** Payment intent: `charge` is one payment that settles immediately. */
  intent: string;
  /** Method-specific request: for `exact`, the x402 `PaymentRequired` object. */
  request: unknown;
  /** Optional sha-256 of the request body the payment is bound to. */
  digest?: string;
}

export interface MppCredential {
  challengeId: string;
  method: string;
  intent?: string;
  /** Method-specific proof: for `exact`, the x402 `PaymentPayload`. */
  payload: unknown;
}

export interface MppReceipt {
  challengeId: string;
  method: string;
  /** Settlement reference — the transaction hash when there is one. */
  reference: string;
  settledAt: string;
}

export type MppProblemCode = 'malformed-credential' | 'invalid-challenge' | 'verification-failed';

/** The JSON body MPP puts beside a problem code. */
export function mppProblem(code: MppProblemCode, detail: string): { error: string; problem: MppProblemCode } {
  return { error: detail, problem: code };
}

/**
 * MPP answers every retryable problem with a fresh `402` Challenge — malformed
 * credentials included — so a client can correct itself without a new request
 * class. `403` is reserved for a payment that was valid but is already consumed
 * or refused by policy (`MPP_ALREADY_CONSUMED_STATUS`).
 */
export function mppProblemStatus(_code: MppProblemCode): 402 {
  return 402;
}

/** The status for a payment this server already consumed: no fresh Challenge. */
export const MPP_ALREADY_CONSUMED_STATUS = 403;

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function fromBase64url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8');
}

/** Quote a parameter value for the `WWW-Authenticate` challenge. */
function quoted(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Build the x402-shaped MPP challenge for an offer this server just made. */
export function mppChallengeFor(paymentRequired: PaymentRequired, id: string): MppChallenge {
  return {
    id,
    method: MPP_METHOD_EXACT,
    intent: MPP_INTENT_CHARGE,
    request: paymentRequired,
  };
}

/** Serialise a challenge as the `WWW-Authenticate` value. */
export function encodeMppChallenge(challenge: MppChallenge): string {
  const params = [
    `id=${quoted(challenge.id)}`,
    `method=${quoted(challenge.method)}`,
    `intent=${quoted(challenge.intent)}`,
    `request=${quoted(base64url(JSON.stringify(challenge.request)))}`,
  ];
  if (challenge.digest) params.push(`digest=${quoted(challenge.digest)}`);
  return `Payment ${params.join(', ')}`;
}

/**
 * Parse a `WWW-Authenticate` value. Returns `null` for another scheme, so the
 * route can fall through to whatever else the client might accept, and throws
 * nothing: a header a client cannot read is answered with a fresh challenge.
 */
export function parseMppChallenge(header: string | undefined | null): MppChallenge | null {
  if (!header) return null;
  const match = /^\s*Payment\s+(.*)$/i.exec(header);
  if (!match) return null;

  const params = new Map<string, string>();
  const body = match[1];
  const pair = /([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^,\s]+)\s*(?:,\s*|$)/g;
  let cursor = 0;
  for (;;) {
    const found = pair.exec(body);
    if (!found) break;
    cursor = pair.lastIndex;
    const raw = found[2];
    const value = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw;
    params.set(found[1].toLowerCase(), value);
  }
  if (cursor < body.trimEnd().length) return null;

  const id = params.get('id');
  const method = params.get('method');
  const intent = params.get('intent');
  const request = params.get('request');
  if (!id || !method || !intent || !request) return null;

  try {
    return {
      id,
      method,
      intent,
      request: JSON.parse(fromBase64url(request)),
      ...(params.get('digest') ? { digest: params.get('digest')! } : {}),
    };
  } catch {
    return null;
  }
}

/** Serialise a credential for the `Authorization` header. */
export function encodeMppCredential(credential: MppCredential): string {
  return `${MPP_CREDENTIAL_SCHEME} ${base64url(JSON.stringify(credential))}`;
}

/**
 * Parse `Authorization: Payment <b64url>`. `null` means "not an MPP credential"
 * (so a Bearer token still reaches the auth layer); a throw means it claimed to
 * be one and is not, which the route answers with `malformed-credential`.
 */
export function parseMppCredential(header: string | undefined | null): MppCredential | null {
  if (!header) return null;
  const match = /^\s*Payment\s+(\S+)\s*$/i.exec(header);
  if (!match) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(fromBase64url(match[1]));
  } catch {
    throw new Error('Authorization: Payment value is not base64url-encoded JSON');
  }
  const credential = decoded as Partial<MppCredential>;
  if (!credential || typeof credential.challengeId !== 'string' || typeof credential.method !== 'string') {
    throw new Error('MPP credential needs a challengeId and a method');
  }
  if (!('payload' in credential)) {
    throw new Error('MPP credential carries no payload');
  }
  return {
    challengeId: credential.challengeId,
    method: credential.method,
    ...(typeof credential.intent === 'string' ? { intent: credential.intent } : {}),
    payload: credential.payload,
  };
}

/**
 * Turn an `exact` credential into the x402 `PAYMENT-SIGNATURE` header the rest of
 * this server already verifies: same signature, same replay registry, one code
 * path. Throws when the payload is not a usable x402 payment.
 */
export function paymentSignatureFromCredential(credential: MppCredential): string {
  if (credential.method !== MPP_METHOD_EXACT) {
    throw new Error(`MPP method ${credential.method} is not supported here; this server offers "exact"`);
  }
  const payload = credential.payload as PaymentPayload | undefined;
  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.x402Version !== 'number' ||
    typeof payload.payload !== 'object' ||
    payload.payload === null ||
    typeof payload.accepted !== 'object' ||
    payload.accepted === null
  ) {
    throw new Error('MPP "exact" payload must be an x402 PaymentPayload (x402Version, accepted, payload)');
  }
  const scheme = (payload.accepted as { scheme?: string }).scheme;
  if (scheme !== MPP_METHOD_EXACT) {
    throw new Error(`x402 scheme ${String(scheme)} is not "exact"`);
  }
  return encodePaymentSignatureHeader(payload);
}

/** Serialise a receipt for the `Payment-Receipt` header. */
export function encodeMppReceipt(receipt: MppReceipt): string {
  return base64url(JSON.stringify(receipt));
}

/** Parse a `Payment-Receipt` value (used by clients and by our own tests). */
export function parseMppReceipt(header: string | undefined | null): MppReceipt | null {
  if (!header) return null;
  try {
    const decoded = JSON.parse(fromBase64url(header)) as MppReceipt;
    if (!decoded.challengeId || !decoded.method || !decoded.reference) return null;
    return decoded;
  } catch {
    return null;
  }
}
