import type {
  AuthSession,
  AuthStatus,
  AutonomousEntity,
  BankSnapshot,
  EscrowJob,
  LedgerTransaction,
  MarketCategory,
  MarketListing,
  RecurringSchedule,
  SessionKeySummary,
  SettlementMode,
  X402Challenge,
} from '../types';

/** Bearer token kept strictly in JS memory (never localStorage or sessionStorage) */
let inMemoryAuthToken: string | null = null;
/** CSRF token kept strictly in JS memory; captured from auth responses, echoed on state-changing calls */
let inMemoryCsrfToken: string | null = null;
let onUnauthorizedHandler: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorizedHandler = handler;
}

/** Capture the CSRF token issued by the server on successful authentication. */
function captureCsrfToken(res: Response): void {
  const csrf = res.headers.get('X-CSRF-Token');
  if (csrf) {
    inMemoryCsrfToken = csrf;
  }
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  // Double-submit CSRF: echo the token in a header on every authenticated call.
  if (inMemoryCsrfToken) {
    headers['X-CSRF-Token'] = inMemoryCsrfToken;
  }
  return headers;
}

async function parseJson<T>(res: Response): Promise<T> {
  const data = await res.json();
  if (res.status === 401 && inMemoryAuthToken) {
    inMemoryAuthToken = null;
    inMemoryCsrfToken = null;
    onUnauthorizedHandler?.();
  }
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

// --- Authentication API ---

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const res = await fetch('/api/auth/status');
  return parseJson<AuthStatus>(res);
}

export async function setupFirstRunAdmin(input: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<{ token: string; session: AuthSession }> {
  const res = await fetch('/api/auth/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  captureCsrfToken(res);
  return parseJson(res);
}

export async function loginWithPassword(input: {
  email: string;
  password: string;
}): Promise<{ token: string; session: AuthSession }> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  captureCsrfToken(res);
  return parseJson(res);
}

export async function requestWalletNonce(
  address: string
): Promise<{ address: `0x${string}`; nonce: string; message: string; expiresAt: number }> {
  const res = await fetch('/api/auth/wallet/nonce', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address }),
  });
  return parseJson(res);
}

export async function verifyWalletSignature(input: {
  address: string;
  signature: `0x${string}`;
}): Promise<{ token: string; session: AuthSession }> {
  const res = await fetch('/api/auth/wallet/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  captureCsrfToken(res);
  return parseJson(res);
}

export async function loginSandbox(): Promise<{ token: string; session: AuthSession }> {
  const res = await fetch('/api/auth/sandbox', { method: 'POST' });
  captureCsrfToken(res);
  return parseJson(res);
}

export async function logoutSession(): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: authHeaders(),
    });
  } finally {
    inMemoryAuthToken = null;
    inMemoryCsrfToken = null;
  }
}

// --- Protected Treasury API ---

export async function fetchBankState(): Promise<BankSnapshot> {
  const res = await fetch('/api/bank/state', {
    headers: authHeaders(),
  });
  return parseJson<BankSnapshot>(res);
}

/** Step 1 of x402: request protected machine endpoint with no payment header, capturing real HTTP 402 + headers */
export async function requestX402Challenge(resourceId: string): Promise<{
  httpStatus: number;
  protocolHeader: string | null;
  challenge: X402Challenge;
  rawBody: unknown;
}> {
  const res = await fetch(`/api/x402/resource/${encodeURIComponent(resourceId)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const body = (await res.json()) as { challenge?: X402Challenge; error?: string };
  if (res.status !== 402 || !body.challenge) {
    throw new Error(body.error || `Expected HTTP 402 challenge, received ${res.status}`);
  }
  return {
    httpStatus: res.status,
    protocolHeader: res.headers.get('X-PAYMENT-PROTOCOL'),
    challenge: body.challenge,
    rawBody: body,
  };
}

/** Step 2 of x402: retry same machine endpoint with X-PAYMENT proof header */
export async function settleX402Resource(params: {
  resourceId: string;
  paymentId: string;
  entityId: string;
  agentId: string;
  settlementMode: SettlementMode;
  txHash?: string;
}): Promise<{
  httpStatus: number;
  settled: boolean;
  receiptHeader: string | null;
  error?: string;
  transaction: LedgerTransaction;
  resource?: Record<string, unknown>;
  rawBody: unknown;
}> {
  const headerPayload = JSON.stringify({
    paymentId: params.paymentId,
    entityId: params.entityId,
    agentId: params.agentId,
    settlementMode: params.settlementMode,
    txHash: params.txHash,
  });

  const res = await fetch(`/api/x402/resource/${encodeURIComponent(params.resourceId)}`, {
    method: 'GET',
    headers: authHeaders({
      Accept: 'application/json',
      'X-PAYMENT': headerPayload,
    }),
  });

  const body = (await res.json()) as {
    settled?: boolean;
    error?: string;
    transaction: LedgerTransaction;
    resource?: Record<string, unknown>;
  };

  return {
    httpStatus: res.status,
    settled: Boolean(body.settled && res.ok),
    receiptHeader: res.headers.get('X-PAYMENT-RECEIPT'),
    error: body.error,
    transaction: body.transaction,
    resource: body.resource,
    rawBody: body,
  };
}

export async function publishMarketListing(input: {
  entityId: string;
  agentId: string;
  title: string;
  description: string;
  category: MarketCategory;
  priceTusd8: number;
  unit: string;
}): Promise<{ listing: MarketListing }> {
  const res = await fetch('/api/bank/market/listings', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(input),
  });
  return parseJson(res);
}

export async function earnMarketBounty(input: {
  listingId: string;
  entityId: string;
  agentId: string;
  settlementMode: SettlementMode;
}): Promise<{ transaction: LedgerTransaction }> {
  const res = await fetch('/api/bank/market/earn', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(input),
  });
  return parseJson(res);
}

export async function createEscrowJob(input: {
  entityId: string;
  payerAgentId: string;
  workerName: string;
  workerAddress: string;
  description: string;
  amountTusd8: number;
  settlementMode: SettlementMode;
  txHash?: string;
}): Promise<{ created: boolean; escrow: EscrowJob; transaction: LedgerTransaction }> {
  const res = await fetch('/api/bank/escrows', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(input),
  });
  return parseJson(res);
}

export async function advanceEscrowJob(
  escrowId: string,
  action: 'execute' | 'verify' | 'settle' | 'dispute' | 'refund',
  txHash?: string
): Promise<{ escrow: EscrowJob }> {
  const res = await fetch(`/api/bank/escrows/${encodeURIComponent(escrowId)}/advance`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ action, txHash }),
  });
  return parseJson(res);
}

export async function createRecurringSchedule(input: {
  entityId: string;
  payeeName: string;
  payeeAddress: string;
  category: 'payroll' | 'vendor_sub';
  amountTusd8: number;
  cadence: 'daily' | 'weekly' | 'monthly';
}): Promise<{ schedule: RecurringSchedule }> {
  const res = await fetch('/api/bank/schedules', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(input),
  });
  return parseJson(res);
}

export async function toggleRecurringSchedule(
  scheduleId: string,
  active: boolean
): Promise<{ schedule: RecurringSchedule }> {
  const res = await fetch(`/api/bank/schedules/${encodeURIComponent(scheduleId)}`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ active }),
  });
  return parseJson(res);
}

export async function runPayrollCycle(
  entityId: string,
  settlementMode: SettlementMode
): Promise<{ executed: LedgerTransaction[]; blocked: LedgerTransaction[] }> {
  const res = await fetch('/api/bank/payroll/run', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ entityId, settlementMode }),
  });
  return parseJson(res);
}

export async function incorporateEntity(input: {
  legalName: string;
  sponsoringMember: string;
  windDownBeneficiary: string;
  managerAgentName: string;
  initialCapitalTusd8: number;
  perTxLimitTusd8: number;
  dailySpendLimitTusd8: number;
}): Promise<{ entity: AutonomousEntity }> {
  const res = await fetch('/api/bank/entities', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(input),
  });
  return parseJson(res);
}

/** Scoped ERC-4337 session keys issued for one entity (active keys only, per the API). */
export async function fetchSessionKeys(entityId: string): Promise<SessionKeySummary[]> {
  const res = await fetch(`/api/bank/session-keys?entityId=${encodeURIComponent(entityId)}`, {
    headers: authHeaders(),
  });
  const data = await parseJson<{ keys?: SessionKeySummary[] }>(res);
  return data.keys ?? [];
}

export async function revokeSessionKey(keyId: string): Promise<{ revoked: boolean }> {
  const res = await fetch(`/api/bank/session-keys/${encodeURIComponent(keyId)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  return parseJson<{ revoked: boolean }>(res);
}

export async function updateEntityPolicy(
  entityId: string,
  patch: {
    killSwitchActive?: boolean;
    perTxLimitTusd8?: number;
    dailySpendLimitTusd8?: number;
    enforceAllowlist?: boolean;
    addAllowlistPayee?: string;
    depositTusd8?: number;
  }
): Promise<{ entity: AutonomousEntity }> {
  const res = await fetch(`/api/bank/entities/${encodeURIComponent(entityId)}/policy`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  return parseJson(res);
}
