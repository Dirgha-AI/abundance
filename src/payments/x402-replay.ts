/**
 * x402 payment non-reuse registry.
 *
 * A payment identifier may be credited exactly once. Engine policy already
 * refuses a paymentId the on-chain verifier has consumed, but that only covers
 * live settlement — a sandbox settlement, or a V2 authorization that never
 * reaches a receipt check, would otherwise be replayable. This registry closes
 * that gap ahead of the engine's debit, for both protocol versions.
 *
 * Keys are protocol-specific:
 *   - V2: the EIP-3009 `nonce` together with the payer, which is the anti-replay
 *     primitive the token itself enforces on-chain.
 *   - V1: the treasury-issued `paymentId` the client echoes back.
 *
 * A key is reserved before the engine runs, so two concurrent requests carrying
 * the same authorization cannot both pass the check, and released again if the
 * settlement is not credited — a policy block must not burn the client's nonce
 * and leave it unable to pay.
 */

export interface X402Reservation {
  /** Keep the reservation: the payment was credited. */
  commit(): void;
  /** Drop the reservation: the payment was not credited and may be retried. */
  release(): void;
}

export type X402ReserveResult =
  | { ok: true; reservation: X402Reservation }
  | { ok: false; key: string };

export class X402ReplayRegistry {
  private readonly settled = new Set<string>();
  private readonly inFlight = new Set<string>();

  /**
   * Reserve every key or none of them.
   *
   * All-or-nothing keeps a half-claimed authorization from consuming one key
   * while another is still in flight.
   */
  tryReserve(keys: string[]): X402ReserveResult {
    const unique = Array.from(new Set(keys));
    const taken = unique.find((key) => this.settled.has(key) || this.inFlight.has(key));
    if (taken) return { ok: false, key: taken };
    for (const key of unique) this.inFlight.add(key);
    return {
      ok: true,
      reservation: {
        commit: () => {
          for (const key of unique) {
            this.inFlight.delete(key);
            this.settled.add(key);
          }
        },
        release: () => {
          for (const key of unique) this.inFlight.delete(key);
        },
      },
    };
  }

  /** Whether a key has already been credited. */
  isSettled(key: string): boolean {
    return this.settled.has(key);
  }

  /** Clear the registry (tests only). */
  reset(): void {
    this.settled.clear();
    this.inFlight.clear();
  }
}

/** Non-reuse key for a V2 EIP-3009 authorization: payer + nonce, per asset. */
export function v2PaymentKey(input: {
  network: string;
  asset: string;
  payer: string;
  nonce: string;
}): string {
  return `v2:${input.network}:${input.asset.toLowerCase()}:${input.payer.toLowerCase()}:${input.nonce.toLowerCase()}`;
}

/** Non-reuse key for a V1 treasury-issued payment id. */
export function v1PaymentKey(paymentId: string): string {
  return `v1:${paymentId}`;
}

export const x402ReplayRegistry = new X402ReplayRegistry();
