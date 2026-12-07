/**
 * ERC-4337 Account Abstraction types for Abundance Protocol 2.0.
 *
 * Session keys give each robot / AI agent a scoped signing key:
 *   - max per-tx amount
 *   - UTC-day spend cap
 *   - expiry timestamp
 *   - approved target contracts (allowlist)
 *
 * TRUST ASSUMPTION: these caps are enforced off-chain only — tracked in our
 * PostgreSQL ledger (tenant-isolated) and checked server-side before
 * accepting a UserOperation. There is no on-chain validator enforcing them
 * yet: no `validateUserOp` session validator and no Safe transaction guard
 * ship today (a future step), so a compromised host holding the raw session
 * key can bypass the caps by skipping this server. See
 * SESSION_KEY_TRUST_ASSUMPTION in `src/custody/two-of-three.ts`.
 */

export type SessionKeyRole =
  | 'robot_amr'
  | 'drone'
  | 'compute_agent'
  | 'treasury_manager'
  | 'auditor';

export interface SessionKey {
  id: string;
  entityId: string;
  agentId: string;
  // The session signer's EVM address (off-chain key held by the robot)
  sessionSigner: `0x${string}`;
  // The smart account this session key is authorized to act on behalf of
  smartAccountAddress: `0x${string}`;
  role: SessionKeyRole;
  /** Max amount per single transaction in micro-tUSD8 (6 decimals) */
  maxPerTxMicro: number;
  /** UTC-day spend cap in micro-tUSD8 (bucket resets at 00:00 UTC, not a rolling window) */
  dailyLimitMicro: number;
  /** Amount spent today (reset at day boundary) in micro-tUSD8 */
  dailySpentMicro: number;
  /**
   * UTC day (YYYY-MM-DD) `dailySpentMicro` belongs to — the day bucket.
   * A reset may only clear spend whose bucket is an earlier day, so a
   * same-day repeat reset (restart + cron, manual reconciliation) can
   * never wipe today's spend. Absent on rows that predate the bucket;
   * those fall back to their creation day.
   */
  lastResetDay?: string;
  /** Unix timestamp when this session key expires */
  expiresAt: number;
  /** Approved target contract addresses this session key may call */
  approvedTargets: string[];
  /** Whether this session key is active / revoked */
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionKeyInput {
  entityId: string;
  agentId: string;
  sessionSigner: `0x${string}`;
  smartAccountAddress: `0x${string}`;
  role: SessionKeyRole;
  maxPerTxMicro: number;
  dailyLimitMicro: number;
  expiresAt: number;
  approvedTargets?: string[];
}

/**
 * Machine-readable refusal codes for session-key validation.
 *
 * A refusal is never a bare `allowed: false`: callers (and tests) can branch
 * on `code` instead of parsing `reason`. Precedence when several rules fail
 * at once is NOT_FOUND > REVOKED > EXPIRED > INVALID_AMOUNT > CAP_EXCEEDED
 * (per-tx first, then daily) > TARGET_NOT_APPROVED.
 */
export type SessionKeyValidationErrorCode =
  | 'SESSION_KEY_NOT_FOUND'
  | 'SESSION_KEY_REVOKED'
  | 'SESSION_KEY_EXPIRED'
  | 'INVALID_AMOUNT'
  | 'CAP_EXCEEDED'
  | 'TARGET_NOT_APPROVED';

export interface SessionKeyValidationResult {
  allowed: boolean;
  sessionKey?: SessionKey;
  reason?: string;
  /** Machine-readable refusal code; present exactly when `allowed` is false. */
  code?: SessionKeyValidationErrorCode;
  checks: Array<{
    rule: string;
    passed: boolean;
    detail: string;
  }>;
}

/** Every fail-closed refusal this module can raise. */
export type AccountAbstractionErrorCode =
  | SessionKeyValidationErrorCode
  | 'BUNDLER_UNCONFIGURED'
  | 'SIGNER_UNCONFIGURED'
  | 'BUNDLER_RPC_ERROR'
  | 'NONCE_UNAVAILABLE'
  | 'REPLAYED_NONCE'
  | 'INVALID_USER_OPERATION'
  | 'SESSION_KEY_STORE_ERROR';

/**
 * Typed, fail-closed error for the account-abstraction seam.
 *
 * Throwing this (instead of returning a fabricated success) is the contract:
 * when the bundler, the signer, the nonce source, or a session-key cap is
 * missing or refuses, the operation did not happen and the caller must not
 * book a spend.
 */
export class AccountAbstractionError extends Error {
  readonly code: AccountAbstractionErrorCode;

  constructor(code: AccountAbstractionErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'AccountAbstractionError';
    this.code = code;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

/**
 * ERC-4337 UserOperation request from a robot / agent.
 */
export interface UserOperationRequest {
  sender: `0x${string}`; // smart account address
  nonce: bigint;
  initCode: `0x${string}`;
  callData: `0x${string}`;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymasterAndData: `0x${string}`;
  signature: `0x${string}`;
}

/**
 * Paymaster sponsorship result for gas abstraction.
 */
export interface PaymasterSponsorship {
  sponsored: boolean;
  paymasterAndData?: `0x${string}`;
  reason?: string;
}
