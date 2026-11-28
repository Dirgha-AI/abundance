import { concatHex, type Hex, type TypedDataDefinition } from 'viem';
import { Turnkey as TurnkeyServerSDK } from '@turnkey/sdk-server';
import type { SpendLimits, WalletSigner } from './agent-wallet.js';

/**
 * A5.1 — Turnkey as the agent signer.
 *
 * The wallet's policy layer (`AgentWallet`) already refuses an over-cap payment,
 * but it runs in the caller's process. This signer re-checks the same rules from
 * the typed data it is about to sign, so a compromised caller that reaches the
 * signer directly still cannot spend outside the session policy: chain, payee
 * allowlist and per-payment cap are enforced here, next to the key, which is how
 * the card asks for them to be enforced.
 *
 * The signing call itself goes to Turnkey: the private key never exists in this
 * process. `TurnkeySignerClient` is the slice of `@turnkey/sdk-server` used, so a
 * test can inject a stub and assert the exact request without a test organisation.
 */

export interface TurnkeySignTypedDataParams {
  organizationId: string;
  signWith: string;
  typedData: {
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    domain: Record<string, unknown>;
    message: Record<string, unknown>;
  };
}

export interface TurnkeySignTypedDataResult {
  r: string;
  s: string;
  v: string;
  activity?: { id: string; status: string };
}

/** The slice of the Turnkey client this signer needs. */
export interface TurnkeySignerClient {
  signTypedData(params: TurnkeySignTypedDataParams): Promise<TurnkeySignTypedDataResult>;
}

export interface TurnkeySignerOptions {
  /** Turnkey organisation that holds the key. */
  organizationId: string;
  /** Turnkey private key id (or the wallet account) that signs. */
  signWith: string;
  /** The address `signWith` resolves to; the wallet's payer must be this address. */
  address: Hex;
  /** Session limits enforced by the signer itself. */
  limits: Pick<SpendLimits, 'chainId' | 'maxPerPaymentMicro' | 'allowlistedPayees'>;
  /** Turnkey API credentials, or an injected client (tests). */
  client?: TurnkeySignerClient;
  apiPublicKey?: string;
  apiPrivateKey?: string;
  baseUrl?: string;
}

export class TurnkeyPolicyError extends Error {
  constructor(readonly code: 'CHAIN_MISMATCH' | 'PAYEE_NOT_ALLOWLISTED' | 'EXCEEDS_PER_PAYMENT_LIMIT' | 'NOT_A_PAYMENT', message: string) {
    super(message);
    this.name = 'TurnkeyPolicyError';
  }
}

export class TurnkeySigner implements WalletSigner {
  readonly address: Hex;
  private readonly organizationId: string;
  private readonly signWith: string;
  private readonly limits: TurnkeySignerOptions['limits'];
  private readonly client: TurnkeySignerClient;

  constructor(options: TurnkeySignerOptions) {
    if (!options.organizationId || !options.signWith) {
      throw new Error('TurnkeySigner requires an organizationId and a signWith key id');
    }
    this.address = options.address;
    this.organizationId = options.organizationId;
    this.signWith = options.signWith;
    this.limits = options.limits;
    this.client = options.client ?? createTurnkeyClient(options);
  }

  /**
   * Refuse anything that is not a Payment inside the session policy, then sign.
   * An unknown message shape is refused rather than signed: the signer must not
   * be a general-purpose key oracle.
   */
  private enforce(typedData: TypedDataDefinition): void {
    if (typedData.primaryType !== 'Payment') {
      throw new TurnkeyPolicyError('NOT_A_PAYMENT', `Refusing to sign ${typedData.primaryType}`);
    }
    const domainChainId = Number((typedData.domain as { chainId?: unknown }).chainId);
    if (domainChainId !== this.limits.chainId) {
      throw new TurnkeyPolicyError(
        'CHAIN_MISMATCH',
        `Typed data is for chain ${domainChainId}, session is limited to ${this.limits.chainId}`
      );
    }
    const message = typedData.message as { payee?: string; amountMicro?: bigint };
    const amount = message.amountMicro;
    if (typeof amount !== 'bigint') {
      throw new TurnkeyPolicyError('NOT_A_PAYMENT', 'Payment amountMicro must be a bigint');
    }
    if (amount > this.limits.maxPerPaymentMicro) {
      throw new TurnkeyPolicyError(
        'EXCEEDS_PER_PAYMENT_LIMIT',
        `Payment of ${amount} exceeds the signer's per-payment limit of ${this.limits.maxPerPaymentMicro}`
      );
    }
    const payee = (message.payee ?? '').toLowerCase();
    const allowed = this.limits.allowlistedPayees.map((p) => p.toLowerCase());
    if (allowed.length > 0 && !allowed.includes(payee)) {
      throw new TurnkeyPolicyError('PAYEE_NOT_ALLOWLISTED', `Payee ${message.payee} is not allowlisted`);
    }
  }

  async signTypedData(typedData: TypedDataDefinition): Promise<Hex> {
    this.enforce(typedData);
    const result = await this.client.signTypedData({
      organizationId: this.organizationId,
      signWith: this.signWith,
      typedData: {
        types: typedData.types as unknown as TurnkeySignTypedDataParams['typedData']['types'],
        primaryType: typedData.primaryType as string,
        domain: typedData.domain as Record<string, unknown>,
        message: typedData.message as Record<string, unknown>,
      },
    });
    return concatHex([result.r as Hex, result.s as Hex, `0x${Number(result.v).toString(16).padStart(2, '0')}`]);
  }
}

function createTurnkeyClient(options: TurnkeySignerOptions): TurnkeySignerClient {
  const apiPublicKey = options.apiPublicKey ?? process.env.TURNKEY_API_PUBLIC_KEY;
  const apiPrivateKey = options.apiPrivateKey ?? process.env.TURNKEY_API_PRIVATE_KEY;
  if (!apiPublicKey || !apiPrivateKey) {
    throw new Error(
      'TurnkeySigner needs TURNKEY_API_PUBLIC_KEY and TURNKEY_API_PRIVATE_KEY (plus TURNKEY_ORGANIZATION_ID and TURNKEY_SIGN_WITH), or an injected client'
    );
  }
  const sdk = new TurnkeyServerSDK({
    apiBaseUrl: options.baseUrl ?? process.env.TURNKEY_BASE_URL ?? 'https://api.turnkey.com',
    apiPublicKey,
    apiPrivateKey,
    defaultOrganizationId: options.organizationId,
  });
  const client = sdk.apiClient();
  return {
    signTypedData: (params) => client.signTypedData(params) as Promise<TurnkeySignTypedDataResult>,
  };
}

/**
 * Build a signer from the daemon's environment. The error names every variable
 * that is missing, so an operator sees exactly which Turnkey material to supply.
 */
export function turnkeySignerFromEnv(limits: TurnkeySignerOptions['limits']): TurnkeySigner {
  const required = {
    TURNKEY_ORGANIZATION_ID: process.env.TURNKEY_ORGANIZATION_ID,
    TURNKEY_API_PUBLIC_KEY: process.env.TURNKEY_API_PUBLIC_KEY,
    TURNKEY_API_PRIVATE_KEY: process.env.TURNKEY_API_PRIVATE_KEY,
    TURNKEY_SIGN_WITH: process.env.TURNKEY_SIGN_WITH,
    TURNKEY_WALLET_ADDRESS: process.env.TURNKEY_WALLET_ADDRESS,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(`Turnkey signer not configured; missing ${missing.join(', ')}`);
  }
  return new TurnkeySigner({
    organizationId: required.TURNKEY_ORGANIZATION_ID!,
    signWith: required.TURNKEY_SIGN_WITH!,
    address: required.TURNKEY_WALLET_ADDRESS! as Hex,
    limits,
  });
}
