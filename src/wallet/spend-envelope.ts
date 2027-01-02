/**
 * Spend envelope — the dirgha.spend-envelope/v1 contract on the Abundance side.
 *
 * Dirgha-AI/dirgha owns the schema (src/spend/spend-envelope.schema.json); this
 * directory vendors a byte-identical copy in spend-envelope.schema.json and the
 * Dirgha-AI/.github contracts check fails on drift. A wallet's SpendLimits map
 * onto the shared envelope: per-payment cap → perTxCap, daily limit → dayCap,
 * allowlisted payees → payeeAllowlist, session expiry → expiresAt, and the
 * chain + token → currency {chainId, token}.
 */

import type { SpendLimits } from './agent-wallet.js';

export const SPEND_ENVELOPE_SCHEMA_ID = 'dirgha.spend-envelope/v1' as const;
export const SPEND_ENVELOPE_SCHEMA_FILE = 'src/wallet/spend-envelope.schema.json' as const;

export interface SpendEnvelopePolicy {
  workspaceId: string;
  scope: { kind: string; id: string };
  currency: 'usd_cents' | 'micro_usdc' | 'sats' | { chainId: number; token: string };
  perTxCap: number;
  dayCap: number;
  lifetimeCap: number;
  cumulativeCap: number;
  payeeAllowlist: string[] | null;
  expiresAt: string | null;
  policyVersionHash?: string;
}

export interface EnvelopeScope {
  workspaceId: string;
  scope: { kind: string; id: string };
  /** Lifetime / cumulative caps are supplied by the caller: SpendLimits only carries per-payment and daily. */
  lifetimeCap: number;
  cumulativeCap: number;
}

const REQUIRED_FIELDS = [
  'workspaceId',
  'scope',
  'currency',
  'perTxCap',
  'dayCap',
  'lifetimeCap',
  'cumulativeCap',
  'payeeAllowlist',
  'expiresAt',
] as const;

const CAP_FIELDS = ['perTxCap', 'dayCap', 'lifetimeCap', 'cumulativeCap'] as const;
const LEDGER_CURRENCIES = ['usd_cents', 'micro_usdc', 'sats'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const RFC3339_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;

/** Strict RFC 3339 date-time (4-digit year, real calendar date, explicit offset). */
export function isRfc3339DateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = RFC3339_DATE_TIME.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, , offHour, offMinute] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d < 1 || d > daysInMonth) return false;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  if (offHour !== undefined && (Number(offHour) > 23 || Number(offMinute) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

function isEvmToken(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !('chainId' in value) || !('token' in value)) return false;
  return (
    typeof value.chainId === 'number' &&
    Number.isSafeInteger(value.chainId) &&
    value.chainId >= 1 &&
    typeof value.token === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(value.token)
  );
}

/** Violations of dirgha.spend-envelope/v1; an empty array means valid. */
export function spendEnvelopeViolations(value: unknown): string[] {
  if (!isRecord(value)) return ['envelope must be an object'];
  const violations: string[] = [];
  for (const field of REQUIRED_FIELDS) {
    if (!(field in value)) violations.push(`${field} is required`);
  }
  if ('workspaceId' in value && (typeof value.workspaceId !== 'string' || value.workspaceId.length === 0)) {
    violations.push('workspaceId must be a non-empty string');
  }
  if ('scope' in value) {
    const scope = value.scope;
    if (!isRecord(scope) || typeof scope.kind !== 'string' || scope.kind.length === 0 || typeof scope.id !== 'string' || scope.id.length === 0) {
      violations.push('scope must be {kind, id} with non-empty strings');
    }
  }
  if ('currency' in value) {
    const currency = value.currency;
    const ledgerCurrency = typeof currency === 'string' && LEDGER_CURRENCIES.includes(currency);
    if (!ledgerCurrency && !isEvmToken(currency)) {
      violations.push('currency must be one of usd_cents|micro_usdc|sats or {chainId, token}');
    }
  }
  for (const field of CAP_FIELDS) {
    if (field in value && !isPositiveSafeInt(value[field])) {
      violations.push(`${field} must be a positive safe integer`);
    }
  }
  if ('payeeAllowlist' in value) {
    const allowlist = value.payeeAllowlist;
    const ok =
      allowlist === null ||
      (Array.isArray(allowlist) && allowlist.every((entry) => typeof entry === 'string' && entry.length > 0));
    if (!ok) violations.push('payeeAllowlist must be null or an array of non-empty strings');
  }
  if ('expiresAt' in value && value.expiresAt !== null && !isRfc3339DateTime(value.expiresAt)) {
    violations.push('expiresAt must be null or an ISO date-time string');
  }
  if ('policyVersionHash' in value && value.policyVersionHash !== undefined) {
    if (typeof value.policyVersionHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.policyVersionHash)) {
      violations.push('policyVersionHash must be sha256:<64 hex>');
    }
  }
  return violations;
}

function microToCap(value: bigint, field: string): number {
  if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${field} must be a positive safe integer amount`);
  }
  return Number(value);
}

function assertCap(value: number, field: string): number {
  if (!isPositiveSafeInt(value)) {
    throw new RangeError(`${field} must be a positive safe integer`);
  }
  return value;
}

/**
 * Map wallet SpendLimits onto the shared envelope policy. Caps are micro-units
 * held as bigint in SpendLimits; the shared schema carries safe integers, so an
 * amount outside 1..Number.MAX_SAFE_INTEGER is rejected rather than rounded.
 * Every field is checked: an envelope that would fail dirgha.spend-envelope/v1
 * throws instead of being returned.
 */
export function spendEnvelopeFromLimits(limits: SpendLimits, envelope: EnvelopeScope): SpendEnvelopePolicy {
  if (!isPositiveSafeInt(limits.chainId)) throw new RangeError('chainId must be a positive safe integer');
  if (typeof limits.token !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(limits.token)) {
    throw new RangeError('token must be a 0x-prefixed 20-byte address');
  }
  if (typeof limits.expiresAt !== 'number' || !Number.isFinite(limits.expiresAt)) {
    throw new RangeError('expiresAt must be a finite unix timestamp in seconds');
  }
  const expiresAt = new Date(limits.expiresAt * 1000).toISOString();
  if (!isRfc3339DateTime(expiresAt)) throw new RangeError('expiresAt is outside the RFC 3339 four-digit-year range');
  const policy: SpendEnvelopePolicy = {
    workspaceId: envelope.workspaceId,
    scope: envelope.scope,
    currency: { chainId: limits.chainId, token: limits.token },
    perTxCap: microToCap(limits.maxPerPaymentMicro, 'maxPerPaymentMicro'),
    dayCap: microToCap(limits.dailyLimitMicro, 'dailyLimitMicro'),
    lifetimeCap: assertCap(envelope.lifetimeCap, 'lifetimeCap'),
    cumulativeCap: assertCap(envelope.cumulativeCap, 'cumulativeCap'),
    payeeAllowlist: limits.allowlistedPayees.length > 0 ? [...limits.allowlistedPayees] : null,
    expiresAt,
  };
  const violations = spendEnvelopeViolations(policy);
  if (violations.length > 0) throw new RangeError(`spend envelope is invalid: ${violations.join('; ')}`);
  return policy;
}
