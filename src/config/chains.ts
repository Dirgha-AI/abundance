import type { Hex } from 'viem';
import { AEVUM_NETWORK } from '../bank/types.js';

/**
 * Canonical chain registry.
 *
 * Everything that touches a chain — payment verification, x402 network
 * advertisement, escrow deployment — resolves its parameters here instead of
 * hardcoding one network. Addresses are Circle's published USDC deployments
 * (developers.circle.com/stablecoins/usdc-contract-addresses) plus QDay's own
 * tUSD8 on Aevum testnet.
 *
 * Adding a chain is one entry, not a code change scattered across modules.
 */

export interface SettlementTokenConfig {
  symbol: string;
  address: Hex;
  decimals: number;
}

export interface ChainConfig {
  /** Registry key, also the x402 network name. */
  key: string;
  /** CAIP-2 identifier used by x402 (`eip155:<chainId>`). */
  caip2: string;
  chainId: number;
  name: string;
  testnet: boolean;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  /** Environment variable that overrides the RPC endpoint. */
  rpcEnv: string;
  defaultRpcUrl: string;
  explorer?: string;
  /**
   * Advisory only, never a settlement gate: a block depth is sequencer trust,
   * not finality. Settlement requires the transaction's block to be at or below
   * the chain's own `finalized` tag (see onchain-verifier.ts); this count is a
   * rough expectation for operators and dashboards.
   */
  confirmations: number;
  /** Settlement tokens available on this chain, keyed by symbol. */
  tokens: Record<string, SettlementTokenConfig>;
  /** Escrow address once deployed here, so the same treasury is addressable per chain. */
  escrow?: Hex;
  /** ERC-8004 reputation registry, where one is deployed alongside the escrow. */
  reputationRegistry?: Hex;
}

const USDC_DECIMALS = 6;

export const CHAINS: Record<string, ChainConfig> = {
  ethereum: {
    key: 'ethereum',
    caip2: 'eip155:1',
    chainId: 1,
    name: 'Ethereum',
    testnet: false,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'ETHEREUM_RPC_URL',
    defaultRpcUrl: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    confirmations: 12,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        decimals: USDC_DECIMALS,
      },
    },
  },
  base: {
    key: 'base',
    caip2: 'eip155:8453',
    chainId: 8453,
    name: 'Base',
    testnet: false,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'BASE_RPC_URL',
    defaultRpcUrl: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
    confirmations: 10,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        decimals: USDC_DECIMALS,
      },
    },
  },
  arbitrum: {
    key: 'arbitrum',
    caip2: 'eip155:42161',
    chainId: 42161,
    name: 'Arbitrum One',
    testnet: false,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'ARBITRUM_RPC_URL',
    defaultRpcUrl: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    confirmations: 1,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        decimals: USDC_DECIMALS,
      },
    },
  },
  optimism: {
    key: 'optimism',
    caip2: 'eip155:10',
    chainId: 10,
    name: 'OP Mainnet',
    testnet: false,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'OPTIMISM_RPC_URL',
    defaultRpcUrl: 'https://mainnet.optimism.io',
    explorer: 'https://optimistic.etherscan.io',
    confirmations: 1,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
        decimals: USDC_DECIMALS,
      },
    },
  },
  polygon: {
    key: 'polygon',
    caip2: 'eip155:137',
    chainId: 137,
    name: 'Polygon PoS',
    testnet: false,
    nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
    rpcEnv: 'POLYGON_RPC_URL',
    defaultRpcUrl: 'https://polygon-rpc.com',
    explorer: 'https://polygonscan.com',
    confirmations: 128,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        decimals: USDC_DECIMALS,
      },
    },
  },
  'qday-aevum': {
    key: 'qday-aevum',
    caip2: `eip155:${AEVUM_NETWORK.chainId}`,
    chainId: AEVUM_NETWORK.chainId,
    name: AEVUM_NETWORK.name,
    testnet: true,
    nativeCurrency: {
      name: AEVUM_NETWORK.nativeCurrency.name,
      symbol: AEVUM_NETWORK.nativeCurrency.symbol,
      decimals: AEVUM_NETWORK.nativeCurrency.decimals,
    },
    rpcEnv: 'QDAY_AEVUM_RPC_URL',
    defaultRpcUrl: AEVUM_NETWORK.rpcUrl,
    explorer: 'https://explorer-test.qday.info',
    confirmations: 1,
    tokens: {
      tUSD8: {
        symbol: 'tUSD8',
        address: AEVUM_NETWORK.tusd8Contract as Hex,
        decimals: USDC_DECIMALS,
      },
    },
    // Deployed 2026-11-27 from script/Deploy.s.sol at commit e9218b0.
    escrow: '0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa',
    reputationRegistry: '0xa47f827E4177935C63213361fd91DF3f379a30AC',
  },
  sepolia: {
    key: 'sepolia',
    caip2: 'eip155:11155111',
    chainId: 11155111,
    name: 'Ethereum Sepolia',
    testnet: true,
    nativeCurrency: { name: 'Sepolia Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'SEPOLIA_RPC_URL',
    defaultRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
    explorer: 'https://sepolia.etherscan.io',
    confirmations: 3,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
        decimals: USDC_DECIMALS,
      },
    },
  },
  'base-sepolia': {
    key: 'base-sepolia',
    caip2: 'eip155:84532',
    chainId: 84532,
    name: 'Base Sepolia',
    testnet: true,
    nativeCurrency: { name: 'Sepolia Ether', symbol: 'ETH', decimals: 18 },
    rpcEnv: 'BASE_SEPOLIA_RPC_URL',
    defaultRpcUrl: 'https://sepolia.base.org',
    explorer: 'https://base-sepolia.blockscout.com',
    confirmations: 2,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        decimals: USDC_DECIMALS,
      },
    },
  },
  celo: {
    key: 'celo',
    caip2: 'eip155:42220',
    chainId: 42220,
    name: 'Celo',
    testnet: false,
    nativeCurrency: { name: 'CELO', symbol: 'CELO', decimals: 18 },
    rpcEnv: 'CELO_RPC_URL',
    defaultRpcUrl: 'https://forno.celo.org',
    explorer: 'https://celoscan.io',
    confirmations: 1,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
        decimals: USDC_DECIMALS,
      },
    },
  },
  'celo-sepolia': {
    key: 'celo-sepolia',
    caip2: 'eip155:11142220',
    chainId: 11142220,
    name: 'Celo Sepolia',
    testnet: true,
    nativeCurrency: { name: 'CELO', symbol: 'CELO', decimals: 18 },
    rpcEnv: 'CELO_SEPOLIA_RPC_URL',
    defaultRpcUrl: 'https://forno.celo-sepolia.celo-testnet.org',
    explorer: 'https://celo-sepolia.blockscout.com',
    confirmations: 1,
    tokens: {
      USDC: {
        symbol: 'USDC',
        address: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
        decimals: USDC_DECIMALS,
      },
    },
    // Deployed 2026-12-06 deterministically (script/Deploy.s.sol runDeterministic)
    // with Celo Sepolia USDC; testnet proof for the mainnet deploy path.
    escrow: '0x6b600db8C89FBb6dd101E1E9f65546e0600E8a1d',
  },
};

/**
 * The chain the treasury settles on unless an operator says otherwise.
 *
 * Base, not a testnet: a treasury that defaults to a test network is a demo,
 * and shipping that default into production is how a demo becomes an incident.
 * `DEFAULT_CHAIN_KEY` moves it; {@link assertProductionChain} refuses a testnet
 * default when the process says it is production.
 */
export const DEFAULT_CHAIN_KEY = process.env.DEFAULT_CHAIN_KEY || 'base';

if (!CHAINS[DEFAULT_CHAIN_KEY]) {
  throw new Error(
    `DEFAULT_CHAIN_KEY=${DEFAULT_CHAIN_KEY} is not a chain in the registry (${Object.keys(CHAINS).join(', ')})`
  );
}

/**
 * Refuse to start a production process on a testnet settlement chain.
 *
 * Called from the daemon at boot. Returns the resolved chain so a caller can log
 * it; throws rather than warning, because a testnet default in production means
 * payments that look settled and are worth nothing.
 */
export function assertProductionChain(env: NodeJS.ProcessEnv = process.env): ChainConfig {
  const key = env.DEFAULT_CHAIN_KEY || DEFAULT_CHAIN_KEY;
  const chain = getChain(key);
  if (env.NODE_ENV === 'production' && chain.testnet) {
    throw new Error(
      `Refusing to boot: production settlement chain ${chain.key} is a testnet. Set DEFAULT_CHAIN_KEY to a mainnet chain.`
    );
  }
  return chain;
}

export function listChains(): ChainConfig[] {
  return Object.values(CHAINS);
}

/** Look a chain up by registry key or CAIP-2 identifier. */
export function getChain(keyOrCaip2: string): ChainConfig {
  const direct = CHAINS[keyOrCaip2];
  if (direct) return direct;
  const byCaip2 = Object.values(CHAINS).find((c) => c.caip2 === keyOrCaip2);
  if (byCaip2) return byCaip2;
  throw new Error(`Unknown chain: ${keyOrCaip2}`);
}

/** Look a chain up by numeric chain id. */
export function getChainById(chainId: number): ChainConfig {
  const match = Object.values(CHAINS).find((c) => c.chainId === chainId);
  if (!match) throw new Error(`Unknown chain id: ${chainId}`);
  return match;
}

/** RPC endpoint for a chain: operator override first, published default second. */
export function resolveRpcUrl(chain: ChainConfig): string {
  return process.env[chain.rpcEnv] || chain.defaultRpcUrl;
}

/** Settlement token on a chain, or a throw — never a silent fallback. */
export function getSettlementToken(chain: ChainConfig, symbol: string): SettlementTokenConfig {
  const token = chain.tokens[symbol];
  if (!token) {
    const available = Object.keys(chain.tokens).join(', ') || 'none';
    throw new Error(`Token ${symbol} is not configured on ${chain.key} (available: ${available})`);
  }
  return token;
}

/** Exploit-proof lookup for a token contract address: which chain does it live on? */
export function findChainByTokenAddress(address: string): ChainConfig | undefined {
  const needle = address.toLowerCase();
  return Object.values(CHAINS).find((chain) =>
    Object.values(chain.tokens).some((token) => token.address.toLowerCase() === needle)
  );
}
