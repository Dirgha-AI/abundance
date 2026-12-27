/**
 * x402 V2 payment scheme adapter (upstream `@x402/*` SDK, Apache-2.0).
 *
 * V2 changes what a payment *is*. V1 made the payer broadcast an ERC-20
 * transfer and hand the treasury a txHash. V2 carries a signed EIP-3009
 * `TransferWithAuthorization` in a `PAYMENT-SIGNATURE` header; whoever
 * broadcasts it — our facilitator or a third-party one — pays the gas, so the
 * payer never needs a funded account or its own transaction.
 *
 * This module is the only place the treasury speaks V2. It builds the 402
 * challenge with the SDK's exact-EVM *server* scheme, decodes and verifies the
 * client payload with the SDK's exact-EVM *facilitator* scheme, and settles
 * on-chain only when a facilitator signer is configured. The protocol details
 * (payload shape, base64 headers, signature semantics, simulation) are the
 * SDK's; the ledger, spend caps and audit trail remain the engine's.
 *
 * Guard rail: EIP-3009 is a *token* capability, not a chain guarantee. A token
 * that lacks `transferWithAuthorization` would produce a challenge no payer can
 * honour, so V2 is refused at runtime when the settlement token cannot perform
 * it — see {@link X402V2Adapter.capability}.
 */

import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme as ExactEvmServerScheme } from '@x402/evm/exact/server';
import { ExactEvmScheme as ExactEvmFacilitatorScheme } from '@x402/evm/exact/facilitator';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
} from '@x402/core/types';
import {
  getChain,
  getSettlementToken,
  DEFAULT_CHAIN_KEY,
  resolveRpcUrl,
  type ChainConfig,
} from '../config/chains.js';
import type { X402Challenge } from '../bank/types.js';
import { toViemChain } from './onchain-verifier.js';
import { dataSuffixForChain } from './builder-code.js';

/** The x402 protocol version this adapter emits and accepts. */
export const X402_V2_VERSION = 2;

/** V2 wire headers (base64 JSON), per the upstream spec. */
export const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
export const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';

/**
 * x402 HTTP transport: the encoded `PAYMENT-REQUIRED` header should stay at or
 * under 8,190 bytes (aiohttp rejects a single header value over that, and
 * undici overflows at 16 KB of response headers in total). Extensions count
 * toward the limit, so when a challenge is too large the optional extensions
 * are dropped in order — bazaar first (largest schema), then offer-receipt —
 * before giving up.
 */
export const MAX_PAYMENT_REQUIRED_HEADER_BYTES = 8190;

function encodeChallengeWithinHeaderLimit(paymentRequired: PaymentRequired): X402V2Challenge {
  const header = encodePaymentRequiredHeader(paymentRequired);
  if (header.length <= MAX_PAYMENT_REQUIRED_HEADER_BYTES) return { paymentRequired, header };
  const extensions = paymentRequired.extensions;
  if (extensions) {
    const kept: Record<string, unknown> = { ...extensions };
    for (const key of ['bazaar', 'offer-receipt']) {
      if (!(key in kept)) continue;
      delete kept[key];
      const candidate: PaymentRequired =
        Object.keys(kept).length > 0
          ? { ...paymentRequired, extensions: kept }
          : (({ extensions: _dropped, ...rest }) => rest)(paymentRequired);
      const encoded = encodePaymentRequiredHeader(candidate);
      if (encoded.length <= MAX_PAYMENT_REQUIRED_HEADER_BYTES) {
        return { paymentRequired: candidate, header: encoded };
      }
    }
    const bare = (({ extensions: _dropped, ...rest }) => rest)(paymentRequired);
    const bareHeader = encodePaymentRequiredHeader(bare);
    if (bareHeader.length <= MAX_PAYMENT_REQUIRED_HEADER_BYTES) {
      return { paymentRequired: bare, header: bareHeader };
    }
  }
  throw new Error(
    `PAYMENT-REQUIRED header is ${header.length} bytes, over the ${MAX_PAYMENT_REQUIRED_HEADER_BYTES}-byte limit`
  );
}

/** Settlement token symbol the treasury prices V2 payments in. */
const X402_SETTLEMENT_SYMBOL = 'tUSD8';

/** The token a chain settles in: tUSD8 where deployed, its USDC deployment otherwise. */
type SettlementSymbol = 'tUSD8' | 'USDC';

function ownSettlementSymbol(chain: ChainConfig): SettlementSymbol {
  return chain.tokens.tUSD8 ? X402_SETTLEMENT_SYMBOL : 'USDC';
}

/**
 * EIP-712 domain defaults for a token that does not answer `name()`/`version()`.
 * The treasury always reads the deployed values first; these only cover a token
 * whose metadata getters revert.
 */
const FALLBACK_EIP712_DOMAIN = { name: 'tUSD8', version: '2' } as const;

/** EIP-3009 authorization fields, shared by the probe and its ABI. */
const EIP3009_ABI = [
  {
    name: 'transferWithAuthorization',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'from', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' },
      { name: 'validBefore', type: 'uint256' },
      { name: 'nonce', type: 'bytes32' },
      { name: 'v', type: 'uint8' },
      { name: 'r', type: 'bytes32' },
      { name: 's', type: 'bytes32' },
    ],
    outputs: [],
  },
] as const;

const ERC20_EIP712_METADATA_ABI = [
  { name: 'name', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'version', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
] as const;

/**
 * The subset of the SDK's `FacilitatorEvmSigner` this adapter calls.
 *
 * Declared structurally so a test can supply a stub, and so switching the
 * treasury's RPC client does not drag the SDK's private types into the repo.
 */
export interface X402FacilitatorSigner {
  getAddresses(): readonly `0x${string}`[];
  readContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    account?: `0x${string}`;
  }): Promise<unknown>;
  verifyTypedData(args: {
    address: `0x${string}`;
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
    signature: `0x${string}`;
  }): Promise<boolean>;
  writeContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args: readonly unknown[];
    gas?: bigint;
    dataSuffix?: `0x${string}`;
  }): Promise<`0x${string}`>;
  sendTransaction(args: { to: `0x${string}`; data: `0x${string}` }): Promise<`0x${string}`>;
  waitForTransactionReceipt(args: {
    hash: `0x${string}`;
    timeout?: number;
  }): Promise<{ status: string; logs?: readonly unknown[] }>;
  getCode(args: { address: `0x${string}` }): Promise<`0x${string}` | undefined>;
}

/** Whether the settlement token can perform EIP-3009, with the evidence. */
export interface Eip3009Capability {
  supported: boolean;
  /** Why we believe it: the revert the token produced, verbatim. */
  evidence: string;
}

export interface X402V2Challenge {
  /** Base64 `PaymentRequired` for the `PAYMENT-REQUIRED` header. */
  header: string;
  /** The same object, for a JSON body or a test. */
  paymentRequired: PaymentRequired;
}

export interface X402V2Verification {
  valid: boolean;
  payer?: Address;
  /** Human-readable reason (the SDK's message when it gave one). */
  reason?: string;
  /** Canonical x402 error code, safe for a client to match on. */
  invalidReason?: string;
  /** Free-form diagnostic beside the code. */
  invalidMessage?: string;
}

export interface X402V2Settlement {
  success: boolean;
  txHash?: Hex;
  reason?: string;
  /** Canonical x402 error code, safe for a client to match on. */
  errorReason?: string;
  /** Free-form diagnostic beside the code. */
  errorMessage?: string;
  /** True when the broadcast succeeded but confirmation could not be established. */
  pending?: boolean;
  network?: string;
  payer?: string;
  amount?: string;
}

/** One way to pay: a chain and the settlement token on it. */
export interface AcceptOption {
  chain: string;
  symbol: 'USDC' | 'tUSD8';
}

/**
 * `base:USDC,qday-aevum:tUSD8` → options. A bare chain key means its USD
 * stablecoin (USDC where configured, tUSD8 otherwise).
 */
export function parseAcceptChains(spec?: string): AcceptOption[] {
  if (!spec?.trim()) {
    return [
      { chain: 'base', symbol: 'USDC' },
      { chain: 'qday-aevum', symbol: 'tUSD8' },
    ];
  }
  return spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [chain, symbol] = part.split(':').map((s) => s.trim());
      const resolved = getChain(chain);
      const chosen = (symbol?.toUpperCase() as 'USDC' | 'tUSD8' | undefined)
        ?? (resolved.tokens.USDC ? 'USDC' : 'tUSD8');
      return { chain: resolved.key, symbol: chosen };
    });
}

export interface X402V2Options {
  /** Registry key or CAIP-2 id of the settlement chain. Defaults to the registry default. */
  chain?: string;
  /** Override the RPC endpoint for that chain. */
  rpcUrl?: string;
  /** Read client. Built from the chain registry when omitted. */
  publicClient?: PublicClient;
  /** Facilitator wallet that broadcasts settlements. Absent means verify-only. */
  walletClient?: WalletClient;
  /** Full signer override (tests). Takes precedence over the clients above. */
  signer?: X402FacilitatorSigner;
  /** Challenge lifetime. Defaults to 300 seconds. */
  maxTimeoutSeconds?: number;
  /**
   * Chains to advertise in `accepts`, e.g. `['base', 'qday-aevum']`. Defaults to
   * `X402_ACCEPT_CHAINS`, then to the adapter's own chain alone.
   */
  accepts?: AcceptOption[];
  /** Read clients per chain key, so a test or an operator can pin them. */
  publicClients?: Record<string, PublicClient>;
}

/** Raised when a chain's settlement token has no EIP-3009 support. */
export class X402Eip3009UnsupportedError extends Error {
  constructor(readonly capability: Eip3009Capability, chainKey: string) {
    super(
      `x402 V2 refused on ${chainKey}: settlement token does not implement EIP-3009 transferWithAuthorization (${capability.evidence})`
    );
    this.name = 'X402Eip3009UnsupportedError';
  }
}

/** Decode an ABI-encoded `Error(string)` revert payload, if that is what it is. */
function decodeRevertString(data: string): string | undefined {
  const hex = data.startsWith('0x') ? data.slice(2) : data;
  if (!hex.startsWith('08c379a0')) return undefined;
  const lengthHex = hex.slice(8 + 64, 8 + 128);
  const length = Number.parseInt(lengthHex, 16);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  const body = hex.slice(8 + 128, 8 + 128 + length * 2);
  try {
    return Buffer.from(body, 'hex').toString('utf8');
  } catch {
    return undefined;
  }
}

/** Pull revert data out of the various shapes viem and JSON-RPC surface. */
function revertDataFrom(error: unknown): string | undefined {
  const candidates: unknown[] = [];
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor; depth += 1) {
    candidates.push(cursor);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  for (const candidate of candidates) {
    const data = (candidate as { data?: unknown }).data;
    if (typeof data === 'string' && data.startsWith('0x') && data.length > 10) return data;
    const nested = (data as { data?: unknown } | undefined)?.data;
    if (typeof nested === 'string' && nested.startsWith('0x') && nested.length > 10) return nested;
  }
  return undefined;
}

/**
 * Ask the token itself whether it implements EIP-3009.
 *
 * The probe calls `transferWithAuthorization` with a zero signature. A token
 * that implements it reaches signature recovery and reverts with a reason
 * (`ECRecover: invalid signature`, `FiatTokenV2: authorization is expired`,
 * and friends); a token without the function reverts with empty data because
 * the dispatcher found no entry. Neither outcome moves funds.
 *
 * Bytecode scanning is deliberately not used: a token can dispatch through
 * hashed selectors and contain no literal selector bytes at all — tUSD8 is
 * exactly that, and behaviour is the only honest evidence.
 */
export async function probeEip3009(client: PublicClient, token: Address): Promise<Eip3009Capability> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const data = encodeFunctionData({
    abi: EIP3009_ABI,
    functionName: 'transferWithAuthorization',
    args: [zeroAddress, zeroAddress, 0n, now - 60n, now + 600n, zeroHash, 27, zeroHash, zeroHash],
  });

  try {
    await client.request({ method: 'eth_call', params: [{ to: token, data }, 'latest'] } as never);
    return {
      supported: false,
      evidence: 'transferWithAuthorization accepted a zero signature, which no EIP-3009 token does',
    };
  } catch (error) {
    const revertData = revertDataFrom(error);
    if (!revertData) {
      return {
        supported: false,
        evidence:
          'eth_call reverted with no data — the token has no dispatcher entry for selector 0xe3ee160e',
      };
    }
    const reason = decodeRevertString(revertData);
    if (!reason) {
      return {
        supported: false,
        evidence: `transferWithAuthorization reverted with unrecognised data ${revertData.slice(0, 18)}…`,
      };
    }
    const reachedSignatureCheck = /signature|ECRecover|EIP3009|authorization/i.test(reason);
    return {
      supported: reachedSignatureCheck,
      evidence: `transferWithAuthorization reverted with "${reason}"`,
    };
  }
}

export class X402V2Adapter {
  private readonly chain: ChainConfig;
  private readonly readClient: PublicClient;
  private readonly facilitatorSigner: X402FacilitatorSigner;
  private readonly walletClient?: WalletClient;
  private readonly maxTimeoutSeconds: number;
  private readonly serverScheme = new ExactEvmServerScheme();
  private readonly facilitatorScheme: ExactEvmFacilitatorScheme;
  private readonly domainCache = new Map<string, { name: string; version: string }>();
  private readonly acceptClients = new Map<string, PublicClient>();
  /** True when the caller injected a full signer (tests) — one scheme for every network. */
  private readonly signerInjected: boolean;
  /** Env-built facilitator wallets per chain id (positive results only, never cached misses). */
  private readonly walletCache = new Map<number, WalletClient>();
  private readonly injectedClients: Record<string, PublicClient>;
  /** Payment options advertised in `accepts`, the adapter's own chain first. */
  private readonly acceptedOptions: AcceptOption[];
  /** Symbol of the token this chain settles in: tUSD8 where deployed, USDC otherwise. */
  private readonly settlementSymbol: SettlementSymbol;
  private capabilityCache?: Eip3009Capability;

  constructor(options: X402V2Options = {}) {
    this.chain = getChain(options.chain ?? process.env.X402_NETWORK ?? DEFAULT_CHAIN_KEY);
    this.maxTimeoutSeconds = options.maxTimeoutSeconds ?? 300;
    this.walletClient = options.walletClient;
    this.readClient =
      options.publicClient ??
      createPublicClient({
        chain: toViemChain(this.chain),
        transport: http(options.rpcUrl ?? resolveRpcUrl(this.chain)),
      });
    this.signerInjected = Boolean(options.signer);
    this.facilitatorSigner = options.signer ?? this.signerFromClients();
    this.facilitatorScheme = new ExactEvmFacilitatorScheme(this.facilitatorSigner as never);
    this.injectedClients = options.publicClients ?? {};
    const advertised = options.accepts ?? parseAcceptChains(process.env.X402_ACCEPT_CHAINS);
    this.settlementSymbol = ownSettlementSymbol(this.chain);
    const own: AcceptOption = {
      chain: this.chain.key,
      symbol: this.settlementSymbol,
    };
    this.acceptedOptions = [
      own,
      ...advertised.filter((o) => !(o.chain === own.chain && o.symbol === own.symbol)),
    ];
  }

  /** The settlement chain this adapter speaks for. */
  get settlementChain(): ChainConfig {
    return this.chain;
  }

  /** CAIP-2 network id in the SDK's `Network` template type. */
  private get network(): Network {
    return this.chain.caip2 as Network;
  }

  /** Whether a facilitator wallet is configured, i.e. whether we can broadcast. */
  canSettleOnchain(): boolean {
    return Boolean(this.walletClient);
  }

  /**
   * Whether settlements can be broadcast for a network (registry key or CAIP-2).
   * With an injected signer every network is served by it; otherwise the
   * facilitator key env var must be present to build a wallet for that chain.
   */
  canSettleOn(network: string): boolean {
    if (this.signerInjected) return true;
    return Boolean(this.walletFor(getChain(network)));
  }

  /** Facilitator wallet for a chain: the adapter's own wallet, or an env-built per-chain one. */
  private walletFor(chain: ChainConfig): WalletClient | undefined {
    if (chain.chainId === this.chain.chainId) return this.walletClient;
    const cached = this.walletCache.get(chain.chainId);
    if (cached) return cached;
    const wallet = facilitatorWalletFromEnv(chain);
    if (wallet) this.walletCache.set(chain.chainId, wallet);
    return wallet;
  }

  /**
   * The facilitator scheme for a requirements network. The adapter's own chain
   * (and any injected-signer setup) uses the constructor scheme; other chains
   * get a scheme bound to that chain's read client and env-built wallet, so
   * verify/settle never silently read or broadcast on the wrong chain.
   */
  private schemeFor(network: string): ExactEvmFacilitatorScheme {
    const chain = getChain(network);
    if (this.signerInjected || chain.chainId === this.chain.chainId) return this.facilitatorScheme;
    return new ExactEvmFacilitatorScheme(
      this.signerFromClients(this.readClientFor(chain), this.walletFor(chain)) as never
    );
  }

  /**
   * Runtime capability gate. Cached: the answer is a property of the deployed
   * token, and a payment path should not pay an extra RPC round trip per call.
   */
  async capability(): Promise<Eip3009Capability> {
    if (!this.capabilityCache) {
      const token = this.settlementToken();
      this.capabilityCache = await probeEip3009(this.readClient, token.address);
    }
    return this.capabilityCache;
  }

  /** Throw when this chain's token cannot honour a V2 authorization. */
  async assertSupported(): Promise<Eip3009Capability> {
    const capability = await this.capability();
    if (!capability.supported) throw new X402Eip3009UnsupportedError(capability, this.chain.key);
    return capability;
  }

  /** SDK-shaped payment requirements for a treasury challenge. */
  async requirementsFor(challenge: X402Challenge): Promise<PaymentRequirements> {
    const token = this.settlementToken();
    const domain = await this.eip712Domain(token.address);
    return this.serverScheme.enhancePaymentRequirements(
      {
        scheme: 'exact',
        network: this.network,
        asset: token.address,
        amount: String(challenge.amountMicro),
        payTo: challenge.payeeAddress,
        maxTimeoutSeconds: this.maxTimeoutSeconds,
        extra: { name: domain.name, version: domain.version },
      },
      {
        x402Version: X402_V2_VERSION,
        scheme: 'exact',
        network: this.network,
        extra: {},
      },
      []
    );
  }

  /**
   * Every way we accept payment, one `accepts` entry per advertised chain.
   *
   * A2.1: a treasury buyer settles in Base USDC or Aevum tUSD8, and the 402 says
   * so. The adapter's own chain is always first, so the existing single-chain
   * flow keeps its requirement at index 0.
   */
  async acceptsFor(challenge: X402Challenge): Promise<PaymentRequirements[]> {
    const options: PaymentRequirements[] = [];
    for (const option of this.acceptedOptions) {
      try {
        const chain = getChain(option.chain);
        options.push(await this.requirementsOnChain(challenge, chain, option.symbol));
      } catch {
        // An unadvertised/misconfigured chain must not take the challenge down.
      }
    }
    return options.length ? options : [await this.requirementsFor(challenge)];
  }

  /**
   * Build the 402 challenge: SDK `PaymentRequired` plus its base64 header.
   *
   * `extensions` may be a plain object or a builder that receives the built
   * `PaymentRequired` and `accepts` (signed offers and bazaar discovery need
   * both). Extensions are omitted when the builder returns nothing.
   */
  async challengeFor(
    challenge: X402Challenge,
    resourceUrl: string,
    extensions?:
      | Record<string, unknown>
      | ((context: {
          paymentRequired: PaymentRequired;
          accepts: PaymentRequirements[];
        }) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined)
  ): Promise<X402V2Challenge> {
    const accepts = await this.acceptsFor(challenge);
    const paymentRequired: PaymentRequired = {
      x402Version: X402_V2_VERSION,
      error: 'Payment required',
      resource: {
        url: resourceUrl,
        description: challenge.resourceTitle,
        mimeType: 'application/json',
      },
      accepts,
    };
    const resolved =
      typeof extensions === 'function'
        ? await extensions({ paymentRequired, accepts })
        : extensions;
    if (resolved && Object.keys(resolved).length > 0) {
      paymentRequired.extensions = resolved;
    }
    return encodeChallengeWithinHeaderLimit(paymentRequired);
  }

  /** Decode an SDK `PAYMENT-SIGNATURE` header (throws on malformed input). */
  decodePaymentSignature(header: string): PaymentPayload {
    return decodePaymentSignatureHeader(header);
  }

  /** Verify a payload against our own requirements with the SDK's exact scheme. */
  async verifyPayment(
    payload: PaymentPayload,
    requirements: PaymentRequirements
  ): Promise<X402V2Verification> {
    let scheme: ExactEvmFacilitatorScheme;
    try {
      scheme = this.schemeFor(requirements.network as string);
    } catch {
      return {
        valid: false,
        reason: `Unknown settlement network ${requirements.network}`,
        invalidReason: 'invalid_network',
        invalidMessage: `Unknown settlement network ${requirements.network}`,
      };
    }
    const result = await scheme.verify(payload, requirements);
    return {
      valid: result.isValid,
      payer: result.payer as Address | undefined,
      reason: result.isValid ? undefined : result.invalidMessage ?? result.invalidReason,
      invalidReason: result.isValid ? undefined : result.invalidReason,
      invalidMessage: result.isValid ? undefined : result.invalidMessage,
    };
  }

  /**
   * Broadcast the authorization through the facilitator wallet.
   *
   * Without a facilitator key the treasury cannot sponsor gas, so settlement is
   * refused rather than reported as successful — a verified authorization is
   * not a settled one.
   */
  async settlePayment(
    payload: PaymentPayload,
    requirements: PaymentRequirements
  ): Promise<X402V2Settlement> {
    let chain: ChainConfig;
    try {
      chain = getChain(requirements.network as string);
    } catch {
      return {
        success: false,
        reason: `Unknown settlement network ${requirements.network}`,
        errorReason: 'invalid_network',
        errorMessage: `Unknown settlement network ${requirements.network}`,
      };
    }
    if (!this.signerInjected && !this.walletFor(chain)) {
      const message = `No facilitator signer configured for ${chain.key}: set X402_FACILITATOR_PRIVATE_KEY to broadcast V2 settlements on this chain`;
      return {
        success: false,
        reason: message,
        errorReason: 'unexpected_settle_error',
        errorMessage: message,
      };
    }
    const result = await this.schemeFor(requirements.network as string).settle(payload, requirements);
    const errorReason = result.success ? undefined : result.errorReason;
    return {
      success: result.success,
      txHash: result.transaction ? (result.transaction as Hex) : undefined,
      reason: result.success ? undefined : result.errorMessage ?? result.errorReason,
      errorReason,
      errorMessage: result.success ? undefined : result.errorMessage,
      pending: errorReason === 'settlement_pending',
      network: result.network,
      payer: result.payer,
      amount: result.amount,
    };
  }

  /**
   * The facilitator signer bound to a network (registry key or CAIP-2), or
   * undefined when the network is unknown. With an injected signer every
   * network is served by it; otherwise the signer is composed from that
   * chain's read client and env-built wallet.
   */
  facilitatorSignerFor(network: string): X402FacilitatorSigner | undefined {
    let chain: ChainConfig;
    try {
      chain = getChain(network);
    } catch {
      return undefined;
    }
    if (this.signerInjected) return this.facilitatorSigner;
    return this.signerFromClients(this.readClientFor(chain), this.walletFor(chain));
  }

  /**
   * Registry keys of the chains this adapter can broadcast settlements on.
   * With an injected signer (tests) every advertised chain qualifies;
   * otherwise a chain qualifies only when a facilitator wallet exists for it.
   */
  settleableNetworks(): string[] {
    const keys = new Set<string>([this.chain.key, ...this.acceptedOptions.map((o) => o.chain)]);
    return [...keys].filter((key) => {
      try {
        return this.canSettleOn(key);
      } catch {
        return false;
      }
    });
  }

  private settlementToken() {
    const token = this.chain.tokens[this.settlementSymbol];
    if (!token) {
      throw new Error(
        `x402 V2 requires ${this.settlementSymbol} on ${this.chain.key}; configured tokens: ${Object.keys(this.chain.tokens).join(', ')}`
      );
    }
    return token;
  }

  /**
   * EIP-712 domain of the settlement token, read from the contract.
   *
   * The SDK signs and verifies with `{name, version}` supplied in the
   * requirements, so these must be the token's real values: a mismatch makes
   * every honest signature fail recovery.
   */
  private async eip712Domain(
    tokenAddress: Address,
    chain: ChainConfig = this.chain
  ): Promise<{ name: string; version: string }> {
    const cacheKey = `${chain.chainId}:${tokenAddress.toLowerCase()}`;
    const cached = this.domainCache.get(cacheKey);
    if (cached) return cached;

    const client = this.readClientFor(chain);
    const read = async (functionName: 'name' | 'version') => {
      try {
        return await client.readContract({
          address: tokenAddress,
          abi: ERC20_EIP712_METADATA_ABI,
          functionName,
        } as never);
      } catch {
        return undefined;
      }
    };

    const [name, version] = await Promise.all([read('name'), read('version')]);
    const domain = {
      name: typeof name === 'string' && name ? name : FALLBACK_EIP712_DOMAIN.name,
      version: typeof version === 'string' && version ? version : FALLBACK_EIP712_DOMAIN.version,
    };
    this.domainCache.set(cacheKey, domain);
    return domain;
  }

  /** A read client for a chain we advertise but do not necessarily settle on. */
  private readClientFor(chain: ChainConfig): PublicClient {
    if (chain.chainId === this.chain.chainId) return this.readClient;
    const injected = this.injectedClients[chain.key];
    if (injected) return injected;
    let client = this.acceptClients.get(chain.key);
    if (!client) {
      client = createPublicClient({
        chain: toViemChain(chain),
        transport: http(resolveRpcUrl(chain)),
      });
      this.acceptClients.set(chain.key, client);
    }
    return client;
  }

  /**
   * Requirements on one advertised chain. The challenge amount is in 6-decimal
   * units on both settlement tokens, so it carries across unchanged.
   */
  private async requirementsOnChain(
    challenge: X402Challenge,
    chain: ChainConfig,
    tokenSymbol: string
  ): Promise<PaymentRequirements> {
    const token = getSettlementToken(chain, tokenSymbol);
    const domain = await this.eip712Domain(token.address, chain);
    return this.serverScheme.enhancePaymentRequirements(
      {
        scheme: 'exact',
        network: chain.caip2 as Network,
        asset: token.address,
        amount: String(challenge.amountMicro),
        payTo: challenge.payeeAddress,
        maxTimeoutSeconds: this.maxTimeoutSeconds,
        extra: { name: domain.name, version: domain.version },
      },
      {
        x402Version: X402_V2_VERSION,
        scheme: 'exact',
        network: chain.caip2 as Network,
        extra: {},
      },
      []
    );
  }

  /** Compose the SDK signer shape from viem clients (defaults: this adapter's own chain). */
  private signerFromClients(
    read: PublicClient = this.readClient,
    write: WalletClient | undefined = this.walletClient
  ): X402FacilitatorSigner {
    const addresses = write?.account ? [write.account.address] : [];
    const requireWrite = () => {
      if (!write) throw new Error('No facilitator wallet configured');
      return write;
    };
    return {
      getAddresses: () => addresses,
      readContract: (args) => read.readContract(args as never),
      verifyTypedData: (args) => read.verifyTypedData(args as never),
      getCode: (args) => read.getCode({ address: args.address }),
      writeContract: (args) => requireWrite().writeContract(args as never),
      sendTransaction: (args) => requireWrite().sendTransaction(args as never),
      waitForTransactionReceipt: (args) =>
        read.waitForTransactionReceipt({ hash: args.hash }) as Promise<{
          status: string;
          logs?: readonly unknown[];
        }>,
    };
  }
}

/**
 * Build the facilitator wallet from `X402_FACILITATOR_PRIVATE_KEY`.
 *
 * Without it the treasury can verify a V2 authorization but cannot sponsor gas,
 * so settlement is refused instead of credited against nothing.
 */
function facilitatorWalletFromEnv(chain: ChainConfig): WalletClient | undefined {
  const privateKey = process.env.X402_FACILITATOR_PRIVATE_KEY;
  if (!privateKey) return undefined;
  const account = privateKeyToAccount(privateKey as Hex);
  // Base Builder Codes: when BASE_BUILDER_CODE is set, viem appends the
  // ERC-8021 suffix to every transaction this facilitator sends on Base, so
  // settlements are attributable for grant eligibility/analytics. Unset on
  // other chains and when the env var is absent (no-op, never a guess).
  const dataSuffix = dataSuffixForChain(chain.key);
  return createWalletClient({
    account,
    chain: toViemChain(chain),
    transport: http(resolveRpcUrl(chain)),
    ...(dataSuffix ? { dataSuffix } : {}),
  });
}

const defaultChain = getChain(process.env.X402_NETWORK ?? DEFAULT_CHAIN_KEY);

/** Default adapter for the treasury's configured settlement chain. */
export const x402V2 = new X402V2Adapter({
  chain: defaultChain.key,
  walletClient: facilitatorWalletFromEnv(defaultChain),
});
