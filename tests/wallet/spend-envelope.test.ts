/**
 * dirgha.spend-envelope/v1 — the shared envelope on the Abundance side.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SpendLimits } from '../../src/wallet/agent-wallet.js';
import {
  SPEND_ENVELOPE_SCHEMA_FILE,
  SPEND_ENVELOPE_SCHEMA_ID,
  spendEnvelopeFromLimits,
  spendEnvelopeViolations,
} from '../../src/wallet/spend-envelope.js';

const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
const PAYEE = '0x0000000000000000000000000000000000000001' as const;

const LIMITS: SpendLimits = {
  chainId: 8453,
  token: TOKEN,
  maxPerPaymentMicro: 1_000_000n,
  dailyLimitMicro: 5_000_000n,
  allowlistedPayees: [PAYEE],
  expiresAt: 1_800_000_000,
};

const SCOPE = {
  workspaceId: 'ws-1',
  scope: { kind: 'entity', id: 'ent-1' },
  lifetimeCap: 20_000_000,
  cumulativeCap: 20_000_000,
};

describe('dirgha.spend-envelope/v1 (abundance)', () => {
  it('vendors the schema file and names the same schema id', () => {
    const schema = JSON.parse(readFileSync(join(process.cwd(), SPEND_ENVELOPE_SCHEMA_FILE), 'utf8'));
    expect(SPEND_ENVELOPE_SCHEMA_ID).toBe('dirgha.spend-envelope/v1');
    expect(schema.title).toContain('dirgha.spend-envelope/v1');
    expect(schema.required).toEqual([
      'workspaceId',
      'scope',
      'currency',
      'perTxCap',
      'dayCap',
      'lifetimeCap',
      'cumulativeCap',
      'payeeAllowlist',
      'expiresAt',
    ]);
  });

  it('maps SpendLimits onto a valid envelope', () => {
    const envelope = spendEnvelopeFromLimits(LIMITS, SCOPE);
    expect(envelope.currency).toEqual({ chainId: 8453, token: TOKEN });
    expect(envelope.perTxCap).toBe(1_000_000);
    expect(envelope.dayCap).toBe(5_000_000);
    expect(envelope.payeeAllowlist).toEqual([PAYEE]);
    expect(envelope.expiresAt).toBe(new Date(1_800_000_000 * 1000).toISOString());
    expect(spendEnvelopeViolations(envelope)).toEqual([]);
  });

  it('fails closed on a zero or oversized cap in either SpendLimits or the scope', () => {
    expect(() => spendEnvelopeFromLimits({ ...LIMITS, maxPerPaymentMicro: 0n }, SCOPE)).toThrow(RangeError);
    expect(() =>
      spendEnvelopeFromLimits({ ...LIMITS, dailyLimitMicro: BigInt(Number.MAX_SAFE_INTEGER) + 1n }, SCOPE),
    ).toThrow(RangeError);
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(() => spendEnvelopeFromLimits(LIMITS, { ...SCOPE, lifetimeCap: bad })).toThrow(RangeError);
      expect(() => spendEnvelopeFromLimits(LIMITS, { ...SCOPE, cumulativeCap: bad })).toThrow(RangeError);
    }
    expect(() => spendEnvelopeFromLimits({ ...LIMITS, chainId: 0 }, SCOPE)).toThrow(RangeError);
    expect(() => spendEnvelopeFromLimits({ ...LIMITS, token: '0x1234' }, SCOPE)).toThrow(RangeError);
    expect(() => spendEnvelopeFromLimits({ ...LIMITS, expiresAt: Number.NaN }, SCOPE)).toThrow(RangeError);
    const empty = spendEnvelopeFromLimits({ ...LIMITS, allowlistedPayees: [] }, SCOPE);
    expect(empty.payeeAllowlist).toBeNull();
    expect(spendEnvelopeViolations(empty)).toEqual([]);
  });

  it('rejects an envelope with a non-integer cap or a bad currency or expiry', () => {
    const envelope = spendEnvelopeFromLimits(LIMITS, SCOPE);
    expect(spendEnvelopeViolations({ ...envelope, perTxCap: 1.5 })).toContain('perTxCap must be a positive safe integer');
    expect(spendEnvelopeViolations({ ...envelope, currency: { chainId: 0, token: TOKEN } })).toContain(
      'currency must be one of usd_cents|micro_usdc|sats or {chainId, token}',
    );
    expect(spendEnvelopeViolations({ ...envelope, currency: 'eur_cents' })).toContain(
      'currency must be one of usd_cents|micro_usdc|sats or {chainId, token}',
    );
    for (const bad of ['never', '2027-06-01', '2027-02-30T00:00:00Z']) {
      expect(spendEnvelopeViolations({ ...envelope, expiresAt: bad })).toContain(
        'expiresAt must be null or an ISO date-time string',
      );
    }
    expect(spendEnvelopeViolations({ ...envelope, expiresAt: '2027-06-01T00:00:00+05:30' })).toEqual([]);
  });
});
