import type { LedgerTransaction, SessionKeySummary } from '../types';

/**
 * Pure budget-policy summarisation for the Budget Policy surface.
 *
 * Kept free of React and DOM so the three policy states can be tested
 * deterministically (see tests/web/budget-policy.test.ts):
 *   - `active`        — a positive daily cap and per-transaction cap exist
 *                       and today's spend is still below the daily cap.
 *   - `no-policy`     — either cap is missing or <= 0. Fail-closed: a missing
 *                       policy is never treated as "unlimited spend".
 *   - `cap-exceeded`  — today's spend has reached or passed the daily cap.
 */

export type BudgetPolicyStatus = 'active' | 'no-policy' | 'cap-exceeded';

export type SessionKeyDisplayState = 'active' | 'expired' | 'revoked';

export interface BudgetPolicyEntityInput {
  id: string;
  legalName?: string;
  dailySpendLimitMicro?: number | null;
  perTxLimitMicro?: number | null;
  dailySpentMicro?: number | null;
  killSwitchActive?: boolean;
  enforceAllowlist?: boolean;
  allowlistedPayees?: string[];
}

export interface SessionKeyRow {
  key: SessionKeySummary;
  state: SessionKeyDisplayState;
}

export interface BudgetPolicySummary {
  status: BudgetPolicyStatus;
  hasPolicy: boolean;
  isCapExceeded: boolean;
  legalName: string;
  dailyCapMicro: number;
  perTxCapMicro: number;
  /** Entity policy counter (`dailySpentMicro`) — the value the policy enforces against. */
  spentTodayMicro: number;
  remainingMicro: number;
  dailyPct: number;
  dailyBarPct: number;
  killSwitchActive: boolean;
  enforceAllowlist: boolean;
  allowlistedPayeeCount: number;
  /** Ledger-derived totals for the current UTC day. */
  ledger: {
    todayCount: number;
    settledSpendTodayMicro: number;
    settledTodayCount: number;
    blockedTodayCount: number;
    recentToday: LedgerTransaction[];
  };
  sessionKeys: SessionKeyRow[];
  activeSessionKeyCount: number;
}

function positiveMicro(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonNegativeMicro(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Start of the UTC day containing `date` — the same bucket the backend budgets use. */
export function utcDayStartMs(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function sessionKeyState(key: SessionKeySummary, nowMs: number): SessionKeyDisplayState {
  // Revocation takes precedence over expiry (mirrors the backend's
  // SESSION_KEY_REVOKED > SESSION_KEY_EXPIRED refusal precedence).
  if (!key.active) return 'revoked';
  const expiresAt = typeof key.expiresAt === 'number' && Number.isFinite(key.expiresAt) ? key.expiresAt : 0;
  if (expiresAt <= nowMs) return 'expired';
  return 'active';
}

const DAY_MS = 86_400_000;

export function summarizeBudgetPolicy(
  entity: BudgetPolicyEntityInput,
  ledger: LedgerTransaction[],
  sessionKeys: SessionKeySummary[],
  now: Date = new Date()
): BudgetPolicySummary {
  const dailyCapMicro = positiveMicro(entity.dailySpendLimitMicro);
  const perTxCapMicro = positiveMicro(entity.perTxLimitMicro);
  const spentTodayMicro = nonNegativeMicro(entity.dailySpentMicro);

  const hasPolicy = dailyCapMicro > 0 && perTxCapMicro > 0;
  const remainingMicro = hasPolicy ? Math.max(0, dailyCapMicro - spentTodayMicro) : 0;
  const isCapExceeded = hasPolicy && spentTodayMicro >= dailyCapMicro;
  const status: BudgetPolicyStatus = !hasPolicy ? 'no-policy' : isCapExceeded ? 'cap-exceeded' : 'active';

  const dailyPct = hasPolicy ? (spentTodayMicro / dailyCapMicro) * 100 : 0;

  const dayStart = utcDayStartMs(now);
  const today = ledger.filter((tx) => {
    if (tx.entityId !== entity.id) return false;
    const ts = Date.parse(tx.timestamp);
    return Number.isFinite(ts) && ts >= dayStart && ts < dayStart + DAY_MS;
  });
  const settledSpend = today.filter(
    (tx) =>
      tx.status === 'settled' &&
      (tx.direction === 'outbound' || tx.direction === 'escrow_lock')
  );

  const nowMs = now.getTime();
  const sessionKeyRows: SessionKeyRow[] = (sessionKeys ?? [])
    .filter((key) => !key.entityId || key.entityId === entity.id)
    .map((key) => ({ key, state: sessionKeyState(key, nowMs) }));

  return {
    status,
    hasPolicy,
    isCapExceeded,
    legalName: entity.legalName || entity.id,
    dailyCapMicro,
    perTxCapMicro,
    spentTodayMicro,
    remainingMicro,
    dailyPct,
    dailyBarPct: Math.min(100, Math.max(0, dailyPct)),
    killSwitchActive: Boolean(entity.killSwitchActive),
    enforceAllowlist: Boolean(entity.enforceAllowlist),
    allowlistedPayeeCount: entity.allowlistedPayees?.length ?? 0,
    ledger: {
      todayCount: today.length,
      settledSpendTodayMicro: settledSpend.reduce((sum, tx) => sum + nonNegativeMicro(tx.amountMicro), 0),
      settledTodayCount: today.filter((tx) => tx.status === 'settled').length,
      blockedTodayCount: today.filter((tx) => tx.status === 'blocked').length,
      recentToday: [...today]
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
        .slice(0, 5),
    },
    sessionKeys: sessionKeyRows,
    activeSessionKeyCount: sessionKeyRows.filter((row) => row.state === 'active').length,
  };
}
