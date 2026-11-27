/**
 * ERC-4337 Account Abstraction types for Abundance Protocol 2.0.
 *
 * Session keys give each robot / AI agent a scoped signing key enforced on-chain:
 *   - max per-tx amount
 *   - UTC-day spend cap
 *   - expiry timestamp
 *   - approved target contracts (allowlist)
 *
 * These are tracked in our PostgreSQL ledger (tenant-isolated) and enforced
 * both server-side (before accepting a UserOperation) and on-chain
 * (via the smart account's validateUserOp).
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

export interface SessionKeyValidationResult {
  allowed: boolean;
  sessionKey?: SessionKey;
  reason?: string;
  checks: Array<{
    rule: string;
    passed: boolean;
    detail: string;
  }>;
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
