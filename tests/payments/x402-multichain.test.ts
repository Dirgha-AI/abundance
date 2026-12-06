/**
 * Multi-chain facilitator wallets (E7.3).
 *
 * One adapter advertises several chains in `accepts`, but settlement must
 * broadcast on the requirements' network — never through the adapter's own
 * chain wallet. These tests pin: per-chain env-built wallets (correct chain
 * ids), `canSettleOn` gating, and refusal (not silent wrong-chain broadcast)
 * when no facilitator key is configured for the target chain. No network
 * calls: wallet construction is local, settlement refusal happens pre-flight.
 */

import { describe, it, expect, afterEach } from 'vitest';
import type { PublicClient } from 'viem';
import { X402V2Adapter } from '../../src/payments/x402-v2.js';
import { getChain } from '../../src/config/chains.js';
import type { PaymentRequirements } from '@x402/core/types';

const TEST_KEY = '0x0000000000000000000000000000000000000000000000000000000000000001';
const ORIGINAL_ENV = { ...process.env };

function stubReadClient(): PublicClient {
  return {
    readContract: async () => {
      throw new Error('stub: no reads expected in this suite');
    },
  } as unknown as PublicClient;
}

function requirementsOn(network: string): PaymentRequirements {
  return { network } as unknown as PaymentRequirements;
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('multi-chain facilitator wallets', () => {
  it('builds a facilitator wallet bound to the target chain (Celo), by key and CAIP-2', () => {
    process.env.X402_FACILITATOR_PRIVATE_KEY = TEST_KEY;
    const adapter = new X402V2Adapter({ chain: 'base', publicClient: stubReadClient() });

    expect(adapter.canSettleOn('celo')).toBe(true);
    expect(adapter.canSettleOn('eip155:42220')).toBe(true);
    expect(adapter.canSettleOn('arbitrum')).toBe(true);

    const celoWallet = (
      adapter as unknown as { walletFor: (c: ReturnType<typeof getChain>) => { chain?: { id: number } } | undefined }
    ).walletFor(getChain('celo'));
    expect(celoWallet?.chain?.id).toBe(42220);

    const arbWallet = (
      adapter as unknown as { walletFor: (c: ReturnType<typeof getChain>) => { chain?: { id: number } } | undefined }
    ).walletFor(getChain('arbitrum'));
    expect(arbWallet?.chain?.id).toBe(42161);
    expect(arbWallet).not.toBe(celoWallet);
  });

  it('refuses settlement on a chain with no facilitator key, naming that chain', async () => {
    delete process.env.X402_FACILITATOR_PRIVATE_KEY;
    const adapter = new X402V2Adapter({ chain: 'base', publicClient: stubReadClient() });

    expect(adapter.canSettleOn('celo')).toBe(false);
    const refused = await adapter.settlePayment(
      {} as never,
      requirementsOn('eip155:42220')
    );
    expect(refused.success).toBe(false);
    expect(refused.reason).toContain('No facilitator signer configured for celo');
  });

  it('preserves the own-chain refusal when no wallet is configured at all', async () => {
    delete process.env.X402_FACILITATOR_PRIVATE_KEY;
    const adapter = new X402V2Adapter({ chain: 'base', publicClient: stubReadClient() });

    const refused = await adapter.settlePayment({}, requirementsOn('eip155:8453'));
    expect(refused.success).toBe(false);
    expect(refused.reason).toContain('No facilitator signer configured for base');
  });

  it('reports unknown networks instead of routing them to the adapter chain', async () => {
    delete process.env.X402_FACILITATOR_PRIVATE_KEY;
    const adapter = new X402V2Adapter({ chain: 'base', publicClient: stubReadClient() });

    const refused = await adapter.settlePayment({}, requirementsOn('eip155:999999'));
    expect(refused.success).toBe(false);
    expect(refused.reason).toContain('Unknown settlement network');

    const invalid = await adapter.verifyPayment({} as never, requirementsOn('eip155:999999'));
    expect(invalid.valid).toBe(false);
    expect(invalid.reason).toContain('Unknown settlement network');
  });
});
