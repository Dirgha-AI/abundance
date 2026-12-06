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
  tusd8BalanceMicro: number;
  dailySpendLimitMicro: number;
  dailySpentMicro: number;
  perTxLimitMicro: number;
  killSwitchActive: boolean;
  enforceAllowlist: boolean;
  allowlistedPayees: string[];
  createdAt: string;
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
  protocol: 'x402' | 'escrow_70_20_10' | 'payroll' | 'capital_deposit' | 'bounty_earn';
  amountMicro: number;
  counterparty: string;
  counterpartyAddress: string;
  description: string;
  status: 'settled' | 'blocked' | 'pending';
  settlementMode: SettlementMode;
  txHash: string;
  policyChecks: PolicyCheckResult[];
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

export interface BankSnapshot {
  network: {
    chainId: number;
    chainIdHex: string;
    name: string;
    rpcUrl: string;
    explorerUrl: string;
    faucetUrl: string;
    nativeCurrency: { name: string; symbol: string; decimals: number };
    tusd8Contract: `0x${string}`;
    tusd8Decimals: number;
  };
  entities: AutonomousEntity[];
  agents: AgentPassport[];
  listings: MarketListing[];
  escrows: EscrowJob[];
  schedules: RecurringSchedule[];
  ledger: LedgerTransaction[];
  auditLog: AuditEvent[];
}

/**
 * Mirror of the backend SessionKey (src/account-abstraction/types.ts), as
 * returned by GET /api/bank/session-keys. Amounts are micro-tUSD8 and
 * `expiresAt` is a Unix timestamp in milliseconds.
 */
export interface SessionKeySummary {
  id: string;
  entityId: string;
  agentId: string;
  sessionSigner: string;
  smartAccountAddress?: string;
  role: string;
  maxPerTxMicro: number;
  dailyLimitMicro: number;
  dailySpentMicro: number;
  expiresAt: number;
  approvedTargets?: string[];
  active: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WalletSession {
  mode: SettlementMode;
  address: `0x${string}` | null;
  chainId: number | null;
  tqdayBalance: string | null;
  tusd8Balance: string | null;
  connected: boolean;
}

export interface AuthStatus {
  requiresSetup: boolean;
  envConfigured: boolean;
  adminEmailHint: string | null;
}

export interface AuthSession {
  jti: string;
  sub: string;
  displayName: string;
  email?: string;
  walletAddress?: `0x${string}`;
  role: 'sponsoring_admin' | 'wallet_operator' | 'sandbox_operator';
  method: 'password' | 'siwe_wallet' | 'sandbox';
  issuedAt: number;
  expiresAt: number;
}
