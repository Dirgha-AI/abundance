/**
 * x402 Facilitator Adapter
 *
 * Bridges Abundance Bank's native on-chain verifier with the canonical
 * Coinbase `x402` facilitator protocol. This lets the treasury accept
 * payments verified by the standard x402 ecosystem (Coinbase CDP
 * facilitator, x402 Foundation) while retaining the local on-chain
 * finality check as a fallback.
 *
 * Why this exists (Coinbase x402 grant requirement):
 *   - The canonical `x402` package expects a facilitator that exposes
 *     `verify` / `settle` / `supported` / `list`.
 *   - Abundance Bank already verifies ERC-20 transfers on-chain; this
 *     adapter presents that verification through the x402 interface so
 *     any x402 client can settle against an Abundance resource.
 *
 * The adapter is dependency-light: it uses the canonical `x402/verify`
 * `useFacilitator` when a remote facilitator URL is configured, and
 * otherwise verifies locally via OnchainPaymentVerifier.
 */

import type { Hex } from 'viem';
import { onchainVerifier } from './onchain-verifier.js';
import { getChain, listChains } from '../config/chains.js';

/** x402 payment requirements (subset the treasury enforces). */
export interface X402PaymentRequirements {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource: string;
  description?: string;
  mimeType?: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  asset: string;
  extra?: Record<string, unknown>;
}

/** x402 payment payload (subset). */
export interface X402PaymentPayload {
  scheme: string;
  network: string;
  payload: {
    signature?: string;
    authorization?: Record<string, unknown>;
    transaction?: string;
  };
}

export interface X402VerifyResult {
  isValid: boolean;
  invalidReason?: string;
  payer?: string;
}

export interface X402SettleResult {
  success: boolean;
  error?: string;
  txHash?: string;
  network?: string;
}

/**
 * Adapter that verifies and settles x402 payments against Abundance Bank.
 *
 * Two modes:
 *   - REMOTE: a facilitator URL is set (e.g. Coinbase CDP). The canonical
 *     x402 `useFacilitator` client is used for `verify`/`settle`.
 *   - LOCAL (default): the treasury's own OnchainPaymentVerifier confirms
 *     the ERC-20 transfer on QDay Aevum.
 */
export class AbundanceX402Facilitator {
  private readonly facilitatorUrl?: string;

  constructor(facilitatorUrl?: string) {
    this.facilitatorUrl =
      facilitatorUrl || process.env.X402_FACILITATOR_URL || undefined;
  }

  /** Whether this facilitator delegates to a remote x402 facilitator. */
  isRemote(): boolean {
    return Boolean(this.facilitatorUrl);
  }

  /**
   * Verify an x402 payment.
   * - Remote mode: delegate to the configured facilitator's /verify.
   * - Local mode: verify the on-chain txHash against expected from/to/value.
   */
  async verify(
    payload: X402PaymentPayload,
    requirements: X402PaymentRequirements,
    localExpect?: {
      txHash: Hex;
      expectedFrom: Hex;
      expectedTo: Hex;
      expectedValueMicro: number;
      paymentId: string;
    }
  ): Promise<X402VerifyResult> {
    if (this.facilitatorUrl) {
      return this.verifyRemote(payload, requirements);
    }
    return this.verifyLocal(payload, requirements, localExpect);
  }

  /**
   * Settle an x402 payment (broadcast / confirm).
   * - Remote mode: delegate to the facilitator's /settle.
   * - Local mode: the transfer is already on-chain (verified above); return
   *   the txHash as settled.
   */
  async settle(
    payload: X402PaymentPayload,
    requirements: X402PaymentRequirements,
    localTxHash?: Hex
  ): Promise<X402SettleResult> {
    if (this.facilitatorUrl) {
      return this.settleRemote(payload, requirements);
    }
    if (!localTxHash) {
      return { success: false, error: 'No local txHash provided for settlement' };
    }
    return {
      success: true,
      txHash: localTxHash,
      network: requirements.network,
    };
  }

  /**
   * Supported payment schemes / networks (x402 `supported`).
   *
   * Every chain in the registry is advertised, by registry key and CAIP-2 id, so
   * a client can pick a settlement network it already trusts. X402_NETWORK
   * narrows the advertisement to one chain when an operator wants that.
   */
  supported(): { schemes: string[]; networks: string[] } {
    const pinned = process.env.X402_NETWORK;
    const chains = pinned ? [getChain(pinned)] : listChains();
    const networks = chains.flatMap((chain) => [chain.key, chain.caip2]);
    return { schemes: ['exact'], networks: Array.from(new Set(networks)) };
  }

  // ------------------------------------------------------------------
  // Local verification (native on-chain finality)
  // ------------------------------------------------------------------

  private async verifyLocal(
    _payload: X402PaymentPayload,
    _requirements: X402PaymentRequirements,
    localExpect?: {
      txHash: Hex;
      expectedFrom: Hex;
      expectedTo: Hex;
      expectedValueMicro: number;
      paymentId: string;
    }
  ): Promise<X402VerifyResult> {
    if (!localExpect) {
      return {
        isValid: false,
        invalidReason:
          'Local verification requires txHash/from/to/value (no remote facilitator configured)',
      };
    }
    const result = await onchainVerifier.verifyPayment(localExpect);
    if (!result.verified) {
      return { isValid: false, invalidReason: result.reason };
    }
    return { isValid: true, payer: localExpect.expectedFrom };
  }

  // ------------------------------------------------------------------
  // Remote verification (canonical x402 facilitator)
  // ------------------------------------------------------------------

  private async verifyRemote(
    payload: X402PaymentPayload,
    requirements: X402PaymentRequirements
  ): Promise<X402VerifyResult> {
    try {
      const res = await fetch(`${this.facilitatorUrl}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, paymentRequirements: requirements }),
      });
      const data = (await res.json()) as {
        isValid: boolean;
        invalidReason?: string;
        payer?: string;
      };
      return data;
    } catch (err) {
      return {
        isValid: false,
        invalidReason: `Facilitator verify failed: ${(err as Error).message}`,
      };
    }
  }

  private async settleRemote(
    payload: X402PaymentPayload,
    requirements: X402PaymentRequirements
  ): Promise<X402SettleResult> {
    try {
      const res = await fetch(`${this.facilitatorUrl}/settle`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payload, paymentRequirements: requirements }),
      });
      const data = (await res.json()) as {
        success: boolean;
        error?: string;
        txHash?: string;
        network?: string;
      };
      return data;
    } catch (err) {
      return { success: false, error: `Facilitator settle failed: ${(err as Error).message}` };
    }
  }
}

/** Shared singleton facilitator. */
export const x402Facilitator = new AbundanceX402Facilitator();