/**
 * Multi-chain settlement registry.
 *
 * These tests pin the properties a treasury actually depends on: one chain id per
 * chain, a settlement token that belongs to the chain it is claimed for, fail-closed
 * behaviour when the chain and token disagree, and x402 advertising every chain an
 * operator can settle on.
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  CHAINS,
  DEFAULT_CHAIN_KEY,
  assertProductionChain,
  findChainByTokenAddress,
  getChain,
  getChainById,
  getSettlementToken,
  listChains,
  resolveRpcUrl,
} from '../../src/config/chains.js';
import { OnchainPaymentVerifier } from '../../src/payments/onchain-verifier.js';
import { AbundanceX402Facilitator } from '../../src/payments/x402-facilitator.js';

const ORIGINAL_ENV = { ...process.env };

describe('chain registry', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('has a unique key and chain id for every chain', () => {
    const keys = listChains().map((c) => c.key);
    const ids = listChains().map((c) => c.chainId);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('keeps CAIP-2 identifiers consistent with chain ids', () => {
    for (const chain of listChains()) {
      expect(chain.caip2).toBe(`eip155:${chain.chainId}`);
    }
  });

  it('gives every chain a reachable-by-default rpc and an override variable', () => {
    for (const chain of listChains()) {
      expect(chain.rpcEnv).toMatch(/^[A-Z0-9_]+_RPC_URL$/);
      expect(chain.defaultRpcUrl.startsWith('https://')).toBe(true);
      expect(chain.confirmations).toBeGreaterThan(0);
    }
  });

  it('configures every settlement token with a real address and 6 decimals', () => {
    for (const chain of listChains()) {
      const tokens = Object.values(chain.tokens);
      expect(tokens.length).toBeGreaterThan(0);
      for (const token of tokens) {
        expect(token.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
        expect(token.decimals).toBe(6);
      }
    }
  });

  it('resolves a chain by key, by CAIP-2 id, and by numeric id', () => {
    expect(getChain('base').chainId).toBe(8453);
    expect(getChain('eip155:8453').key).toBe('base');
    expect(getChainById(8453).key).toBe('base');
  });

  it('refuses an unknown chain instead of guessing', () => {
    expect(() => getChain('solana')).toThrow(/Unknown chain/);
    expect(() => getChainById(999999)).toThrow(/Unknown chain id/);
  });

  it('refuses a token that the chain does not configure, and names what it has', () => {
    expect(() => getSettlementToken(CHAINS.base, 'DAI')).toThrow(/available: USDC/);
    expect(getSettlementToken(CHAINS['qday-aevum'], 'tUSD8').decimals).toBe(6);
  });

  it('maps a token address back to the chain that issued it', () => {
    expect(findChainByTokenAddress(CHAINS.base.tokens.USDC.address)?.key).toBe('base');
    expect(findChainByTokenAddress(CHAINS['qday-aevum'].tokens.tUSD8.address)?.key).toBe(
      'qday-aevum'
    );
    expect(findChainByTokenAddress('0x0000000000000000000000000000000000000001')).toBeUndefined();
  });

  it('honours an operator RPC override', () => {
    process.env.BASE_RPC_URL = 'https://base.example.invalid';
    expect(resolveRpcUrl(CHAINS.base)).toBe('https://base.example.invalid');
  });

  it('defaults settlement to Base mainnet, and lists Aevum as the alternate', () => {
    expect(DEFAULT_CHAIN_KEY).toBe('base');
    expect(getChain(DEFAULT_CHAIN_KEY).testnet).toBe(false);
    expect(getChain('qday-aevum').testnet).toBe(true);
  });

  it('refuses to boot production on a testnet settlement chain', () => {
    expect(() =>
      assertProductionChain({ NODE_ENV: 'production', DEFAULT_CHAIN_KEY: 'qday-aevum' })
    ).toThrow(/testnet/);
    expect(assertProductionChain({ NODE_ENV: 'production' }).key).toBe('base');
    // A testnet is fine outside production.
    expect(assertProductionChain({ NODE_ENV: 'development', DEFAULT_CHAIN_KEY: 'qday-aevum' }).key)
      .toBe('qday-aevum');
  });

  it('resolves Celo mainnet and Celo Sepolia with their published USDC', () => {
    expect(getChain('celo').chainId).toBe(42220);
    expect(getChain('eip155:42220').key).toBe('celo');
    expect(getChainById(42220).key).toBe('celo');
    expect(getChain('celo').testnet).toBe(false);
    expect(getSettlementToken(CHAINS.celo, 'USDC').address).toBe(
      '0xcebA9300f2b948710d2653dD7B07f33A8B32118C'
    );
    expect(findChainByTokenAddress(CHAINS.celo.tokens.USDC.address)?.key).toBe('celo');

    expect(getChain('celo-sepolia').chainId).toBe(11142220);
    expect(getChain('celo-sepolia').testnet).toBe(true);
    expect(getSettlementToken(CHAINS['celo-sepolia'], 'USDC').address).toBe(
      '0x01C5C0122039549AD1493B8220cABEdD739BC44E'
    );

    // Celo is a production settlement chain; its testnet is refused in production.
    expect(assertProductionChain({ NODE_ENV: 'production', DEFAULT_CHAIN_KEY: 'celo' }).key).toBe(
      'celo'
    );
    expect(() =>
      assertProductionChain({ NODE_ENV: 'production', DEFAULT_CHAIN_KEY: 'celo-sepolia' })
    ).toThrow(/testnet/);
    // Mainnet Celo not deployed yet: explicitly empty, never guessed.
    // Celo Sepolia escrow deployed 2026-12-06 (deterministic, testnet proof).
    expect(CHAINS.celo.escrow).toBeUndefined();
    expect(CHAINS['celo-sepolia'].escrow).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('records the deployed escrow on the chain it was deployed to', () => {
    const aevum = CHAINS['qday-aevum'];
    expect(aevum.escrow).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(aevum.reputationRegistry).toMatch(/^0x[0-9a-fA-F]{40}$/);
    // Chains with no deployment stay explicitly empty rather than guessed.
    expect(CHAINS.base.escrow).toBeUndefined();
  });
});

describe('payment verifier — cross-chain safety', () => {
  it('refuses a token that belongs to a different chain, before touching an RPC', async () => {
    const verifier = new OnchainPaymentVerifier({ chain: 'qday-aevum' });
    const result = await verifier.verifyPayment({
      txHash: '0x01',
      expectedFrom: '0x0000000000000000000000000000000000000001',
      expectedTo: '0x0000000000000000000000000000000000000002',
      expectedValueMicro: 1,
      paymentId: 'pay-cross-chain',
      tokenContract: CHAINS.base.tokens.USDC.address,
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toContain('is on base, not qday-aevum');
    expect(verifier.isPaymentIdUsed('pay-cross-chain')).toBe(false);
  });

  it('refuses a settlement token the chain does not carry', async () => {
    const verifier = new OnchainPaymentVerifier({ chain: 'arbitrum' });
    const result = await verifier.verifyPayment({
      txHash: '0x01',
      expectedFrom: '0x0000000000000000000000000000000000000001',
      expectedTo: '0x0000000000000000000000000000000000000002',
      expectedValueMicro: 1,
      paymentId: 'pay-unknown-token',
      settlementToken: 'tUSD8',
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toContain('not configured on arbitrum');
  });

  it('rejects an unknown chain at construction', () => {
    expect(() => new OnchainPaymentVerifier({ chain: 'not-a-chain' })).toThrow(/Unknown chain/);
  });

  it('accepts the legacy (rpcUrl, tokenContract) constructor form', () => {
    const verifier = new OnchainPaymentVerifier(
      'https://rpc-test.qday.info',
      CHAINS['qday-aevum'].tokens.tUSD8.address
    );
    expect(verifier).toBeInstanceOf(OnchainPaymentVerifier);
  });
});

describe('x402 facilitator — advertised networks', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('advertises every registry chain by key and CAIP-2 id', () => {
    delete process.env.X402_NETWORK;
    const { schemes, networks } = new AbundanceX402Facilitator().supported();
    expect(schemes).toContain('exact');
    for (const chain of listChains()) {
      expect(networks).toContain(chain.key);
      expect(networks).toContain(chain.caip2);
    }
  });

  it('narrows to one chain when X402_NETWORK pins it', () => {
    process.env.X402_NETWORK = 'base';
    const { networks } = new AbundanceX402Facilitator().supported();
    expect(networks).toContain('eip155:8453');
    expect(networks).not.toContain('eip155:137');
  });
});
