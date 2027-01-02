import {
  keccak256,
  toHex,
  verifyTypedData,
  type Hex,
  type PrivateKeyAccount,
  type TypedDataDefinition,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * Agent wallet core.
 *
 * The boundary between an agent that proposes a payment and the rails that settle
 * it. Three rules shape this module:
 *
 *   1. Spend limits are enforced *here*, in the process that holds the key, so a
 *      compromised agent cannot exceed them by lying to the server. The server
 *      re-checks the same limits — defence in depth, not trust.
 *   2. Every authorization is EIP-712 typed data bound to a chain id, a nonce and
 *      a deadline, so it cannot be replayed on another chain, twice, or later.
 *   3. The signer is an interface, not a key. An Android app backs it with the
 *      hardware Keystore, a CLI backs it with an encrypted file, a server backs it
 *      with a hot key; the policy code above it never changes.
 */

/** A signer the wallet can use. Backed by a Keystore, a KMS, or a private key. */
export interface WalletSigner {
  readonly address: Hex;
  signTypedData(typedData: TypedDataDefinition): Promise<Hex>;
}

/** Limits a session key operates under. Drawn from the entity policy, not chosen by the agent. */
export interface SpendLimits {
  chainId: number;
  token: Hex;
  maxPerPaymentMicro: bigint;
  dailyLimitMicro: bigint;
  allowlistedPayees: Hex[];
  /** Unix seconds after which the key is dead. */
  expiresAt: number;
}

export interface PaymentRequest {
  payee: Hex;
  amountMicro: bigint;
  /** Human-readable reason, hashed into the authorization. */
  purpose: string;
}

export interface PaymentAuthorizationMessage {
  payer: Hex;
  payee: Hex;
  token: Hex;
  amountMicro: bigint;
  chainId: number;
  nonce: bigint;
  deadline: number;
  purposeHash: Hex;
}

export interface PaymentAuthorization {
  message: PaymentAuthorizationMessage;
  signature: Hex;
}

export type WalletPolicyErrorCode =
  | 'PAYEE_NOT_ALLOWLISTED'
  | 'EXCEEDS_PER_PAYMENT_LIMIT'
  | 'EXCEEDS_DAILY_LIMIT'
  | 'SESSION_EXPIRED'
  | 'CHAIN_MISMATCH'
  | 'INVALID_AMOUNT'
  | 'INVALID_ADDRESS';

export class WalletPolicyError extends Error {
  constructor(readonly code: WalletPolicyErrorCode, message: string) {
    super(message);
    this.name = 'WalletPolicyError';
  }
}

export const PAYMENT_TYPES = {
  Payment: [
    { name: 'payer', type: 'address' },
    { name: 'payee', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'amountMicro', type: 'uint256' },
    { name: 'chainId', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint64' },
    { name: 'purposeHash', type: 'bytes32' },
  ],
} as const;

export function paymentDomain(chainId: number) {
  return { name: 'AbundanceAgentWallet', version: '1', chainId } as const;
}

/** Hash a purpose string so the signer and the verifier agree on one encoding. */
export function hashPurpose(purpose: string): Hex {
  return keccak256(toHex(new TextEncoder().encode(purpose)));
}

export interface AgentWalletOptions {
  signer: WalletSigner;
  limits: SpendLimits;
  /** Authorization lifetime in seconds, clamped by the session expiry. */
  authorizationTtlSeconds?: number;
  /** Clock override for tests. */
  now?: () => number;
}

/**
 * A wallet that can only do what its session key was scoped to do.
 *
 * Usage:
 *   const wallet = new AgentWallet({ signer, limits });
 *   const auth = await wallet.authorize({ payee, amountMicro: 5_000_000n, purpose: 'gpu rental' });
 *   // hand `auth` to Abundance, which re-verifies it before settling
 */
export class AgentWallet {
  private readonly signer: WalletSigner;
  private readonly limits: SpendLimits;
  private readonly ttlSeconds: number;
  private readonly now: () => number;
  private nonce = 0n;
  private spentTodayMicro = 0n;
  private dayStamp: number;

  constructor(options: AgentWalletOptions) {
    this.signer = options.signer;
    this.limits = options.limits;
    this.ttlSeconds = options.authorizationTtlSeconds ?? 300;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.dayStamp = Math.floor(this.now() / 86_400);
  }

  get address(): Hex {
    return this.signer.address;
  }

  /** Total spent in the current UTC day, as tracked by this wallet. */
  get spentToday(): bigint {
    this.rollDay();
    return this.spentTodayMicro;
  }

  private rollDay(): void {
    const today = Math.floor(this.now() / 86_400);
    if (today !== this.dayStamp) {
      this.dayStamp = today;
      this.spentTodayMicro = 0n;
    }
  }

  private check(request: PaymentRequest): void {
    if (!/^0x[0-9a-fA-F]{40}$/.test(request.payee)) {
      throw new WalletPolicyError('INVALID_ADDRESS', `Not an address: ${request.payee}`);
    }
    if (request.amountMicro <= 0n) {
      throw new WalletPolicyError('INVALID_AMOUNT', 'Payment amount must be positive');
    }
    if (this.now() >= this.limits.expiresAt) {
      throw new WalletPolicyError('SESSION_EXPIRED', 'Session key has expired');
    }
    if (request.amountMicro > this.limits.maxPerPaymentMicro) {
      throw new WalletPolicyError(
        'EXCEEDS_PER_PAYMENT_LIMIT',
        `Payment of ${request.amountMicro} exceeds the per-payment limit of ${this.limits.maxPerPaymentMicro}`
      );
    }
    this.rollDay();
    if (this.spentTodayMicro + request.amountMicro > this.limits.dailyLimitMicro) {
      throw new WalletPolicyError(
        'EXCEEDS_DAILY_LIMIT',
        `Payment of ${request.amountMicro} would exceed the daily limit of ${this.limits.dailyLimitMicro} (spent ${this.spentTodayMicro})`
      );
    }
    const allowed = this.limits.allowlistedPayees.map((p) => p.toLowerCase());
    if (allowed.length > 0 && !allowed.includes(request.payee.toLowerCase())) {
      throw new WalletPolicyError(
        'PAYEE_NOT_ALLOWLISTED',
        `Payee ${request.payee} is not allowlisted`
      );
    }
  }

  /**
   * Authorize one payment within the session policy.
   *
   * Throws {@link WalletPolicyError} rather than returning a refusal: a caller that
   * forgets to inspect a result cannot accidentally spend.
   */
  /**
   * Concurrency invariant: reserve the daily budget synchronously before
   * yielding to the async signer so concurrent authorize() calls cannot
   * observe a stale spentTodayMicro and mint authorizations past dailyLimitMicro.
   * If signing throws, release the reservation only if the same UTC day bucket
   * is still active so failed signs neither leak budget nor corrupt a rolled day.
   */
  async authorize(request: PaymentRequest): Promise<PaymentAuthorization> {
    this.check(request);

    const authDay = this.dayStamp;
    this.spentTodayMicro += request.amountMicro;

    const now = this.now();
    const message: PaymentAuthorizationMessage = {
      payer: this.signer.address,
      payee: request.payee,
      token: this.limits.token,
      amountMicro: request.amountMicro,
      chainId: this.limits.chainId,
      nonce: this.nonce++,
      deadline: Math.min(now + this.ttlSeconds, this.limits.expiresAt),
      purposeHash: hashPurpose(request.purpose),
    };

    // EIP-712 fields are typed explicitly: uint256 as bigint, uint64 as bigint.
    const typedMessage: Record<string, unknown> = {
      payer: message.payer,
      payee: message.payee,
      token: message.token,
      amountMicro: BigInt(message.amountMicro),
      chainId: BigInt(message.chainId),
      nonce: BigInt(message.nonce),
      deadline: BigInt(message.deadline),
      purposeHash: message.purposeHash,
    };

    try {
      const signature = await this.signer.signTypedData({
        domain: paymentDomain(this.limits.chainId),
        types: PAYMENT_TYPES,
        primaryType: 'Payment',
        message: typedMessage,
      });
      return { message, signature };
    } catch (err) {
      this.rollDay();
      if (this.dayStamp === authDay) {
        this.spentTodayMicro =
          this.spentTodayMicro >= request.amountMicro
            ? this.spentTodayMicro - request.amountMicro
            : 0n;
      }
      throw err;
    }
  }
}

export interface VerifyAuthorizationResult {
  valid: boolean;
  payer?: Hex;
  reason?: string;
}

/**
 * Verify an authorization on the rails side.
 *
 * This is deliberately independent of {@link AgentWallet}: the server must be able
 * to check a signature produced by an app it did not run, on a key it does not hold.
 */
export async function verifyPaymentAuthorization(
  authorization: PaymentAuthorization,
  expected: {
    chainId: number;
    token: Hex;
    now?: number;
    /** Optional stricter caps than the wallet claims, from the entity policy. */
    maxPerPaymentMicro?: bigint;
  }
): Promise<VerifyAuthorizationResult> {
  const { message, signature } = authorization;
  const now = expected.now ?? Math.floor(Date.now() / 1000);

  if (message.chainId !== expected.chainId) {
    return { valid: false, reason: `Authorization is for chain ${message.chainId}, not ${expected.chainId}` };
  }
  if (message.token.toLowerCase() !== expected.token.toLowerCase()) {
    return { valid: false, reason: `Authorization is for token ${message.token}, not ${expected.token}` };
  }
  if (BigInt(message.deadline) < BigInt(now)) {
    return { valid: false, reason: 'Authorization has expired' };
  }
  if (BigInt(message.amountMicro) <= 0n) {
    return { valid: false, reason: 'Authorization amount must be positive' };
  }
  if (expected.maxPerPaymentMicro !== undefined && BigInt(message.amountMicro) > expected.maxPerPaymentMicro) {
    return { valid: false, reason: `Authorization exceeds the policy cap of ${expected.maxPerPaymentMicro}` };
  }

  try {
    const valid = await verifyTypedData({
      address: message.payer,
      domain: paymentDomain(message.chainId),
      types: PAYMENT_TYPES,
      primaryType: 'Payment',
      message: {
        payer: message.payer,
        payee: message.payee,
        token: message.token,
        amountMicro: BigInt(message.amountMicro),
        chainId: BigInt(message.chainId),
        nonce: BigInt(message.nonce),
        deadline: BigInt(message.deadline),
        purposeHash: message.purposeHash,
      },
      signature,
    });
    return valid
      ? { valid: true, payer: message.payer }
      : { valid: false, reason: 'Signature does not match the payer' };
  } catch (err) {
    return { valid: false, reason: `Signature verification failed: ${(err as Error).message}` };
  }
}

/** Node/CLI signer. Android and server deployments provide their own implementation. */
export function privateKeySigner(privateKey: Hex): WalletSigner {
  const account: PrivateKeyAccount = privateKeyToAccount(privateKey);
  return {
    address: account.address,
    signTypedData: (typedData) => account.signTypedData(typedData as never),
  };
}
