/**
 * x402 MCP transport — paid tools over the Model Context Protocol.
 *
 * The MCP transport carries the same x402 V2 messages as HTTP, in tool
 * results and request metadata:
 *
 *   - Payment required: a tool result with `isError: true`, the
 *     `PaymentRequired` object in `structuredContent`, and the same JSON in
 *     `content[0].text`.
 *   - Payment payload: `params._meta["x402/payment"]` on `tools/call`.
 *   - Settlement response: `result._meta["x402/payment-response"]` on success;
 *     on failure the tool result is `isError: true` with the refreshed
 *     `PaymentRequired` and the settlement response in `_meta`.
 */

import type { PaymentPayload, PaymentRequired, SettleResponse } from '@x402/core/types';

export const X402_MCP_PAYMENT_META = 'x402/payment';
export const X402_MCP_PAYMENT_RESPONSE_META = 'x402/payment-response';

export interface McpToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: Array<{ type: 'text'; text: string }>;
  _meta?: Record<string, unknown>;
}

/** The `isError: true` tool result that carries a `PaymentRequired` challenge. */
export function mcpPaymentRequiredResult(paymentRequired: PaymentRequired): McpToolResult {
  return {
    isError: true,
    structuredContent: paymentRequired as unknown as Record<string, unknown>,
    content: [{ type: 'text', text: JSON.stringify(paymentRequired) }],
  };
}

/** Extract the `PaymentPayload` from a tool call's `_meta["x402/payment"]`. */
export function extractMcpPayment(
  params: { _meta?: Record<string, unknown> } | undefined
): PaymentPayload | undefined {
  const raw = params?._meta?.[X402_MCP_PAYMENT_META];
  if (!raw || typeof raw !== 'object') return undefined;
  return raw as PaymentPayload;
}

/** The `_meta` object for a successful tool result. */
export function mcpPaymentResponseMeta(settlement: SettleResponse): Record<string, unknown> {
  return { [X402_MCP_PAYMENT_RESPONSE_META]: settlement };
}

/**
 * The `isError: true` result for a failed verification or settlement: the
 * refreshed `PaymentRequired` in both content channels, plus the settlement
 * response in `_meta` when one exists.
 */
export function mcpPaymentFailureResult(
  paymentRequired: PaymentRequired,
  settlement?: SettleResponse
): McpToolResult {
  const body = settlement
    ? {
        ...paymentRequired,
        error: settlement.errorMessage ?? settlement.errorReason ?? paymentRequired.error,
      }
    : paymentRequired;
  return {
    isError: true,
    structuredContent: body as unknown as Record<string, unknown>,
    content: [{ type: 'text', text: JSON.stringify(body) }],
    ...(settlement ? { _meta: mcpPaymentResponseMeta(settlement) } : {}),
  };
}

/** A successful paid tool result: the tool output plus the settlement response. */
export function mcpPaidToolResult(output: unknown, settlement: SettleResponse): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(output) }],
    _meta: mcpPaymentResponseMeta(settlement),
  };
}
