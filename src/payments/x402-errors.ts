/**
 * x402 canonical error codes and wire-shaped failure responses.
 *
 * The x402 V2 specification (§9 Error Handling) defines the standard
 * machine-readable codes, and the scheme specs extend them with namespaced
 * codes (for example `invalid_exact_evm_transaction_failed` from exact-EVM and
 * `invalid_upto_evm_payload_settlement_exceeds_amount` from upto).
 * `invalidMessage` and `errorMessage` are free-form diagnostics that may change
 * between facilitators or releases, so clients MUST match on the code and MUST
 * NOT rely on message text. Every failure the treasury emits therefore carries
 * a protocol code, with the SDK's message kept beside it for operators.
 *
 * A code that is already protocol-shaped passes through untouched; anything
 * else is mapped to the safe default for its phase (verify vs settle) so a
 * client never has to parse prose to decide what happened.
 */

import type { Network, SettleResponse, VerifyResponse } from '@x402/core/types';

/** §9 standard codes plus `duplicate_settlement` from the clearing scheme. */
export const X402_CANONICAL_ERROR_CODES = [
  'insufficient_funds',
  'invalid_exact_evm_payload_authorization_valid_after',
  'invalid_exact_evm_payload_authorization_valid_before',
  'invalid_exact_evm_payload_authorization_value_mismatch',
  'invalid_exact_evm_payload_signature',
  'invalid_exact_evm_payload_recipient_mismatch',
  'invalid_exact_evm_facilitator_insufficient_balance',
  'invalid_network',
  'invalid_payload',
  'invalid_payment_requirements',
  'invalid_scheme',
  'unsupported_scheme',
  'invalid_x402_version',
  'invalid_transaction_state',
  'unexpected_verify_error',
  'unexpected_settle_error',
  'settlement_pending',
  'duplicate_settlement',
] as const;

export type X402CanonicalErrorCode =
  | (typeof X402_CANONICAL_ERROR_CODES)[number]
  | `${'invalid' | 'unsupported' | 'unexpected' | 'upto'}_${string}`;

const CANONICAL_CODES: ReadonlySet<string> = new Set(X402_CANONICAL_ERROR_CODES);

/** Scheme-specific codes follow the same namespaced shape as the §9 set. */
const SCHEME_ERROR_CODE_PATTERN = /^(?:invalid|unsupported|unexpected|upto)_[a-z0-9_]+$/;

/** Whether a string is a protocol error code (standard §9 or scheme-specific). */
export function isX402CanonicalErrorCode(value: unknown): value is X402CanonicalErrorCode {
  return (
    typeof value === 'string' &&
    (CANONICAL_CODES.has(value) || SCHEME_ERROR_CODE_PATTERN.test(value))
  );
}

/**
 * Pass a protocol code through; otherwise return the phase's safe default.
 *
 * The SDK's schemes already emit protocol codes (for example
 * `invalid_exact_evm_payload_authorization_value_mismatch`), so the common
 * path is a pass-through. A non-code reason is a bug or an unexpected failure
 * and must not leak to a client as if it were a code.
 */
export function canonicalErrorCode(
  reason: string | undefined | null,
  fallback: X402CanonicalErrorCode
): X402CanonicalErrorCode {
  return isX402CanonicalErrorCode(reason) ? reason : fallback;
}

/** The 402 body for a verification failure: code first, message beside it. */
export interface X402VerificationFailureBody {
  error: string;
  x402Version: 2;
  invalidReason: X402CanonicalErrorCode;
  invalidMessage?: string;
}

export function verificationFailureBody(input: {
  invalidReason?: string | null;
  invalidMessage?: string | null;
  fallback?: X402CanonicalErrorCode;
}): X402VerificationFailureBody {
  const invalidReason = canonicalErrorCode(input.invalidReason, input.fallback ?? 'invalid_payload');
  const invalidMessage = input.invalidMessage ?? input.invalidReason ?? undefined;
  return {
    error: invalidReason,
    x402Version: 2,
    invalidReason,
    ...(invalidMessage && invalidMessage !== invalidReason ? { invalidMessage } : {}),
  };
}

/**
 * Build a spec-shaped `SettlementResponse` for a failed settlement.
 *
 * `transaction` is always present: empty when nothing was broadcast, and the
 * broadcast hash when the outcome is `settlement_pending` (the spec requires a
 * non-empty hash there so the caller can reconcile on chain before retrying).
 */
export function settlementFailure(input: {
  errorReason?: string | null;
  errorMessage?: string | null;
  network: string;
  payer?: string;
  transaction?: string;
  fallback?: X402CanonicalErrorCode;
}): SettleResponse {
  const errorReason = canonicalErrorCode(input.errorReason, input.fallback ?? 'unexpected_settle_error');
  const errorMessage = input.errorMessage ?? input.errorReason ?? errorReason;
  return {
    success: false,
    errorReason,
    errorMessage,
    ...(input.payer ? { payer: input.payer } : {}),
    transaction: input.transaction ?? '',
    network: input.network as Network,
  };
}

/** Normalise a facilitator verify result so a non-canonical reason never escapes. */
export function normalizeVerifyResponse(result: VerifyResponse): VerifyResponse {
  if (result.isValid) return result;
  const invalidReason = canonicalErrorCode(result.invalidReason, 'invalid_payload');
  return {
    ...result,
    isValid: false,
    invalidReason,
    invalidMessage: result.invalidMessage ?? result.invalidReason ?? invalidReason,
  };
}

/** Normalise a facilitator settle result so a non-canonical reason never escapes. */
export function normalizeSettleResponse(result: SettleResponse): SettleResponse {
  if (result.success) return result;
  const errorReason = canonicalErrorCode(result.errorReason, 'unexpected_settle_error');
  return {
    ...result,
    success: false,
    errorReason,
    errorMessage: result.errorMessage ?? result.errorReason ?? errorReason,
    transaction: result.transaction ?? '',
  };
}
