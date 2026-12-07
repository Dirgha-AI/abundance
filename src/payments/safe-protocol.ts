/**
 * Safe (2-of-3) + Zodiac Roles adapter for Abundance custody policy.
 *
 * A clean seam around the installed `@safe-global/protocol-kit` (MIT) and
 * viem, per the build-vs-integrate policy: the Safe contracts and Protocol
 * Kit are upstream; what we own is the policy validation around them.
 *
 * Fail-closed contract:
 *   - No RPC URL / Safe address configured     -> SAFE_UNCONFIGURED
 *   - Owners/threshold violate the policy      -> SAFE_POLICY_INVALID
 *   - Fewer than threshold valid owner sigs    -> SAFE_THRESHOLD_NOT_MET
 *     (the Protocol Kit execute path is never invoked)
 *   - On-chain owners/threshold/address != config -> SAFE_POLICY_INVALID
 *   - Caller-supplied opaque kitTransaction    -> SAFE_POLICY_INVALID
 *     (execution is derived from the signed safeTx)
 *   - Kit returns a malformed tx hash          -> SAFE_RPC_ERROR
 *   - No Zodiac role scope matches a call      -> denied (fail closed)
 *
 * Nothing here invents a transaction hash: the only hash this module
 * returns from execution is the one the Protocol Kit itself returned.
 * The offline half (EIP-712 SafeTx digest + owner-signature counting +
 * role-scope checks) needs no network and is what tests exercise.
 *
 * Licence note: Protocol Kit is MIT (see docs/research/OSS_INTEGRATION.md);
 * the Safe contracts themselves are LGPL-3.0 and are deployed unmodified,
 * never linked or forked into this codebase.
 */

import {
  getAddress,
  hashTypedData,
  isAddress,
  verifyTypedData,
  type Hex,
} from 'viem';

export type SafeProtocolErrorCode =
  | 'SAFE_UNCONFIGURED'
  | 'SAFE_POLICY_INVALID'
  | 'SAFE_THRESHOLD_NOT_MET'
  | 'SAFE_SIGNER_NOT_OWNER'
  | 'SAFE_SIGNATURE_INVALID'
  | 'SAFE_RPC_ERROR'
  | 'ROLE_NOT_PERMITTED';

export class SafeProtocolError extends Error {
  readonly code: SafeProtocolErrorCode;

  constructor(code: SafeProtocolErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'SafeProtocolError';
    this.code = code;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as `0x${string}`;

/** Canonical Safe `SafeTx` EIP-712 type (Safe contracts v1.4.x). */
export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export interface SafeTxMessage {
  to: `0x${string}`;
  value: bigint;
  data: `0x${string}`;
  /** 0 = Call, 1 = DelegateCall (Safe Operation enum). */
  operation: number;
  safeTxGas: bigint;
  baseGas: bigint;
  gasPrice: bigint;
  gasToken: `0x${string}`;
  refundReceiver: `0x${string}`;
  nonce: bigint;
}

/** Build a complete SafeTx message, defaulting the gas/refund fields to 0. */
export function buildSafeTxMessage(
  partial: Partial<SafeTxMessage> & { to: `0x${string}`; nonce: bigint }
): SafeTxMessage {
  return {
    to: partial.to,
    value: partial.value ?? 0n,
    data: partial.data ?? '0x',
    operation: partial.operation ?? 0,
    safeTxGas: partial.safeTxGas ?? 0n,
    baseGas: partial.baseGas ?? 0n,
    gasPrice: partial.gasPrice ?? 0n,
    gasToken: partial.gasToken ?? ZERO_ADDRESS,
    refundReceiver: partial.refundReceiver ?? ZERO_ADDRESS,
    nonce: partial.nonce,
  };
}

export interface SafePolicyConfig {
  safeAddress: string;
  chainId: number;
  owners: string[];
  threshold: number;
  /** RPC endpoint for on-chain reads/execution (absent = offline mode). */
  rpcUrl?: string;
  /** Zodiac Roles scopes for the agent role; absent = every call denied. */
  roleScopes?: RoleScope[];
}

export interface NormalizedSafePolicyConfig {
  safeAddress: `0x${string}`;
  chainId: number;
  owners: `0x${string}`[];
  threshold: number;
  rpcUrl?: string;
  roleScopes: RoleScope[];
}

function policyInvalid(message: string): SafeProtocolError {
  return new SafeProtocolError('SAFE_POLICY_INVALID', message);
}

/**
 * Validate a Safe policy config and return it normalized (checksummed
 * addresses). Throws SAFE_POLICY_INVALID on the first problem found:
 * malformed addresses, duplicate owners, or a threshold outside
 * `1..owners.length`.
 */
export function validateSafePolicyConfig(
  config: SafePolicyConfig
): NormalizedSafePolicyConfig {
  if (!config.safeAddress || !isAddress(config.safeAddress)) {
    throw policyInvalid(`safeAddress is not a valid address: ${config.safeAddress}`);
  }
  if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
    throw policyInvalid(`chainId must be a positive integer, got ${config.chainId}`);
  }
  if (!config.owners || config.owners.length === 0) {
    throw policyInvalid('owners must be a non-empty list');
  }
  const owners: `0x${string}`[] = [];
  const seen = new Set<string>();
  for (const owner of config.owners) {
    if (!isAddress(owner)) {
      throw policyInvalid(`owner is not a valid address: ${owner}`);
    }
    const checksummed = getAddress(owner);
    const key = checksummed.toLowerCase();
    if (seen.has(key)) {
      throw policyInvalid(`duplicate owner: ${owner}`);
    }
    seen.add(key);
    owners.push(checksummed);
  }
  if (
    !Number.isSafeInteger(config.threshold) ||
    config.threshold < 1 ||
    config.threshold > owners.length
  ) {
    throw policyInvalid(
      `threshold must be an integer in 1..${owners.length}, got ${config.threshold}`
    );
  }
  return {
    safeAddress: getAddress(config.safeAddress),
    chainId: config.chainId,
    owners,
    threshold: config.threshold,
    rpcUrl: config.rpcUrl,
    roleScopes: config.roleScopes ?? [],
  };
}

/**
 * Abundance custody Safes are exactly 2-of-3 (sponsor, trusted third party,
 * backup guardian). Anything else is a policy violation, not a variant.
 */
export function assertCustodySafeConfig(
  config: SafePolicyConfig
): NormalizedSafePolicyConfig {
  const normalized = validateSafePolicyConfig(config);
  if (normalized.owners.length !== 3 || normalized.threshold !== 2) {
    throw policyInvalid(
      `custody Safe must be 2-of-3, got threshold ${normalized.threshold} of ${normalized.owners.length} owners`
    );
  }
  return normalized;
}

/** EIP-712 domain the Safe contracts use: chain + verifying contract only. */
export function safeTxDomain(config: {
  chainId: number;
  safeAddress: string;
}): { chainId: number; verifyingContract: `0x${string}` } {
  return {
    chainId: config.chainId,
    verifyingContract: getAddress(config.safeAddress),
  };
}

/** The Safe transaction hash an owner signs (EIP-712, domain-bound). */
export function hashSafeTransaction(
  config: { chainId: number; safeAddress: string },
  tx: SafeTxMessage
): Hex {
  return hashTypedData({
    domain: safeTxDomain(config),
    types: SAFE_TX_TYPES,
    primaryType: 'SafeTx',
    message: {
      to: tx.to,
      value: tx.value,
      data: tx.data,
      operation: tx.operation,
      safeTxGas: tx.safeTxGas,
      baseGas: tx.baseGas,
      gasPrice: tx.gasPrice,
      gasToken: tx.gasToken,
      refundReceiver: tx.refundReceiver,
      nonce: tx.nonce,
    },
  });
}

/**
 * Normalize a Safe signature to a standard 65-byte ECDSA signature.
 * Safe accepts the `eth_sign` form (v = 31/32) alongside canonical
 * v = 27/28; viem verification needs the canonical form.
 */
export function normalizeSafeSignature(signature: string): Hex {
  const sig = signature.startsWith('0x') ? signature : `0x${signature}`;
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) {
    throw new SafeProtocolError(
      'SAFE_SIGNATURE_INVALID',
      'Safe signature must be 65 bytes (130 hex chars)'
    );
  }
  const v = Number.parseInt(sig.slice(-2), 16);
  if (v === 31 || v === 32) {
    const canonical = (v - 4).toString(16).padStart(2, '0');
    return `${sig.slice(0, -2)}${canonical}` as Hex;
  }
  if (v !== 27 && v !== 28) {
    throw new SafeProtocolError(
      'SAFE_SIGNATURE_INVALID',
      `Safe signature has unsupported v=${v} (expected 27/28, or eth_sign 31/32)`
    );
  }
  return sig as Hex;
}

/** Verify one owner's EIP-712 signature over a SafeTx. Never throws. */
export async function verifySafeTypedDataSignature(args: {
  chainId: number;
  safeAddress: string;
  tx: SafeTxMessage;
  signer: string;
  signature: string;
}): Promise<boolean> {
  if (!isAddress(args.signer)) return false;
  let normalized: Hex;
  try {
    normalized = normalizeSafeSignature(args.signature);
  } catch {
    return false;
  }
  try {
    return await verifyTypedData({
      address: getAddress(args.signer),
      domain: safeTxDomain(args),
      types: SAFE_TX_TYPES,
      primaryType: 'SafeTx',
      message: {
        to: args.tx.to,
        value: args.tx.value,
        data: args.tx.data,
        operation: args.tx.operation,
        safeTxGas: args.tx.safeTxGas,
        baseGas: args.tx.baseGas,
        gasPrice: args.tx.gasPrice,
        gasToken: args.tx.gasToken,
        refundReceiver: args.tx.refundReceiver,
        nonce: args.tx.nonce,
      },
      signature: normalized,
    });
  } catch {
    return false;
  }
}

export interface OwnerSignature {
  signer: string;
  signature: string;
}

export interface SignatureCount {
  /** Lower-cased owner addresses whose signatures verified (deduped). */
  validSigners: string[];
  validCount: number;
  thresholdMet: boolean;
  /** Per-signature verdict, in input order (duplicates marked invalid). */
  counted: Array<{ signer: string; valid: boolean; reason?: string }>;
}

/**
 * Count distinct valid owner signatures over a SafeTx. Fail-closed:
 * non-owners, duplicates, malformed signatures, and signatures valid for a
 * different digest (different chain/Safe/tx) never count.
 */
export async function countValidOwnerSignatures(args: {
  chainId: number;
  safeAddress: string;
  owners: string[];
  threshold: number;
  tx: SafeTxMessage;
  signatures: OwnerSignature[];
}): Promise<SignatureCount> {
  const ownerSet = new Set(args.owners.map((o) => o.toLowerCase()));
  const validSigners: string[] = [];
  const counted: SignatureCount['counted'] = [];

  for (const { signer, signature } of args.signatures) {
    const key = signer.toLowerCase();
    if (!isAddress(signer) || !ownerSet.has(key)) {
      counted.push({ signer, valid: false, reason: 'not an owner' });
      continue;
    }
    if (validSigners.includes(key)) {
      counted.push({ signer, valid: false, reason: 'duplicate signer' });
      continue;
    }
    const valid = await verifySafeTypedDataSignature({
      chainId: args.chainId,
      safeAddress: args.safeAddress,
      tx: args.tx,
      signer,
      signature,
    });
    if (valid) validSigners.push(key);
    counted.push({ signer, valid, reason: valid ? undefined : 'signature does not verify' });
  }

  return {
    validSigners,
    validCount: validSigners.length,
    thresholdMet: validSigners.length >= args.threshold,
    counted,
  };
}

// ---------------------------------------------------------------------------
// Zodiac Roles policy (pure, offline)
// ---------------------------------------------------------------------------

/**
 * One permitted call shape for an agent role: a target contract, optionally
 * narrowed to a single function selector and a maximum native value.
 * Mirrors what a Zodiac Roles scope guard enforces on-chain.
 */
export interface RoleScope {
  target: string;
  /** Function selector incl. `0x` (10 chars), or undefined = any selector. */
  selector?: string;
  /** Maximum native-currency value (wei) the role may attach. */
  maxValue?: bigint;
}

export interface RoleCall {
  to: string;
  data: `0x${string}`;
  value: bigint;
}

function callSelector(data: string): string | null {
  return data.length >= 10 ? data.slice(0, 10).toLowerCase() : null;
}

/**
 * Check a call against role scopes. Fail-closed: an empty scope list, an
 * unknown target, a selector outside the scope, or a value above the scope
 * ceiling all deny. Returns the matching scope index on allow.
 */
export function validateRoleCall(
  scopes: RoleScope[],
  call: RoleCall
): { allowed: boolean; reason: string; matchedScopeIndex?: number } {
  if (!isAddress(call.to)) {
    return { allowed: false, reason: `call target is not a valid address: ${call.to}` };
  }
  const selector = callSelector(call.data);
  for (let i = 0; i < scopes.length; i++) {
    const scope = scopes[i]!;
    if (scope.target.toLowerCase() !== call.to.toLowerCase()) continue;
    if (scope.selector !== undefined) {
      if (!selector || scope.selector.toLowerCase() !== selector) continue;
    }
    if (scope.maxValue !== undefined && call.value > scope.maxValue) continue;
    return { allowed: true, reason: 'role scope permits call', matchedScopeIndex: i };
  }
  return {
    allowed: false,
    reason: scopes.length === 0
      ? 'no role scopes configured; every call is denied'
      : 'no role scope permits this target+selector+value combination',
  };
}

// ---------------------------------------------------------------------------
// Protocol Kit seam (behind our interface; loaded lazily, network only)
// ---------------------------------------------------------------------------

/**
 * The slice of `@safe-global/protocol-kit` this adapter uses, behind our
 * own interface so a kit upgrade/exchange does not change call sites.
 * Transaction objects are opaque (`unknown`): the kit creates and signs
 * them; we never fabricate one.
 */
export interface SafeKitHandle {
  getAddress(): Promise<string>;
  getOwners(): Promise<string[]>;
  getThreshold(): Promise<number>;
  createTransaction(args: {
    transactions: Array<{ to: string; value: string; data: string; operation?: number }>;
    options?: {
      safeTxGas?: string;
      baseGas?: string;
      gasPrice?: string;
      gasToken?: string;
      refundReceiver?: string;
      nonce?: string;
    };
  }): Promise<unknown>;
  signTransaction(tx: unknown): Promise<unknown>;
  executeTransaction(
    tx: unknown
  ): Promise<{ hash: string }>;
}

interface ProtocolKitModule {
  default: {
    init(config: Record<string, unknown>): Promise<unknown>;
  };
}

function toKitHandle(kit: unknown): SafeKitHandle {
  const k = kit as {
    getAddress(): Promise<string>;
    getOwners(): Promise<string[]>;
    getThreshold(): Promise<number>;
    createTransaction(args: {
      transactions: Array<{ to: string; value: string; data: string; operation?: number }>;
      options?: {
        safeTxGas?: string;
        baseGas?: string;
        gasPrice?: string;
        gasToken?: string;
        refundReceiver?: string;
        nonce?: string;
      };
    }): Promise<unknown>;
    signTransaction(tx: unknown): Promise<unknown>;
    executeTransaction(tx: unknown): Promise<{ hash: string }>;
  };
  return {
    getAddress: () => k.getAddress(),
    getOwners: () => k.getOwners(),
    getThreshold: () => k.getThreshold(),
    createTransaction: (args) => k.createTransaction(args),
    signTransaction: (tx) => k.signTransaction(tx),
    executeTransaction: async (tx) => {
      const result = await k.executeTransaction(tx);
      if (!result || typeof result.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result.hash)) {
        throw new SafeProtocolError(
          'SAFE_RPC_ERROR',
          `Protocol Kit returned a malformed transaction hash: ${String(result?.hash)}`
        );
      }
      return result;
    },
  };
}

/**
 * Load a Protocol Kit handle for a deployed Safe. Fails closed with
 * SAFE_UNCONFIGURED when rpcUrl/safeAddress are absent — it never guesses
 * an endpoint or a Safe address.
 */
export async function loadSafeProtocolKit(options: {
  rpcUrl?: string;
  safeAddress?: string;
  signer?: string;
}): Promise<SafeKitHandle> {
  if (!options.rpcUrl || !options.safeAddress || !isAddress(options.safeAddress)) {
    throw new SafeProtocolError(
      'SAFE_UNCONFIGURED',
      'Protocol Kit requires a valid rpcUrl and safeAddress; refusing to guess either'
    );
  }
  try {
    const mod = (await import('@safe-global/protocol-kit')) as unknown as ProtocolKitModule;
    const kit = await mod.default.init({
      provider: options.rpcUrl,
      ...(options.signer ? { signer: options.signer } : {}),
      safeAddress: options.safeAddress,
    });
    return toKitHandle(kit);
  } catch (err) {
    if (err instanceof SafeProtocolError) throw err;
    throw new SafeProtocolError(
      'SAFE_RPC_ERROR',
      `Failed to initialise Protocol Kit for Safe ${options.safeAddress}`,
      err
    );
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface SafeProtocolAdapterConfig extends SafePolicyConfig {
  /** Pre-loaded kit handle (tests / callers that manage init themselves). */
  kit?: SafeKitHandle;
  /** Signer for Protocol Kit init when `kit` is not supplied. */
  signer?: string;
}

/**
 * Policy-validating Safe adapter. Offline methods (digest, signature
 * counting, role checks) work without any kit or RPC; on-chain reads and
 * execution require a kit and refuse to proceed on any mismatch.
 */
export class SafeProtocolAdapter {
  readonly config: NormalizedSafePolicyConfig;
  private kitHandle?: SafeKitHandle;
  private readonly signer?: string;

  constructor(config: SafeProtocolAdapterConfig) {
    this.config = validateSafePolicyConfig(config);
    this.kitHandle = config.kit;
    this.signer = config.signer;
  }

  private async requireKit(): Promise<SafeKitHandle> {
    if (this.kitHandle) return this.kitHandle;
    if (!this.config.rpcUrl) {
      throw new SafeProtocolError(
        'SAFE_UNCONFIGURED',
        'No Protocol Kit handle and no rpcUrl configured; on-chain Safe access is unavailable'
      );
    }
    this.kitHandle = await loadSafeProtocolKit({
      rpcUrl: this.config.rpcUrl,
      safeAddress: this.config.safeAddress,
      signer: this.signer,
    });
    return this.kitHandle;
  }

  hashTransaction(tx: SafeTxMessage): Hex {
    return hashSafeTransaction(this.config, tx);
  }

  async countSignatures(
    tx: SafeTxMessage,
    signatures: OwnerSignature[]
  ): Promise<SignatureCount> {
    return countValidOwnerSignatures({
      chainId: this.config.chainId,
      safeAddress: this.config.safeAddress,
      owners: this.config.owners,
      threshold: this.config.threshold,
      tx,
      signatures,
    });
  }

  validateRoleCall(call: RoleCall): { allowed: boolean; reason: string; matchedScopeIndex?: number } {
    return validateRoleCall(this.config.roleScopes, call);
  }

  /**
   * Read the on-chain policy and refuse if it differs from the configured
   * policy (kit address, owners as a set, or threshold). A Safe whose
   * owners rotated out from under the config — or a kit attached to a
   * different Safe — must not be executed against.
   */
  async getOnChainPolicy(): Promise<{
    address: string;
    owners: string[];
    threshold: number;
  }> {
    const kit = await this.requireKit();
    let address: string;
    let owners: string[];
    let threshold: number;
    try {
      address = await kit.getAddress();
      owners = await kit.getOwners();
      threshold = await kit.getThreshold();
    } catch (err) {
      if (err instanceof SafeProtocolError) throw err;
      throw new SafeProtocolError('SAFE_RPC_ERROR', 'Failed to read on-chain Safe policy', err);
    }
    // The kit must be attached to THIS Safe. A kit handle pointing at a
    // different Safe (its owners/threshold could coincidentally match)
    // is a policy failure, never a usable policy read.
    // Hex-shape check (not viem's checksum-strict isAddress): the same
    // address in any letter case is the same Safe.
    if (
      !/^0x[0-9a-fA-F]{40}$/.test(address) ||
      address.toLowerCase() !== this.config.safeAddress.toLowerCase()
    ) {
      throw new SafeProtocolError(
        'SAFE_POLICY_INVALID',
        `Protocol Kit address ${String(address)} does not match configured Safe ${this.config.safeAddress}`
      );
    }
    address = getAddress(address);
    const configured = new Set(this.config.owners.map((o) => o.toLowerCase()));
    const onChain = new Set(owners.map((o) => o.toLowerCase()));
    const ownersMatch =
      configured.size === onChain.size && [...configured].every((o) => onChain.has(o));
    if (!ownersMatch || threshold !== this.config.threshold) {
      throw new SafeProtocolError(
        'SAFE_POLICY_INVALID',
        `On-chain Safe policy (threshold ${threshold}, owners [${owners.join(', ')}]) does not match configured policy (threshold ${this.config.threshold}, owners [${this.config.owners.join(', ')}])`
      );
    }
    return { address, owners, threshold };
  }

  /**
   * Execute exactly the signed `safeTx` iff `signatures` meet the
   * threshold over it. The kit transaction is DERIVED here from
   * `safeTx` (to/value/data/operation + the signed gas/nonce options)
   * and that derived transaction is what gets executed — a
   * caller-supplied opaque `kitTransaction` is refused outright, so
   * signatures can never be counted over one transaction while a
   * different one is executed. The on-chain policy (including that
   * the kit is attached to `config.safeAddress`) is verified via
   * `getOnChainPolicy()` before anything is created or executed.
   * Below threshold this throws SAFE_THRESHOLD_NOT_MET and the kit's
   * create/execute are never called. The returned hash is the kit's
   * own — never invented here.
   */
  async executeIfThresholdMet(args: {
    safeTx: SafeTxMessage;
    signatures: OwnerSignature[];
    /**
     * @deprecated Refused when present: execution is derived from the
     * signed `safeTx`, never from a caller-supplied opaque transaction.
     * Kept in the type so stale callers fail loudly instead of silently
     * executing something other than what they intended.
     */
    kitTransaction?: unknown;
  }): Promise<{ hash: Hex; validSigners: string[] }> {
    if (args.kitTransaction !== undefined) {
      throw new SafeProtocolError(
        'SAFE_POLICY_INVALID',
        'Caller-supplied kitTransaction is refused: executeIfThresholdMet derives the transaction from the signed safeTx'
      );
    }
    const verdict = await this.countSignatures(args.safeTx, args.signatures);
    if (!verdict.thresholdMet) {
      throw new SafeProtocolError(
        'SAFE_THRESHOLD_NOT_MET',
        `Only ${verdict.validCount} valid owner signature(s) for threshold ${this.config.threshold}; refusing to execute`
      );
    }
    // Kit address + owners/threshold must match config before execution.
    await this.getOnChainPolicy();
    const kit = await this.requireKit();
    let result: { hash: string };
    try {
      const kitTransaction = await kit.createTransaction({
        transactions: [
          {
            to: args.safeTx.to,
            value: args.safeTx.value.toString(),
            data: args.safeTx.data,
            operation: args.safeTx.operation,
          },
        ],
        options: {
          safeTxGas: args.safeTx.safeTxGas.toString(),
          baseGas: args.safeTx.baseGas.toString(),
          gasPrice: args.safeTx.gasPrice.toString(),
          gasToken: args.safeTx.gasToken,
          refundReceiver: args.safeTx.refundReceiver,
          nonce: args.safeTx.nonce.toString(),
        },
      });
      result = await kit.executeTransaction(kitTransaction);
    } catch (err) {
      if (err instanceof SafeProtocolError) throw err;
      throw new SafeProtocolError('SAFE_RPC_ERROR', 'Protocol Kit execution failed', err);
    }
    if (!result || typeof result.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result.hash)) {
      throw new SafeProtocolError(
        'SAFE_RPC_ERROR',
        `Protocol Kit returned a malformed transaction hash: ${String(result?.hash)}`
      );
    }
    return { hash: result.hash as Hex, validSigners: verdict.validSigners };
  }
}
