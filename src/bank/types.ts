export type SettlementMode = 'sandbox' | 'aevum_live';

export type AgentRole =
  | 'robot_amr'
  | 'drone'
  | 'compute_agent'
  | 'treasury_manager'
  | 'auditor';

export interface AutonomousEntity {
  id: string;
  legalName: string;
  charterId: string;
  jurisdiction: string;
  sponsoringMember: string;
  windDownBeneficiary: string;
  managerAgentId: string;
  treasuryAddress: `0x${string}`;
  /** Stored in micro-tUSD8 (6 decimals: 1_000_000 = 1.00 tUSD8) */
  tusd8BalanceMicro: number;
  dailySpendLimitMicro: number;
  dailySpentMicro: number;
  perTxLimitMicro: number;
  killSwitchActive: boolean;
  enforceAllowlist: boolean;
  /** Funds held for open job escrow reservations (not available to spend). */
  reservedMicro?: number;
  /** Funds held for in-flight job settlements whose rail result is not yet confirmed. */
  pendingMicro?: number;
  /** Incremented whenever the spending policy changes; approvals bind this revision. */
  policyRevision?: number;
  /** Explicit wallet mandate allowing auto-release when a requester review expires. */
  allowAutoReleaseOnReviewExpiry?: boolean;
  /**
   * S5 — require a signed AP2 mandate on every x402 settlement. When true, a
   * payment without a valid, covering mandate is blocked before the debit.
   */
  requirePaymentMandate?: boolean;
  allowlistedPayees: string[];
  /**
   * Approver sets for this entity. A spend above `thresholdMicro` is refused
   * unless `quorum` distinct members approved it (enforced in Cedar, see
   * `src/policy/cedar.ts`).
   */
  approverSets?: ApproverSetConfig[];
  /**
   * Cumulative ceilings. `committedMicro` is derived from the ledger for the
   * current window at decision time, never trusted from a counter.
   */
  cumulativeBudgets?: CumulativeBudgetConfig[];
  createdAt: string;
}

export interface ApproverSetConfig {
  id: string;
  members: string[];
  quorum: number;
  thresholdMicro: number;
}

export interface CumulativeBudgetConfig {
  id: string;
  capMicro: number;
  window: 'day' | 'week' | 'month';
  /** Optional agent filter: the budget then counts only that agent's spend. */
  agentId?: string;
}

export interface AgentPassport {
  agentId: string;
  erc8004TokenId: string;
  entityId: string;
  name: string;
  role: AgentRole;
  walletAddress: `0x${string}`;
  capabilities: string[];
  validationMethod: 'commit-reveal' | 'tee' | 'stake';
  spentTodayMicro: number;
  earnedTotalMicro: number;
  status: 'active' | 'paused';
}

export type MarketCategory = 'robotics' | 'compute' | 'data' | 'maintenance';

export interface MarketListing {
  id: string;
  sellerAgentId: string;
  sellerName: string;
  sellerAddress: `0x${string}`;
  category: MarketCategory;
  title: string;
  description: string;
  priceMicro: number;
  unit: string;
  endpointPath: string;
  mode: 'buy' | 'bounty';
  fulfilledCount: number;
}

export type EscrowStatus =
  | 'locked'
  | 'executing'
  | 'verifying'
  | 'settled'
  | 'disputed'
  | 'refunded';

export interface EscrowSplit {
  workerMicro: number;
  protocolMicro: number;
  treasuryMicro: number;
}

export interface EscrowJob {
  id: string;
  taskId: string;
  entityId: string;
  payerAgentId: string;
  workerAgentId: string;
  workerName: string;
  workerAddress: `0x${string}`;
  description: string;
  amountMicro: number;
  split: EscrowSplit;
  status: EscrowStatus;
  commitmentHash: string | null;
  revealProof: string | null;
  consensusVotes: number;
  txHash: string;
  settlementTxHash: string | null;
  settlementMode: SettlementMode;
  deadline: string;
  createdAt: string;
}

export interface RecurringSchedule {
  id: string;
  entityId: string;
  payeeName: string;
  payeeAddress: `0x${string}`;
  category: 'payroll' | 'vendor_sub';
  amountMicro: number;
  cadence: 'daily' | 'weekly' | 'monthly';
  active: boolean;
  lastRunAt: string | null;
  nextRunAt: string;
  totalPaidMicro: number;
  runCount: number;
}

export interface PolicyCheckResult {
  rule: string;
  passed: boolean;
  detail: string;
}

export interface LedgerTransaction {
  id: string;
  entityId: string;
  agentId: string;
  agentName: string;
  direction: 'outbound' | 'inbound' | 'escrow_lock' | 'escrow_settle' | 'refund';
  protocol: 'x402' | 'escrow_70_20_10' | 'job_escrow' | 'payroll' | 'capital_deposit' | 'bounty_earn';
  amountMicro: number;
  counterparty: string;
  counterpartyAddress: string;
  description: string;
  status: 'settled' | 'blocked' | 'pending';
  settlementMode: SettlementMode;
  txHash: string;
  policyChecks: PolicyCheckResult[];
  /** Cedar engine that produced the decision, e.g. `cedar-wasm@4.15.0`. */
  policyEngine?: string;
  /** sha256 over the exact policy set evaluated for this payment. */
  policyVersionHash?: string;
  /** Cedar policy ids that determined the decision. */
  determiningPolicies?: string[];
  /** S5 — the AP2 mandate this payment was authorised under, if any. */
  mandateId?: string;
  /** sha256 fingerprint of the exact mandate bytes the principal signed. */
  mandateHash?: string;
  /** The principal's stated purpose for the payment, copied from the mandate. */
  mandatePurpose?: string;
  timestamp: string;
}

export interface AuditEvent {
  id: string;
  entityId: string;
  actor: string;
  action: string;
  outcome: 'allowed' | 'blocked' | 'recorded';
  detail: string;
  timestamp: string;
}

export interface X402Challenge {
  protocol: 'x402-aevum/1.0';
  paymentId: string;
  resourceId: string;
  resourceTitle: string;
  chainId: number;
  network: string;
  tokenSymbol: 'tUSD8';
  tokenContract: `0x${string}`;
  decimals: 6;
  amountMicro: number;
  amountFormatted: string;
  payeeName: string;
  payeeAddress: `0x${string}`;
  payeeErc8004Id: string;
  /** Settled outbound payments to this payee on record in the ledger (0 for an unknown payee) */
  payeeSettlementCount: number;
  payeeChecksum: string;
  expiresAt: string;
}

export const AEVUM_NETWORK = {
  chainId: 44005,
  chainIdHex: '0xabe5',
  name: 'QDay Aevum',
  rpcUrl: 'https://rpc-test.qday.info',
  explorerUrl: 'https://explorer-test.qday.info',
  faucetUrl: 'https://faucet.qday.info/en',
  nativeCurrency: { name: 'Test QDAY', symbol: 'tQDAY', decimals: 18 },
  tusd8Contract: '0x456569838f1d43009A91ebA4263147Afd7233483' as `0x${string}`,
  tusd8Decimals: 6,
} as const;

// ---------------------------------------------------------------------------
// Job escrow wallet records (src/orders/escrow.ts wraps these)
// ---------------------------------------------------------------------------

export interface JobWalletBalance {
  walletId: string;
  currency: string;
  availableMicro: number;
  reservedMicro: number;
  pendingMicro: number;
  asOf: string;
}

export interface JobWalletPolicyView {
  walletId: string;
  ownerPrincipalId: string;
  currency: string;
  approvalPolicyId: string;
  policyRevision: number;
  killSwitchActive: boolean;
  perTransactionLimitMinor: string;
  dailyLimitMinor: string;
  dailySpentMinor: string;
  enforceAllowlist: boolean;
  allowlistedBeneficiaries: string[];
  approverIds: string[];
  fundingApprovalsRequired: number;
  releaseApprovalsRequired: number;
  approvalThresholdMinor: string;
  allowAutoReleaseOnReviewExpiry: boolean;
}

export interface JobWalletAllocation {
  beneficiaryId: string;
  walletId: string;
  role: string;
  amountMicro: number;
}

export type JobWalletOperationStatus = 'succeeded' | 'failed' | 'pending' | 'unknown';
export type JobWalletExternalState = 'not-applicable' | 'pending' | 'confirmed' | 'failed' | 'unknown';

export interface JobWalletOperationRecord {
  operationKey: string;
  kind: 'reserve' | 'release' | 'refund';
  status: JobWalletOperationStatus;
  entityId: string;
  jobId: string;
  milestoneId: string | null;
  reservationRef: string | null;
  amountMicro: number;
  currency: string;
  allocations: JobWalletAllocation[];
  transactionRefs: string[];
  externalRef: string | null;
  externalState: JobWalletExternalState;
  reason: string | null;
  code: string | null;
  balanceAfter: JobWalletBalance | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobReservationRecord {
  reservationRef: string;
  entityId: string;
  jobId: string;
  amountMicro: number;
  currency: string;
  releasedMicro: number;
  refundedMicro: number;
  pendingMicro: number;
  remainingMicro: number;
  status: 'reserved' | 'partially-released' | 'released' | 'partially-refunded' | 'refunded';
  transactionRefs: string[];
  createdAt: string;
  updatedAt: string;
}

export class JobWalletError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'JobWalletError';
  }
}
