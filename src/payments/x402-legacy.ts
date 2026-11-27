/**
 * x402 V1 compatibility adapter (legacy).
 *
 * V1 is the hand-rolled protocol the treasury shipped first: the payer
 * broadcast its own ERC-20 transfer, then presented a JSON body in `X-PAYMENT`
 * naming the paymentId, entity, agent and txHash, and the challenge travelled
 * in `X-PAYMENT-REQUIRED` with friendly network names and `amountMicro`.
 *
 * V2 replaced that with a signed EIP-3009 authorization (see ./x402-v2.ts).
 * V1 stays available behind this adapter so already-deployed machines keep
 * settling while clients migrate: every V1 concern lives here, and the route
 * treats the two protocols as separate entry points into the same engine call.
 */

import type { X402Challenge } from '../bank/types.js';

/** The V1 `X-PAYMENT` body, as clients send it. */
export interface LegacyV1Payment {
  paymentId?: string;
  entityId: string;
  agentId: string;
  settlementMode?: 'sandbox' | 'aevum_live';
  /** On-chain transaction hash the payer broadcast, required for live settlement. */
  txHash?: string;
}

/** Header names V1 peers know. */
export const LEGACY_PAYMENT_HEADER = 'X-PAYMENT';
export const LEGACY_CHALLENGE_HEADER = 'X-PAYMENT-REQUIRED';
export const LEGACY_PROTOCOL_HEADER = 'X-PAYMENT-PROTOCOL';

export class LegacyV1Adapter {
  /**
   * Parse an `X-PAYMENT` body.
   *
   * Throws on malformed JSON and on a missing identity, because a V1 payment
   * without an entity/agent cannot be scoped or audited.
   */
  parsePaymentHeader(raw: string): LegacyV1Payment {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('X-PAYMENT must be JSON');
    }
    const body = parsed as Partial<LegacyV1Payment>;
    if (!body || typeof body !== 'object') throw new Error('X-PAYMENT must be a JSON object');
    if (typeof body.entityId !== 'string' || !body.entityId) {
      throw new Error('X-PAYMENT requires entityId');
    }
    if (typeof body.agentId !== 'string' || !body.agentId) {
      throw new Error('X-PAYMENT requires agentId');
    }
    return {
      paymentId: body.paymentId,
      entityId: body.entityId,
      agentId: body.agentId,
      settlementMode: body.settlementMode,
      txHash: body.txHash,
    };
  }

  /** The V1 challenge headers for a treasury challenge. */
  challengeHeaders(challenge: X402Challenge): Record<string, string> {
    return {
      [LEGACY_CHALLENGE_HEADER]: JSON.stringify(challenge),
      [LEGACY_PROTOCOL_HEADER]: challenge.protocol,
    };
  }
}

export const legacyV1Adapter = new LegacyV1Adapter();
