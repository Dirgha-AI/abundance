import {
  createPublicClient,
  defineChain,
  http,
  keccak256,
  toHex,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  CHAINS,
  DEFAULT_CHAIN_KEY,
  getChain,
  resolveRpcUrl,
  findChainByTokenAddress,
  type ChainConfig,
} from '../config/chains.js';
import { crossCheckOutcome, providerLabel, toComparableReceipt } from './receipt-crosscheck.js';

/** Project a registry entry onto the viem chain shape. */
export function toViemChain(config: ChainConfig): Chain {
  return defineChain({
    id: config.chainId,
    name: config.name,
    nativeCurrency: config.nativeCurrency,
    rpcUrls: {
      default: { http: [resolveRpcUrl(config)] },
    },
    blockExplorers: config.explorer
      ? { default: { name: config.name, url: config.explorer } }
      : undefined,
    testnet: config.testnet,
  });
}


/** ERC-20 Transfer event topic: keccak256("Transfer(address,address,uint256)") */
export const ERC20_TRANSFER_TOPIC: Hex = keccak256(
  toHex('Transfer(address,address,uint256)')
);

export interface OnchainVerificationResult {
  verified: boolean;
  receipt?: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
  transferLog?: { topics: string[]; data: string; address: Hex };
  reason?: string;
  /** Hosts of the independent RPCs that confirmed this transaction. */
  confirmedBy?: string[];
}

/** Supported settlement tokens. */
export interface SettlementToken {
  symbol: string;
  contract: Hex;
  decimals: number;
}

/**
 * Default settlement tokens, keyed by symbol.
 *
 * These are the tokens on {@link DEFAULT_CHAIN_KEY}. A token address is only
 * meaningful together with its chain — passing a Base USDC address to an Aevum
 * RPC silently verifies against the wrong ledger — so verification resolves the
 * pair through the chain registry rather than from this table alone.
 */
export const SETTLEMENT_TOKENS: Record<string, SettlementToken> = {
  tUSD8: {
    symbol: 'tUSD8',
    contract: CHAINS['qday-aevum'].tokens.tUSD8.address,
    decimals: CHAINS['qday-aevum'].tokens.tUSD8.decimals,
  },
  USDC: {
    symbol: 'USDC',
    contract:
      (process.env.USDC_CONTRACT_ADDRESS as Hex) || CHAINS.base.tokens.USDC.address,
    decimals: CHAINS.base.tokens.USDC.decimals,
  },
};

/**
 * Verifies settlement-token transfers (USDC on Base by default, tUSD8 on QDay
 * Aevum) before an x402 resource is released.
 *
 * Guarantees:
 *   - The transaction's block is at or below the chain's `finalized` tag
 *   - Transaction is mined and successful (receipt.status === 'success')
 *   - ERC-20 Transfer event matches expected from / to / value
 *   - paymentId non-reuse: each paymentId can only be verified once
 *
 * Falls back gracefully when the RPC is unreachable (returns unverified).
 */
export interface VerifierOptions {
  /** Registry key or CAIP-2 id of the chain to verify against. Defaults to qday-aevum. */
  chain?: string;
  /** Override the RPC endpoint for the selected chain. */
  rpcUrl?: string;
  /** Override the default settlement token on the selected chain. */
  tokenContract?: Hex;
  /**
   * A second, independent RPC for the same chain. When set, every receipt must be
   * reproduced by it before the payment counts.
   */
  secondaryRpcUrl?: string;
  /**
   * Independent providers that must agree before a payment is verified. Default 1
   * (primary only). Set 2 in production: one RPC is one point of trust.
   */
  minConfirmations?: number;
  /**
   * Pre-built clients per chain key, mainly for tests and for a caller that
   * already owns a transport. A chain not listed here gets an HTTP client.
   */
  publicClients?: Record<string, PublicClient>;
}

export class OnchainPaymentVerifier {
  private readonly defaultChainKey: string;
  private readonly rpcOverride?: string;
  private readonly secondaryRpcOverride?: string;
  private readonly minConfirmations: number;
  private readonly tokenOverride?: Hex;
  private readonly injectedClients: Record<string, PublicClient>;
  private readonly clients = new Map<number, PublicClient>();
  private readonly secondaryClients = new Map<number, PublicClient | null>();
  /** In-memory paymentId non-reuse registry. Backed by PostgreSQL idempotency keys in production. */
  private readonly confirmedPaymentIds = new Set<string>();

  constructor(options?: string | VerifierOptions, legacyToken?: Hex) {
    if (typeof options === 'string') {
      // Legacy form: new OnchainPaymentVerifier(rpcUrl, tokenContract)
      this.defaultChainKey = DEFAULT_CHAIN_KEY;
      this.rpcOverride = options;
      this.secondaryRpcOverride = undefined;
      this.minConfirmations = 1;
      this.tokenOverride = legacyToken;
      this.injectedClients = {};
    } else {
      this.defaultChainKey = options?.chain ?? DEFAULT_CHAIN_KEY;
      this.rpcOverride = options?.rpcUrl;
      this.secondaryRpcOverride = options?.secondaryRpcUrl;
      this.minConfirmations = options?.minConfirmations ?? 1;
      this.tokenOverride = options?.tokenContract;
      this.injectedClients = options?.publicClients ?? {};
      // Fail on a typo at construction rather than at the first payment.
      getChain(this.defaultChainKey);
    }
  }

  /** The second, independent provider for a chain, or null when none is configured. */
  private secondaryClientFor(config: ChainConfig): PublicClient | null {
    if (this.secondaryClients.has(config.chainId)) {
      return this.secondaryClients.get(config.chainId) ?? null;
    }
    const url =
      this.secondaryRpcOverride ||
      process.env[`${config.rpcEnv}_SECONDARY`];
    if (!url) {
      this.secondaryClients.set(config.chainId, null);
      return null;
    }
    const client = createPublicClient({
      chain: toViemChain(config),
      transport: http(url),
    });
    this.secondaryClients.set(config.chainId, client);
    return client;
  }

  /** One public client per chain: an injected one, else created on demand. */
  private clientFor(config: ChainConfig): PublicClient {
    const injected = this.injectedClients[config.key];
    if (injected) return injected;
    const existing = this.clients.get(config.chainId);
    if (existing) return existing;
    const client = createPublicClient({
      chain: toViemChain(config),
      transport: http(this.rpcOverride || resolveRpcUrl(config)),
    });
    this.clients.set(config.chainId, client);
    return client;
  }

  /**
   * Verify an on-chain tUSD8 transfer before releasing the x402 resource.
   *
   * @param txHash - On-chain transaction hash (0x-prefixed)
   * @param expectedFrom - Entity treasury address that should have sent the tokens
   * @param expectedTo - Payee address that should have received the tokens
   * @param expectedValueMicro - Amount in micro-tUSD8 (6 decimals, matches on-chain)
   * @param paymentId - Unique payment identifier for non-reuse enforcement
   */
  async verifyPayment(input: {
    txHash: Hex;
    expectedFrom: Hex;
    expectedTo: Hex;
    expectedValueMicro: number;
    paymentId: string;
    /** Registry key or CAIP-2 id of the chain this transaction is on. */
    chain?: string;
    /** Settlement token symbol on that chain (e.g. "USDC", "tUSD8"). */
    settlementToken?: string;
    /** ERC-20 token contract to match against, overriding the chain default. */
    tokenContract?: Hex;
  }): Promise<OnchainVerificationResult> {
    const { txHash, expectedFrom, expectedTo, expectedValueMicro, paymentId } =
      input;

    const chainConfig = getChain(input.chain ?? this.defaultChainKey);
    const client = this.clientFor(chainConfig);

    const namedToken = input.settlementToken ? chainConfig.tokens[input.settlementToken] : undefined;
    if (input.settlementToken && !namedToken) {
      return {
        verified: false,
        reason: `Token ${input.settlementToken} is not configured on ${chainConfig.key}`,
      };
    }

    const tokenContract = (
      input.tokenContract ||
      namedToken?.address ||
      this.tokenOverride ||
      Object.values(chainConfig.tokens)[0]?.address ||
      ''
    ).toLowerCase();

    if (!tokenContract) {
      return {
        verified: false,
        reason: `No settlement token configured for ${chainConfig.key}`,
      };
    }

    // A token address only means something on its own chain. Verifying Base USDC
    // against Aevum's RPC would silently "succeed" against the wrong ledger.
    const tokenChain = findChainByTokenAddress(tokenContract);
    if (tokenChain && tokenChain.chainId !== chainConfig.chainId) {
      return {
        verified: false,
        reason: `Token ${tokenContract} is on ${tokenChain.key}, not ${chainConfig.key}`,
      };
    }

    // --- Non-reuse check ---
    if (this.confirmedPaymentIds.has(paymentId)) {
      return {
        verified: false,
        reason: `Payment ID already used: ${paymentId}`,
      };
    }

    // --- Receipt lookup ---
    let receipt: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
    try {
      receipt = await client.getTransactionReceipt({
        hash: txHash,
      });
    } catch (err) {
      return {
        verified: false,
        reason: `Transaction receipt not found: ${(err as Error).message}`,
      };
    }

    if (!receipt) {
      return {
        verified: false,
        reason:
          'Transaction not yet mined (pending). Retry once confirmed on-chain.',
      };
    }

    // --- Execution status ---
    if (receipt.status !== 'success') {
      return {
        verified: false,
        reason: `Transaction failed on-chain (status: ${receipt.status})`,
        receipt,
      };
    }

    // --- Finality ---
    // A receipt at the tip can still be reorganised away, and a block depth is
    // not the chain's finality guarantee. Credit only a transaction whose block
    // is at or below the chain's own `finalized` tag.
    let finalized: Awaited<ReturnType<PublicClient['getBlock']>>;
    try {
      finalized = await client.getBlock({ blockTag: 'finalized' });
    } catch (err) {
      return {
        verified: false,
        receipt,
        reason: `Could not read the finalized block on ${chainConfig.key}: ${(err as Error).message}`,
      };
    }
    if (finalized.number === null) {
      return {
        verified: false,
        receipt,
        reason: `The finalized block on ${chainConfig.key} has no number; refusing to credit.`,
      };
    }
    if (receipt.blockNumber > finalized.number) {
      return {
        verified: false,
        receipt,
        reason: `Block ${receipt.blockNumber} is above the finalized block ${finalized.number} on ${chainConfig.key}. Retry once finalized.`,
      };
    }

    // --- Independent provider cross-check ---
    // One RPC is one point of trust. Ask a second provider for the same receipt
    // and refuse when the answers differ.
    const primaryHost = providerLabel(this.rpcOverride || resolveRpcUrl(chainConfig));
    const secondary = this.secondaryClientFor(chainConfig);
    const secondaryLabel = secondary
      ? providerLabel(
          this.secondaryRpcOverride ||
            process.env[`${chainConfig.rpcEnv}_SECONDARY`] ||
            'secondary'
        )
      : undefined;

    let secondaryInput: Parameters<typeof crossCheckOutcome>[0]['secondary'];
    if (secondary) {
      try {
        const secondaryReceipt = await secondary.getTransactionReceipt({ hash: txHash });
        secondaryInput = { receipt: toComparableReceipt(secondaryReceipt as never) };
      } catch (err) {
        secondaryInput = { error: (err as Error).message };
      }
    }

    const policy = crossCheckOutcome({
      primary: toComparableReceipt(receipt as never),
      secondary: secondaryInput,
      labels: { primary: primaryHost, secondary: secondaryLabel },
      minConfirmations: this.minConfirmations,
    });
    if (!policy.ok) {
      return {
        verified: false,
        receipt,
        reason: `${policy.reason} (configure ${chainConfig.rpcEnv}_SECONDARY)`,
      };
    }
    const confirmedBy = policy.confirmedBy;

    // --- ERC-20 Transfer event matching ---
    const transferLogs = receipt.logs.filter(
      (log) =>
        log.address.toLowerCase() === tokenContract &&
        log.topics[0] === ERC20_TRANSFER_TOPIC
    );

    const expectedValueBigInt = BigInt(expectedValueMicro); // 6 decimals = micro-tUSD8

    const matchingTransfer = transferLogs.find((log) => {
      // topics[1] = from (indexed, 32 bytes, right-padded)
      // topics[2] = to (indexed, 32 bytes, right-padded)
      // data = value (uint256)
      const from = `0x${(log.topics[1] as Hex).slice(-40)}` as Hex;
      const to = `0x${(log.topics[2] as Hex).slice(-40)}` as Hex;
      const value = BigInt(log.data as Hex);
      return (
        from.toLowerCase() === expectedFrom.toLowerCase() &&
        to.toLowerCase() === expectedTo.toLowerCase() &&
        value === expectedValueBigInt
      );
    });

    if (!matchingTransfer) {
      return {
        verified: false,
        reason:
          'No matching ERC-20 Transfer event (from/to/value mismatch)',
        receipt,
      };
    }

    // --- Mark paymentId as consumed (non-reuse) ---
    this.confirmedPaymentIds.add(paymentId);

    return {
      verified: true,
      receipt,
      transferLog: {
        address: matchingTransfer.address,
        topics: matchingTransfer.topics,
        data: matchingTransfer.data,
      },
      confirmedBy,
    };
  }

  /** Check whether a paymentId has already been consumed (without verifying). */
  isPaymentIdUsed(paymentId: string): boolean {
    return this.confirmedPaymentIds.has(paymentId);
  }

  /** Clear the non-reuse registry (testing only). */
  clearRegistry(): void {
    this.confirmedPaymentIds.clear();
  }
}

export const onchainVerifier = new OnchainPaymentVerifier();
