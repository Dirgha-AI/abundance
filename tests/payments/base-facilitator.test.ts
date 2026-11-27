/**
 * A2.4 — Base is a chain a client can actually pay on.
 *
 * What can be proven without funds: the requirements the treasury advertises for Base and Base
 * Sepolia — network, settlement asset, recipient, amount and EIP-712 domain — are the real USDC
 * contracts with the real domain values. What cannot: a settlement, which needs a funded payer and
 * a funded facilitator (`scripts/x402-base-sepolia-proof.ts` performs it and names the gap).
 */

import { describe, expect, it } from 'vitest';
import { encodeErrorResult, parseAbi } from 'viem';
import type { PublicClient } from 'viem';
import { CHAINS } from '../../src/config/chains.js';
import { X402V2Adapter } from '../../src/payments/x402-v2.js';
import type { X402Challenge } from '../../src/bank/types.js';

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAYEE = '0x00000000000000000000000000000000000000AA';

/** Reads the token's EIP-712 metadata, which is the only chain call requirements make. */
function stubClient(name: string, version: string): PublicClient {
  return {
    readContract: async (args: { functionName: string }) => {
      if (args.functionName === 'name') return name;
      if (args.functionName === 'version') return version;
      throw new Error(`stub: unexpected read ${args.functionName}`);
    },
  } as unknown as PublicClient;
}

function challengeOn(chainId: number, caip2: string): X402Challenge {
  return {
    protocol: 'x402-aevum/1.0',
    paymentId: 'pay-a2.4',
    resourceId: 'res-a2.4',
    resourceTitle: 'A2.4',
    chainId,
    network: caip2,
    tokenSymbol: 'tUSD8',
    tokenContract: '0x0000000000000000000000000000000000000000',
    decimals: 6,
    amountMicro: 10000,
    amountFormatted: '0.01',
    payeeName: 'Treasury',
    payeeAddress: PAYEE,
    payeeErc8004Id: '8004',
  } as unknown as X402Challenge;
}

describe('Base Sepolia as a settlement chain', () => {
  it('advertises Base Sepolia USDC with its real EIP-712 domain', async () => {
    const adapter = new X402V2Adapter({
      chain: 'base-sepolia',
      publicClient: stubClient('USDC', '2'),
      accepts: [{ chain: 'base-sepolia', symbol: 'USDC' }],
    });

    const [requirement] = await adapter.acceptsFor(challengeOn(84532, 'eip155:84532'));

    expect(requirement.network).toBe('eip155:84532');
    expect(requirement.asset.toLowerCase()).toBe(BASE_SEPOLIA_USDC.toLowerCase());
    expect(requirement.payTo).toBe(PAYEE);
    expect(requirement.amount).toBe('10000');
    expect(requirement.extra).toMatchObject({ name: 'USDC', version: '2' });
  });

  it('advertises Base mainnet USDC as the first option from the default accepts list', async () => {
    const adapter = new X402V2Adapter({ chain: 'base', publicClient: stubClient('USD Coin', '2') });

    const accepts = await adapter.acceptsFor(challengeOn(8453, 'eip155:8453'));

    expect(accepts[0]?.network).toBe('eip155:8453');
    expect(accepts[0]?.asset.toLowerCase()).toBe(BASE_USDC.toLowerCase());
  });

  it('lists both chains when both are configured, so a client may pay on either', async () => {
    const adapter = new X402V2Adapter({
      chain: 'base',
      publicClient: stubClient('USDC', '2'),
      accepts: [
        { chain: 'base', symbol: 'USDC' },
        { chain: 'base-sepolia', symbol: 'USDC' },
      ],
    });

    const accepts = await adapter.acceptsFor(challengeOn(8453, 'eip155:8453'));
    const networks = accepts.map((a) => a.network);

    expect(networks).toContain('eip155:8453');
    expect(networks).toContain('eip155:84532');
    const sepolia = accepts.find((a) => a.network === 'eip155:84532');
    expect(sepolia?.asset.toLowerCase()).toBe(BASE_SEPOLIA_USDC.toLowerCase());
  });

  it('keeps Base Sepolia out of production settlement', () => {
    expect(CHAINS['base-sepolia'].testnet).toBe(true);
    expect(CHAINS.base.testnet).toBe(false);
  });

  it('probes and settles the chain USDC, not a tUSD8 that Base does not have', async () => {
    const calls: Array<{ address: string; functionName: string }> = [];
    const client = {
      readContract: async (args: { address: string; functionName: string }) => {
        calls.push({ address: args.address, functionName: args.functionName });
        if (args.functionName === 'name') return 'USDC';
        if (args.functionName === 'version') return '2';
        throw new Error(`stub: unexpected read ${args.functionName}`);
      },
      request: async (args: { method: string; params?: Array<{ to?: string }> }) => {
        calls.push({ address: args.params?.[0]?.to ?? '', functionName: args.method });
        throw {
          data: encodeErrorResult({
            abi: parseAbi(['error Error(string)']),
            errorName: 'Error',
            args: ['ECRecover: invalid signature'],
          }),
        };
      },
    } as unknown as PublicClient;
    const adapter = new X402V2Adapter({ chain: 'base-sepolia', publicClient: client });

    const capability = await adapter.assertSupported();
    expect(capability.supported).toBe(true);
    expect(calls[0]?.address.toLowerCase()).toBe(BASE_SEPOLIA_USDC.toLowerCase());

    const requirement = await adapter.requirementsFor(challengeOn(84532, 'eip155:84532'));
    expect(requirement.asset.toLowerCase()).toBe(BASE_SEPOLIA_USDC.toLowerCase());
    expect(requirement.extra).toMatchObject({ name: 'USDC', version: '2' });
  });
});
