/**
 * ERC-8004 client: identity, reputation and validation as the ERC defines them.
 *
 * The registries are the ones in `contracts/erc8004/`. There is no single
 * "trust score": reputation is a summary over an explicit set of client
 * addresses and validation is an average over answered requests, so a caller
 * decides which clients and validators it accepts instead of trusting an
 * unfiltered average (which any Sybil could move).
 */
import { createPublicClient, http, type Address, type Hex, type PublicClient } from 'viem';
import { IDENTITY_REGISTRY_ABI, REPUTATION_REGISTRY_ABI, VALIDATION_REGISTRY_ABI } from './abis.js';

export interface ERC8004Addresses {
  identityRegistry: Address;
  reputationRegistry?: Address;
  validationRegistry?: Address;
}

export interface AgentIdentity {
  agentId: bigint;
  owner: Address;
  agentURI: string;
  agentWallet: Address;
}

export interface ReputationSummary {
  count: number;
  /** Summary at `decimals` precision. */
  value: number;
  decimals: number;
  /** `value` scaled to 18 decimals, comparable across registries. */
  normalized: number;
}

export interface ValidationSummary {
  count: number;
  /** 0..100, averaged over answered requests. */
  avgResponse: number;
}

export class ERC8004Client {
  private readonly client: PublicClient;
  private readonly identity: Address;
  private readonly reputation?: Address;
  private readonly validation?: Address;

  constructor(addresses: ERC8004Addresses, options: { rpcUrl?: string; client?: PublicClient } = {}) {
    if (!options.rpcUrl && !options.client) {
      throw new Error('ERC8004Client needs an rpcUrl or a viem client');
    }
    this.identity = addresses.identityRegistry;
    this.reputation = addresses.reputationRegistry;
    this.validation = addresses.validationRegistry;
    this.client =
      options.client ??
      createPublicClient({
        transport: http(options.rpcUrl),
      });
  }

  /** The agent's ERC-721 identity, or null when the id was never registered. */
  async getAgent(agentId: bigint): Promise<AgentIdentity | null> {
    let owner: Address;
    try {
      owner = await this.client.readContract({
        address: this.identity,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: 'ownerOf',
        args: [agentId],
      });
    } catch {
      return null;
    }
    const [agentURI, agentWallet] = await Promise.all([
      this.client.readContract({
        address: this.identity,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: 'tokenURI',
        args: [agentId],
      }),
      this.client.readContract({
        address: this.identity,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: 'getAgentWallet',
        args: [agentId],
      }),
    ]);
    return { agentId, owner, agentURI, agentWallet };
  }

  async getMetadata(agentId: bigint, key: string): Promise<Hex> {
    return this.client.readContract({
      address: this.identity,
      abi: IDENTITY_REGISTRY_ABI,
      functionName: 'getMetadata',
      args: [agentId, key],
    });
  }

  async getClients(agentId: bigint): Promise<Address[]> {
    const clients = await this.client.readContract({
      address: this.requireReputation(),
      abi: REPUTATION_REGISTRY_ABI,
      functionName: 'getClients',
      args: [agentId],
    });
    return [...clients];
  }

  /**
   * Reputation summary over `clientAddresses` only. Pass the addresses you
   * accept; the registry refuses an empty set by design.
   */
  async reputationSummary(
    agentId: bigint,
    clientAddresses: Address[],
    tags: { tag1?: string; tag2?: string } = {}
  ): Promise<ReputationSummary> {
    if (clientAddresses.length === 0) {
      throw new Error('reputationSummary needs at least one client address');
    }
    const [count, value, decimals] = await this.client.readContract({
      address: this.requireReputation(),
      abi: REPUTATION_REGISTRY_ABI,
      functionName: 'getSummary',
      args: [agentId, clientAddresses, tags.tag1 ?? '', tags.tag2 ?? ''],
    });
    const numeric = Number(value);
    return {
      count: Number(count),
      value: numeric / 10 ** Number(decimals),
      decimals: Number(decimals),
      normalized: numeric / 10 ** Number(decimals),
    };
  }

  /** Validation average over answered requests, optionally filtered. */
  async validationSummary(
    agentId: bigint,
    filters: { validators?: Address[]; tag?: string } = {}
  ): Promise<ValidationSummary> {
    if (!this.validation) {
      throw new Error('No validation registry configured');
    }
    const [count, avgResponse] = await this.client.readContract({
      address: this.validation,
      abi: VALIDATION_REGISTRY_ABI,
      functionName: 'getSummary',
      args: [agentId, filters.validators ?? [], filters.tag ?? ''],
    });
    return { count: Number(count), avgResponse: Number(avgResponse) };
  }

  private requireReputation(): Address {
    if (!this.reputation) throw new Error('No reputation registry configured');
    return this.reputation;
  }
}
