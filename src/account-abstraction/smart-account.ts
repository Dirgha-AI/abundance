/**
 * ERC-4337 Smart Account client wrapper for Abundance Protocol 2.0.
 *
 * Wraps a real bundler JSON-RPC seam to provide:
 *   - UserOperation gas estimation (`eth_estimateUserOperationGas`)
 *   - Optional paymaster sponsorship (`pm_sponsorUserOperation`, Pimlico)
 *   - UserOperation submission (`eth_sendUserOperation`, EntryPoint v0.7)
 *   - Session-key validation and atomic daily-cap reservation before sending
 *
 * Fail-closed contract (this replaces the previous simulated-success path,
 * which fabricated a random hash and booked spends that never happened):
 *   - No `bundlerUrl` configured          -> BUNDLER_UNCONFIGURED, no RPC call
 *   - No UserOperation signer configured  -> SIGNER_UNCONFIGURED, no RPC call
 *   - No nonce source available           -> NONCE_UNAVAILABLE
 *   - Nonce already submitted by this client -> REPLAYED_NONCE
 *   - Bundler RPC error / malformed reply -> BUNDLER_RPC_ERROR
 *   - Session key dead or over cap        -> the store's typed code
 *
 * The public `sendUserOperation` validates the session key (existence,
 * revocation, expiry, per-tx and daily caps, approved target) BEFORE any
 * RPC — including the nonce read. The nonce is then reserved
 * synchronously (check-and-add with no intervening await) before the
 * estimate/sponsor/sign/send RPCs, so two concurrent sends carrying the
 * same nonce cannot both proceed. A failed submission releases the
 * reservation so a legitimate retry is possible; a successful one keeps
 * it forever.
 *
 * A `success: true` result is returned only with the userOpHash the bundler
 * actually returned from `eth_sendUserOperation`. Submission is not
 * inclusion: there is deliberately no fabricated `receipt`.
 */

import {
  createPublicClient,
  http,
  isAddress,
  toHex,
  type Chain,
  type Hex,
  type PublicClient,
} from 'viem';
import { AEVUM_NETWORK } from '../bank/types.js';
import {
  AccountAbstractionError,
  type AccountAbstractionErrorCode,
  type SessionKeyValidationResult,
} from './types.js';
import type { SessionKeyStore } from './session-key-store.js';

/** Canonical EntryPoint v0.7 (the version Pimlico and peers serve by default). */
export const ENTRYPOINT_V07_ADDRESS =
  '0x0000000071727De22E5E9d8BAf0edAceF7a04F95' as `0x${string}`;

const ENTRY_POINT_GET_NONCE_ABI = [
  {
    type: 'function',
    name: 'getNonce',
    stateMutability: 'view',
    inputs: [
      { name: 'sender', type: 'address' },
      { name: 'key', type: 'uint192' },
    ],
    outputs: [{ name: 'nonce', type: 'uint256' }],
  },
] as const;

const HEX_RE = /^0x[0-9a-fA-F]*$/;
const HEX64_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Configuration for a smart account.
 */
export interface SmartAccountConfig {
  /** Smart account address (already deployed) */
  accountAddress: `0x${string}`;
  /** Session signer address (off-chain key held by robot) */
  sessionSigner: `0x${string}`;
  /** EntryPoint contract address (defaults to canonical v0.7) */
  entryPointAddress?: `0x${string}`;
  /** Paymaster address for gas sponsorship (optional) */
  paymasterAddress?: `0x${string}`;
  /** RPC URL for QDay Aevum (chain reads: EntryPoint nonce, etc.) */
  rpcUrl?: string;
  /**
   * ERC-4337 bundler JSON-RPC endpoint (e.g. Pimlico). Required to submit:
   * without it every send fails closed with BUNDLER_UNCONFIGURED.
   */
  bundlerUrl?: string;
  /** EntryPoint the bundler is asked to submit through (default: v0.7). */
  bundlerEntryPointAddress?: `0x${string}`;
  /**
   * Signs a fully-populated unsigned UserOperation. Required to submit:
   * without it every send fails closed with SIGNER_UNCONFIGURED rather
   * than sending an unsigned (or fake-signed) operation.
   */
  signUserOperation?: (userOp: UnsignedUserOperation) => Promise<Hex>;
  /**
   * Nonce source override. Defaults to EntryPoint `getNonce(sender, 0)`
   * read over `rpcUrl`; failure to read it fails closed NONCE_UNAVAILABLE.
   */
  getNonce?: (sender: `0x${string}`, entryPoint: `0x${string}`) => Promise<bigint>;
  /** Fee ceilings used when neither estimate nor sponsorship returns fees. */
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /** Injectable transport for the bundler RPC (tests supply an offline mock). */
  fetchFn?: BundlerFetch;
  /** Bundler RPC timeout in milliseconds (default 10s). */
  bundlerTimeoutMs?: number;
  /**
   * Session-key store to validate/reserve against. Defaults to the module
   * singleton; production wiring should inject the engine's store instance
   * (the one session keys are actually issued into).
   */
  sessionKeyStore?: SessionKeyStore;
}

/**
 * Result of a UserOperation execution. `success: true` means the bundler
 * accepted the operation and returned its userOpHash in `hash` — nothing
 * more is claimed (no receipt is fabricated).
 */
export interface UserOperationResult {
  hash: `0x${string}`;
  sender: `0x${string}`;
  nonce: bigint;
  success: boolean;
  error?: string;
  /** Machine-readable refusal code when `success` is false. */
  code?: AccountAbstractionErrorCode;
}

/** A UserOperation as sent on the wire (EntryPoint v0.7, hex quantities). */
export interface SignedUserOperation {
  sender: `0x${string}`;
  nonce: `0x${string}`;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  callGasLimit: `0x${string}`;
  verificationGasLimit: `0x${string}`;
  preVerificationGas: `0x${string}`;
  maxFeePerGas: `0x${string}`;
  maxPriorityFeePerGas: `0x${string}`;
  paymasterAndData: `0x${string}`;
  signature: `0x${string}`;
}

export type UnsignedUserOperation = Omit<SignedUserOperation, 'signature'> & {
  signature: '0x';
};

/** Partial UserOperation used for estimation/sponsorship requests. */
export interface UserOperationDraft {
  sender: `0x${string}`;
  nonce: bigint;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  callGasLimit?: bigint;
  verificationGasLimit?: bigint;
  preVerificationGas?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  paymasterAndData?: `0x${string}`;
}

/** Convert a draft to the v0.7 wire shape; unset quantities are `0x0`. */
export function toWireUserOperation(draft: UserOperationDraft): SignedUserOperation {
  return {
    sender: draft.sender,
    nonce: toHex(draft.nonce),
    initCode: draft.initCode,
    callData: draft.callData,
    callGasLimit: toHex(draft.callGasLimit ?? 0n),
    verificationGasLimit: toHex(draft.verificationGasLimit ?? 0n),
    preVerificationGas: toHex(draft.preVerificationGas ?? 0n),
    maxFeePerGas: toHex(draft.maxFeePerGas ?? 0n),
    maxPriorityFeePerGas: toHex(draft.maxPriorityFeePerGas ?? 0n),
    paymasterAndData: draft.paymasterAndData ?? '0x',
    signature: '0x',
  };
}

/** Injectable `fetch` seam for the bundler RPC client. */
export type BundlerFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface BundlerRpcClientOptions {
  bundlerUrl?: string;
  fetchFn?: BundlerFetch;
  timeoutMs?: number;
}

/**
 * Minimal JSON-RPC client for an ERC-4337 bundler (Pimlico-compatible).
 * Every failure — unconfigured, unreachable, HTTP error, RPC error object,
 * malformed body — throws `AccountAbstractionError`; nothing is invented.
 */
export class BundlerRpcClient {
  private readonly bundlerUrl?: string;
  private readonly fetchFn: BundlerFetch;
  private readonly timeoutMs: number;
  private nextId = 1;

  constructor(options: BundlerRpcClientOptions) {
    this.bundlerUrl = options.bundlerUrl;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn =
      options.fetchFn ??
      (async (url, init) =>
        fetch(url, {
          method: init.method,
          headers: init.headers,
          body: init.body,
          signal: init.signal,
        }));
  }

  async request<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.bundlerUrl) {
      throw new AccountAbstractionError(
        'BUNDLER_UNCONFIGURED',
        `No bundler URL configured; refusing to submit via ${method}`
      );
    }
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(this.bundlerUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AccountAbstractionError(
          'BUNDLER_RPC_ERROR',
          `Bundler returned HTTP ${response.status} for ${method}`
        );
      }
      const body: unknown = await response.json().catch((err: unknown) => {
        throw new AccountAbstractionError(
          'BUNDLER_RPC_ERROR',
          `Bundler returned non-JSON body for ${method}`,
          err
        );
      });
      if (!body || typeof body !== 'object') {
        throw new AccountAbstractionError(
          'BUNDLER_RPC_ERROR',
          `Bundler returned a malformed JSON-RPC body for ${method}`
        );
      }
      const rpcError = (body as { error?: { code?: unknown; message?: unknown } }).error;
      if (rpcError) {
        throw new AccountAbstractionError(
          'BUNDLER_RPC_ERROR',
          `Bundler RPC error for ${method}: ${String(rpcError.message ?? 'unknown error')} (code ${String(rpcError.code ?? 'n/a')})`
        );
      }
      if (!('result' in body)) {
        throw new AccountAbstractionError(
          'BUNDLER_RPC_ERROR',
          `Bundler response for ${method} has no result`
        );
      }
      return (body as { result: T }).result;
    } catch (err) {
      if (err instanceof AccountAbstractionError) throw err;
      throw new AccountAbstractionError(
        'BUNDLER_RPC_ERROR',
        `Bundler RPC call ${method} failed`,
        err
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseHexBigInt(value: unknown, field: string): bigint | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) {
    return BigInt(value);
  }
  throw new AccountAbstractionError(
    'BUNDLER_RPC_ERROR',
    `Bundler returned a malformed ${field}: ${String(value)}`
  );
}

function isEvenHex(value: string): boolean {
  return HEX_RE.test(value) && (value.length - 2) % 2 === 0;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): AccountAbstractionErrorCode | undefined {
  return err instanceof AccountAbstractionError ? err.code : undefined;
}

/**
 * SmartAccountClient wraps a real ERC-4337 bundler seam with session-key
 * enforcement and optional paymaster sponsorship.
 */
export class SmartAccountClient {
  private readonly config: SmartAccountConfig;
  private readonly publicClient: PublicClient;
  private readonly chain: Chain;
  private readonly bundlerRpc: BundlerRpcClient;
  /** Nonces this client has successfully submitted; resubmission is refused. */
  private readonly submittedNonces = new Set<string>();

  constructor(config: SmartAccountConfig) {
    this.config = config;
    this.chain = AEVUM_NETWORK as unknown as Chain;
    this.publicClient = createPublicClient({
      chain: this.chain,
      transport: http(config.rpcUrl || AEVUM_NETWORK.rpcUrl),
    });
    this.bundlerRpc = new BundlerRpcClient({
      bundlerUrl: config.bundlerUrl,
      fetchFn: config.fetchFn,
      timeoutMs: config.bundlerTimeoutMs,
    });
  }

  /** Get the public client for reading chain state. */
  getPublicClient(): PublicClient {
    return this.publicClient;
  }

  /** Get the smart account address. */
  getAccountAddress(): `0x${string}` {
    return this.config.accountAddress;
  }

  /** Get the session signer address. */
  getSessionSigner(): `0x${string}` {
    return this.config.sessionSigner;
  }

  /** The EntryPoint the bundler is asked to submit through (v0.7 default). */
  getEntryPointAddress(): `0x${string}` {
    return (
      this.config.bundlerEntryPointAddress ??
      this.config.entryPointAddress ??
      ENTRYPOINT_V07_ADDRESS
    );
  }

  private async resolveSessionKeyStore(): Promise<SessionKeyStore> {
    if (this.config.sessionKeyStore) return this.config.sessionKeyStore;
    const { sessionKeyStore } = await import('./session-key-store.js');
    return sessionKeyStore;
  }

  /**
   * Validate an operation against session key policy before execution.
   */
  async validateSessionKey(
    targetContract: `0x${string}`,
    amountMicro: number,
    entityId: string
  ): Promise<SessionKeyValidationResult> {
    const store = await this.resolveSessionKeyStore();
    return store.validateSessionKey(
      this.config.sessionSigner,
      targetContract,
      amountMicro,
      entityId
    );
  }

  private async resolveNonce(
    sender: `0x${string}`,
    entryPoint: `0x${string}`
  ): Promise<bigint> {
    if (this.config.getNonce) {
      let nonce: bigint;
      try {
        nonce = await this.config.getNonce(sender, entryPoint);
      } catch (err) {
        throw new AccountAbstractionError(
          'NONCE_UNAVAILABLE',
          'Configured nonce provider failed',
          err
        );
      }
      if (typeof nonce !== 'bigint' || nonce < 0n) {
        throw new AccountAbstractionError(
          'NONCE_UNAVAILABLE',
          `Nonce provider returned an invalid nonce: ${String(nonce)}`
        );
      }
      return nonce;
    }
    if (!isAddress(entryPoint)) {
      throw new AccountAbstractionError(
        'INVALID_USER_OPERATION',
        `EntryPoint address is not a valid address: ${entryPoint}`
      );
    }
    try {
      return await this.publicClient.readContract({
        address: entryPoint,
        abi: ENTRY_POINT_GET_NONCE_ABI,
        functionName: 'getNonce',
        args: [sender, 0n],
      });
    } catch (err) {
      throw new AccountAbstractionError(
        'NONCE_UNAVAILABLE',
        `Could not read EntryPoint nonce for ${sender} (is rpcUrl configured?)`,
        err
      );
    }
  }

  /**
   * Synchronous configuration/shape gate shared by the public send path
   * and the internal submit path. Returns the native value to attach.
   * No RPC and no session-key work happens here.
   */
  private assertSubmittable(params: {
    target: `0x${string}`;
    data: `0x${string}`;
    value?: bigint;
    entityId: string;
  }): { value: bigint; signUserOperation: NonNullable<SmartAccountConfig['signUserOperation']> } {
    if (!this.config.bundlerUrl) {
      throw new AccountAbstractionError(
        'BUNDLER_UNCONFIGURED',
        'No bundler URL configured (set bundlerUrl, e.g. a Pimlico endpoint); refusing to simulate a UserOperation'
      );
    }
    if (!this.config.signUserOperation) {
      throw new AccountAbstractionError(
        'SIGNER_UNCONFIGURED',
        'No UserOperation signer configured (set signUserOperation); refusing to submit an unsigned operation'
      );
    }
    if (!isAddress(params.target)) {
      throw new AccountAbstractionError(
        'INVALID_USER_OPERATION',
        `target is not a valid address: ${params.target}`
      );
    }
    if (!isEvenHex(params.data)) {
      throw new AccountAbstractionError(
        'INVALID_USER_OPERATION',
        `call data is not even-length hex: ${params.data}`
      );
    }
    if (!params.entityId) {
      throw new AccountAbstractionError(
        'INVALID_USER_OPERATION',
        'entityId is required'
      );
    }
    const value = params.value ?? 0n;
    if (typeof value !== 'bigint' || value < 0n) {
      throw new AccountAbstractionError(
        'INVALID_USER_OPERATION',
        `value must be a non-negative bigint, got ${String(params.value)}`
      );
    }
    return { value, signUserOperation: this.config.signUserOperation };
  }

  /**
   * Send a UserOperation through the ERC-4337 bundler.
   *
   * Real flow, no simulation: validate the session key against policy
   * (existence, revocation, expiry, per-tx/daily caps, approved target)
   * BEFORE any RPC — including the nonce read — then estimate gas at the
   * bundler, optionally sponsor via the paymaster, sign the completed
   * operation with the configured session signer, submit with
   * `eth_sendUserOperation`, and return the bundler's own userOpHash.
   * Any missing configuration, policy refusal, or bundler refusal throws
   * a typed `AccountAbstractionError` — this method never returns a
   * fabricated success.
   *
   * The policy amount is the native `value` in micro-units (the same
   * 1:1 mapping `executeTusd8Transfer` uses); a zero-value operation
   * still requires a live key with the target approved, but spends no
   * cap. A positive value reserves the daily cap atomically via
   * `recordSpend` (cap-checked in the store) BEFORE any RPC, exactly
   * like `executeTusd8Transfer`: a failed submission releases the
   * reservation, a successful one keeps it booked. Without this the
   * daily-cap validation would be a snapshot that never moves and
   * sequential sends could each pass at the limit (red-team A1).
   */
  async sendUserOperation(params: {
    target: `0x${string}`;
    data: `0x${string}`;
    value?: bigint;
    entityId: string;
  }): Promise<UserOperationResult> {
    const { value } = this.assertSubmittable(params);

    const amountMicro =
      value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
    const store = await this.resolveSessionKeyStore();
    const validation = await store.validateSessionKey(
      this.config.sessionSigner,
      params.target,
      amountMicro,
      params.entityId
    );
    if (!validation.allowed) {
      throw new AccountAbstractionError(
        validation.code ?? 'SESSION_KEY_NOT_FOUND',
        validation.reason ??
          'Session key policy rejected this UserOperation; refusing to submit'
      );
    }

    // Reserve the daily cap before any RPC; release on submission
    // failure. Zero-value operations spend no cap and book nothing.
    if (amountMicro > 0) {
      const sessionKey = validation.sessionKey;
      if (!sessionKey) {
        throw new AccountAbstractionError(
          'SESSION_KEY_NOT_FOUND',
          'Session key validation allowed the operation but returned no key; refusing to submit unbooked spend'
        );
      }
      try {
        await store.recordSpend(sessionKey.id, amountMicro);
      } catch (err) {
        throw new AccountAbstractionError(
          errorCode(err) ?? 'CAP_EXCEEDED',
          `Daily-cap reservation failed for session key ${sessionKey.id}: ${errorMessage(err)}`
        );
      }
      try {
        return await this.submitUserOperation(params);
      } catch (err) {
        try {
          await store.releaseSpend(sessionKey.id, amountMicro);
        } catch (releaseErr) {
          throw new AccountAbstractionError(
            errorCode(err) ?? 'BUNDLER_RPC_ERROR',
            `${errorMessage(err)} (spend reservation release also failed: ${errorMessage(releaseErr)})`
          );
        }
        throw err;
      }
    }

    return this.submitUserOperation(params);
  }

  /**
   * Nonce reservation + bundler round-trip, with NO session-key work.
   * Callers must have validated (and, on the execute path, reserved
   * spend) before invoking: `sendUserOperation` validates policy, and
   * `executeTusd8Transfer` validates + records spend. Splitting this
   * out keeps the execute path from double-counting its own daily-cap
   * reservation in a second validation.
   *
   * The nonce is reserved synchronously right after it is read — check
   * and add with no intervening await — BEFORE the estimate/sponsor/
   * sign/send RPCs, so concurrent same-nonce sends cannot both proceed.
   * A failed submission releases the reservation (retry is legitimate);
   * a successful submission keeps it forever.
   */
  private async submitUserOperation(params: {
    target: `0x${string}`;
    data: `0x${string}`;
    value?: bigint;
    entityId: string;
  }): Promise<UserOperationResult> {
    const { signUserOperation } = this.assertSubmittable(params);

    const entryPoint = this.getEntryPointAddress();
    const sender = this.config.accountAddress;
    const nonce = await this.resolveNonce(sender, entryPoint);
    const nonceKey = `${sender.toLowerCase()}:${entryPoint.toLowerCase()}:${nonce.toString()}`;
    // Synchronous check-and-add: no await between has() and add(), so a
    // concurrent send with the same nonce either reserved first or sees
    // this reservation — never both proceed.
    if (this.submittedNonces.has(nonceKey)) {
      throw new AccountAbstractionError(
        'REPLAYED_NONCE',
        `Nonce ${nonce.toString()} for ${sender} was already submitted by this client; refusing to replay it`
      );
    }
    this.submittedNonces.add(nonceKey);

    try {
      const draft: UserOperationDraft = {
          sender,
          nonce,
          initCode: '0x',
          callData: params.data,
          paymasterAndData: '0x',
        };

        const estimate = await this.bundlerRpc.request<Record<string, unknown>>(
          'eth_estimateUserOperationGas',
          [toWireUserOperation(draft), entryPoint]
        );
        if (!estimate || typeof estimate !== 'object') {
          throw new AccountAbstractionError(
            'BUNDLER_RPC_ERROR',
            'eth_estimateUserOperationGas returned a malformed result'
          );
        }
        draft.callGasLimit = parseHexBigInt(estimate.callGasLimit, 'callGasLimit');
        draft.verificationGasLimit = parseHexBigInt(
          estimate.verificationGasLimit,
          'verificationGasLimit'
        );
        draft.preVerificationGas = parseHexBigInt(
          estimate.preVerificationGas,
          'preVerificationGas'
        );
        draft.maxFeePerGas = parseHexBigInt(estimate.maxFeePerGas, 'maxFeePerGas');
        draft.maxPriorityFeePerGas = parseHexBigInt(
          estimate.maxPriorityFeePerGas,
          'maxPriorityFeePerGas'
        );

        if (this.config.paymasterAddress) {
          const sponsored = await this.bundlerRpc.request<Record<string, unknown>>(
            'pm_sponsorUserOperation',
            [toWireUserOperation(draft), entryPoint]
          );
          const paymasterAndData = sponsored?.paymasterAndData;
          if (typeof paymasterAndData !== 'string' || !isEvenHex(paymasterAndData)) {
            throw new AccountAbstractionError(
              'BUNDLER_RPC_ERROR',
              'Paymaster is configured but pm_sponsorUserOperation returned no valid paymasterAndData; refusing to submit unsponsored'
            );
          }
          draft.paymasterAndData = paymasterAndData as `0x${string}`;
          draft.callGasLimit =
            parseHexBigInt(sponsored.callGasLimit, 'callGasLimit') ?? draft.callGasLimit;
          draft.verificationGasLimit =
            parseHexBigInt(sponsored.verificationGasLimit, 'verificationGasLimit') ??
            draft.verificationGasLimit;
          draft.preVerificationGas =
            parseHexBigInt(sponsored.preVerificationGas, 'preVerificationGas') ??
            draft.preVerificationGas;
          draft.maxFeePerGas =
            parseHexBigInt(sponsored.maxFeePerGas, 'maxFeePerGas') ?? draft.maxFeePerGas;
          draft.maxPriorityFeePerGas =
            parseHexBigInt(sponsored.maxPriorityFeePerGas, 'maxPriorityFeePerGas') ??
            draft.maxPriorityFeePerGas;
        }

        // Fees may come from estimate, sponsorship, or explicit config. Gas
        // limits must come from the bundler. Anything still missing is refused
        // rather than invented.
        draft.maxFeePerGas = draft.maxFeePerGas ?? this.config.maxFeePerGas;
        draft.maxPriorityFeePerGas =
          draft.maxPriorityFeePerGas ?? this.config.maxPriorityFeePerGas;
        const required: Array<[string, bigint | undefined]> = [
          ['callGasLimit', draft.callGasLimit],
          ['verificationGasLimit', draft.verificationGasLimit],
          ['preVerificationGas', draft.preVerificationGas],
          ['maxFeePerGas', draft.maxFeePerGas],
          ['maxPriorityFeePerGas', draft.maxPriorityFeePerGas],
        ];
        for (const [field, fieldValue] of required) {
          if (fieldValue === undefined) {
            throw new AccountAbstractionError(
              'BUNDLER_RPC_ERROR',
              `Bundler did not return ${field} and none is configured; refusing to invent gas/fee values`
            );
          }
        }

        const unsigned: UnsignedUserOperation = {
          ...toWireUserOperation(draft),
          signature: '0x',
        };
        let signature: Hex;
        try {
          signature = await signUserOperation(unsigned);
        } catch (err) {
          throw new AccountAbstractionError(
            'SIGNER_UNCONFIGURED',
            'Configured UserOperation signer failed',
            err
          );
        }
        if (typeof signature !== 'string' || !isEvenHex(signature) || signature.length <= 2) {
          throw new AccountAbstractionError(
            'INVALID_USER_OPERATION',
            'Signer returned a malformed (empty or non-hex) signature'
          );
        }
        const signed: SignedUserOperation = { ...unsigned, signature };

        const hash = await this.bundlerRpc.request<unknown>('eth_sendUserOperation', [
          signed,
          entryPoint,
        ]);
        if (typeof hash !== 'string' || !HEX64_RE.test(hash)) {
          throw new AccountAbstractionError(
            'BUNDLER_RPC_ERROR',
            `eth_sendUserOperation returned a malformed userOpHash: ${String(hash)}`
          );
        }

      return {
        hash: hash as `0x${string}`,
        sender,
        nonce,
        success: true,
      };
    } catch (err) {
      // The submission did not land: release the nonce reservation so a
      // legitimate retry with the same (still-current) nonce can proceed.
      // Concurrent duplicates were already refused while this attempt
      // was in flight, so releasing here cannot reopen the race.
      this.submittedNonces.delete(nonceKey);
      throw err;
    }
  }

  /**
   * Execute a tUSD8 transfer through the smart account with session-key
   * enforcement. This is the main entry point for robot payments:
   *   1. Validate session key policy (per-tx cap, daily cap, approved target)
   *   2. Atomically reserve the spend against the daily cap
   *   3. Build and send the UserOperation via the bundler
   *   4. On any bundler refusal, release the reservation — a refused
   *      submission never burns the robot's daily allowance, and a
   *      successful one is recorded exactly once.
   *
   * Denials are returned (not thrown) with a machine-readable `code`:
   * session-key codes from the store, or the bundler/signer code from
   * the submit path. Steps 1-2 above are the session-key validation for
   * this entry point (done before any RPC, with the spend reserved
   * atomically), so step 3 uses the internal submit path directly
   * instead of re-validating in `sendUserOperation` — a second
   * validation would double-count the reservation just made. Direct
   * callers of `sendUserOperation` get the same policy validation
   * inside that method.
   */
  async executeTusd8Transfer(params: {
    to: `0x${string}`;
    amountMicro: number;
    entityId: string;
    data?: `0x${string}`;
  }): Promise<{
    success: boolean;
    sessionKeyValidation?: SessionKeyValidationResult;
    userOpResult?: UserOperationResult;
    reason?: string;
    code?: AccountAbstractionErrorCode;
  }> {
    const store = await this.resolveSessionKeyStore();

    // Step 1: Validate session key policy
    const validation = await store.validateSessionKey(
      this.config.sessionSigner,
      params.to,
      params.amountMicro,
      params.entityId
    );
    if (!validation.allowed || !validation.sessionKey) {
      return {
        success: false,
        sessionKeyValidation: validation,
        reason: validation.reason,
        code: validation.code,
      };
    }

    // Step 2: Atomically reserve the spend (cap-checked in the store)
    const sessionKey = validation.sessionKey;
    try {
      await store.recordSpend(sessionKey.id, params.amountMicro);
    } catch (err) {
      return {
        success: false,
        sessionKeyValidation: validation,
        reason: errorMessage(err),
        code: errorCode(err),
      };
    }

    // Step 3: Submit the UserOperation (paymaster sponsors gas if
    // configured). Internal path: policy was validated and the spend
    // reserved above, before any RPC.
    let userOpResult: UserOperationResult;
    try {
      userOpResult = await this.submitUserOperation({
        target: params.to,
        data: params.data ?? ('0x' as `0x${string}`),
        value: BigInt(params.amountMicro),
        entityId: params.entityId,
      });
    } catch (err) {
      // Step 4: the submission did not happen — release the reservation.
      let reason = errorMessage(err);
      try {
        await store.releaseSpend(sessionKey.id, params.amountMicro);
      } catch (releaseErr) {
        reason += ` (spend reservation release also failed: ${errorMessage(releaseErr)})`;
      }
      return {
        success: false,
        sessionKeyValidation: validation,
        reason,
        code: errorCode(err),
      };
    }

    return {
      success: true,
      sessionKeyValidation: validation,
      userOpResult,
    };
  }
}
