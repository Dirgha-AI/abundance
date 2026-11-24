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

/** ERC-20 Transfer event topic: keccak256("Transfer(address,address,uint256)") */
export const ERC20_TRANSFER_TOPIC: Hex = keccak256(
  toHex('Transfer(address,address,uint256)')
);

export interface OnchainVerificationResult {
  verified: boolean;
  receipt?: Awaited<ReturnType<PublicClient['getTransactionReceipt']>>;
  transferLog?: { topics: string[]; data: string; address: Hex };
  reason?: string;
}

/** Supported settlement tokens. */
export interface SettlementToken {
  symbol: string;
  contract: Hex;
  decimals: number;
}

/** Built-in token registry (tUSD8 on QDay Aevum + USDC). */
export const SETTLEMENT_TOKENS: Record<string, SettlementToken> = {
  tUSD8: {
    symbol: 'tUSD8',
    contract: AEVUM_NETWORK.tusd8Contract as Hex,
    decimals: 6,
  },
  USDC: {
    symbol: 'USDC',
    contract: (process.env.USDC_CONTRACT_ADDRESS as Hex) ||
      ('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Hex), // Base USDC
    decimals: 6,
  },
};

/**
 * Verifies tUSD8 stablecoin transfers on QDay Aevum (chain 44005).
 *
 * Guarantees:
 *   - Transaction is mined and successful (receipt.status === 'success')
 *   - ERC-20 Transfer event matches expected from / to / value
 *   - paymentId non-reuse: each paymentId can only be verified once
 *
 * Falls back gracefully when the RPC is unreachable (returns unverified).
 */
export class OnchainPaymentVerifier {
  private readonly client: PublicClient;
  private readonly tusd8Contract: Hex;
  /** In-memory paymentId non-reuse registry. Backed by PostgreSQL idempotency keys in production. */
  private readonly confirmedPaymentIds = new Set<string>();

  constructor(rpcUrl?: string, tusd8Contract?: Hex) {
    this.client = createPublicClient({
      chain: qdayAevumChain,
      transport: http(rpcUrl || process.env.QDAY_AEVUM_RPC_URL || AEVUM_NETWORK.rpcUrl),
    });
    this.tusd8Contract =
      tusd8Contract || (AEVUM_NETWORK.tusd8Contract as Hex);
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
    /** ERC-20 token contract to match against (defaults to tUSD8). */
    tokenContract?: Hex;
  }): Promise<OnchainVerificationResult> {
    const { txHash, expectedFrom, expectedTo, expectedValueMicro, paymentId } =
      input;
    const tokenContract = (input.tokenContract || this.tusd8Contract).toLowerCase();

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
      receipt = await this.client.getTransactionReceipt({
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
