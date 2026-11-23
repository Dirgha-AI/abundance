/**
 * ERC-8004 Reputation Registry client for Abundance Protocol 2.0.
 *
 * Provides on-chain payee trust verification used before settling x402 payments
 * and escrow jobs. Agents with reputation < 70 are blocked.
 *
 * Integrates with viem (already a dependency) to read from QDay Aevum (44005).
 */

import {
  createPublicClient,
  defineChain,
  http,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { AEVUM_NETWORK } from '../bank/types.js';

const qdayAevumChain: Chain = defineChain({
  id: AEVUM_NETWORK.chainId,
  name: AEVUM_NETWORK.name,
  nativeCurrency: {
    name: AEVUM_NETWORK.nativeCurrency.name,
    symbol: AEVUM_NETWORK.nativeCurrency.symbol,
    decimals: AEVUM_NETWORK.nativeCurrency.decimals,
  },
  rpcUrls: {
    default: { http: [AEVUM_NETWORK.rpcUrl] },
  },
  testnet: true,
});

export const ERC8004_ABI = [
  {
    type: 'function',
    name: 'reputationOf',
    stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'bytes32' }],
    outputs: [
      { name: 'score', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'isTrusted',
    stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'bytes32' }],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'tokenIdOf',
    stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'bytes32' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'minTrustThreshold',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

/**
 * ERC-8004 reputation check result.
 */
export interface ReputationCheck {
  agentId: string;
  tokenId: string;
  score: number;
  updatedAt: number;
  trusted: boolean;
  threshold: number;
}

/**
 * ERC8004ReputationClient reads reputation from the on-chain registry.
 */
export class ERC8004ReputationClient {
  private readonly client: PublicClient;
  private readonly registryAddress: Hex;

  // In-memory cache: agentId -> ReputationCheck (TTL-based)
  private cache = new Map<string, { check: ReputationCheck; expiresAt: number }>();
  private readonly cacheTtlMs = 1000 * 60 * 5; // 5 minutes

  constructor(registryAddress: Hex, rpcUrl?: string) {
    this.client = createPublicClient({
      chain: qdayAevumChain,
      transport: http(rpcUrl || AEVUM_NETWORK.rpcUrl),
    });
    this.registryAddress = registryAddress;
  }

  /**
   * Check the reputation of an agent.
   * Returns the score and whether it meets the trust threshold (>= 70).
   */
  async checkReputation(agentId: Hex): Promise<ReputationCheck> {
    const cacheKey = agentId.toLowerCase();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.check;
    }

    const [score, updatedAt] = await this.client.readContract({
      address: this.registryAddress,
      abi: ERC8004_ABI,
      functionName: 'reputationOf',
      args: [agentId],
    });

    const threshold = await this.client.readContract({
      address: this.registryAddress,
      abi: ERC8004_ABI,
      functionName: 'minTrustThreshold',
    });

    const tokenId = await this.client.readContract({
      address: this.registryAddress,
      abi: ERC8004_ABI,
      functionName: 'tokenIdOf',
      args: [agentId],
    });

    const check: ReputationCheck = {
      agentId: agentId as string,
      tokenId: tokenId.toString(),
      score: Number(score),
      updatedAt: Number(updatedAt) * 1000, // convert seconds to ms
      trusted: Number(score) >= Number(threshold),
      threshold: Number(threshold),
    };

    this.cache.set(cacheKey, { check, expiresAt: Date.now() + this.cacheTtlMs });
    return check;
  }

  /** Check if an agent is trusted (score >= threshold). */
  async isTrusted(agentId: Hex): Promise<boolean> {
    const check = await this.checkReputation(agentId);
    return check.trusted;
  }

  /** Clear the reputation cache. */
  clearCache(): void {
    this.cache.clear();
  }
}

export const erc8004ReputationClient = new ERC8004ReputationClient(
  '0x0000000000000000000000000000000000000000' as Hex // placeholder; configure per deployment
);
