import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { summarizeBudgetPolicy } from '../../web/src/lib/budget-policy';
import { BudgetPolicyView } from '../../web/src/views/BudgetPolicyView';
import type { AutonomousEntity, LedgerTransaction, SessionKeySummary } from '../../web/src/types';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const TUSD8 = 1_000_000;

function makeEntity(overrides: Partial<AutonomousEntity> = {}): AutonomousEntity {
  return {
    id: 'ent-budget-1',
    legalName: 'Borealis Autonomous Logistics AIC',
    charterId: 'DE-AIC-2026-0418',
    jurisdiction: 'Delaware, United States',
    sponsoringMember: 'Borealis Holdings LLC',
    windDownBeneficiary: '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
    managerAgentId: 'agt-manager',
    treasuryAddress: '0x1111111111111111111111111111111111111111',
    tusd8BalanceMicro: 4_000 * TUSD8,
    dailySpendLimitMicro: 1_000 * TUSD8,
    dailySpentMicro: 250 * TUSD8,
    perTxLimitMicro: 100 * TUSD8,
    killSwitchActive: false,
    enforceAllowlist: false,
    allowlistedPayees: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTx(overrides: Partial<LedgerTransaction> = {}): LedgerTransaction {
  return {
    id: 'tx-1',
    entityId: 'ent-budget-1',
    agentId: 'agt-1',
    agentName: 'Warehouse AMR 1',
    direction: 'outbound',
    protocol: 'x402',
    amountMicro: 40 * TUSD8,
    counterparty: 'VoltDock Station #12',
    counterpartyAddress: '0x2222222222222222222222222222222222222222',
    description: 'x402 payment to VoltDock Station #12',
    status: 'settled',
    settlementMode: 'sandbox',
    txHash: '0xabc0000000000000000000000000000000000001',
    policyChecks: [],
    timestamp: '2026-12-07T09:00:00.000Z',
    ...overrides,
  };
}

function makeKey(overrides: Partial<SessionKeySummary> = {}): SessionKeySummary {
  return {
    id: 'sk-active',
    entityId: 'ent-budget-1',
    agentId: 'Warehouse AMR 1',
    sessionSigner: '0x3333333333333333333333333333333333333333',
    role: 'robot_amr',
    maxPerTxMicro: 50 * TUSD8,
    dailyLimitMicro: 200 * TUSD8,
    dailySpentMicro: 40 * TUSD8,
    expiresAt: Date.parse('2026-12-08T12:00:00.000Z'),
    active: true,
    ...overrides,
  };
}

const LEDGER: LedgerTransaction[] = [
  makeTx({ id: 'tx-today-settled', amountMicro: 40 * TUSD8 }),
  makeTx({
    id: 'tx-today-blocked',
    amountMicro: 500 * TUSD8,
    status: 'blocked',
    description: 'x402 payment rejected: over daily cap',
    timestamp: '2026-12-07T10:00:00.000Z',
  }),
  makeTx({
    id: 'tx-yesterday',
    amountMicro: 999 * TUSD8,
    description: 'Yesterday settled spend',
    timestamp: '2026-12-06T23:00:00.000Z',
  }),
  makeTx({
    id: 'tx-other-entity',
    entityId: 'ent-other',
    amountMicro: 777 * TUSD8,
    timestamp: '2026-12-07T08:00:00.000Z',
  }),
];

const KEYS: SessionKeySummary[] = [
  makeKey(),
  makeKey({
    id: 'sk-revoked',
    agentId: 'Inspection Drone 2',
    active: false,
    expiresAt: Date.parse('2026-12-20T12:00:00.000Z'),
  }),
  makeKey({
    id: 'sk-expired',
    agentId: 'Compute Broker 3',
    expiresAt: Date.parse('2026-12-06T12:00:00.000Z'),
  }),
];

/** Collapse SSR markup to comparable text (drops tags and React separators). */
function renderText(entity: AutonomousEntity, ledger: LedgerTransaction[] = LEDGER): string {
  const html = renderToStaticMarkup(
    React.createElement(BudgetPolicyView, {
      entity,
      ledger,
      sessionKeys: KEYS,
      now: NOW,
      onNavigate: () => undefined,
    })
  );
  return html
    .replace(/<!--.*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

describe('BudgetPolicyView', () => {
  it('shows the active policy, remaining headroom and session-key states', () => {
    const entity = makeEntity();
    const summary = summarizeBudgetPolicy(entity, LEDGER, KEYS, NOW);
    expect(summary.status).toBe('active');
    expect(summary.hasPolicy).toBe(true);
    expect(summary.remainingMicro).toBe(750 * TUSD8);
    expect(summary.ledger.settledSpendTodayMicro).toBe(40 * TUSD8);
    expect(summary.ledger.blockedTodayCount).toBe(1);
    expect(summary.ledger.todayCount).toBe(2);
    expect(summary.activeSessionKeyCount).toBe(1);
    expect(summary.sessionKeys.map((row) => row.state)).toEqual(['active', 'revoked', 'expired']);

    const text = renderText(entity);
    expect(text).toContain('Policy active');
    expect(text).toContain('1,000.00 tUSD8');
    expect(text).toContain('100.00 tUSD8');
    expect(text).toContain('750.00 tUSD8');
    expect(text).toContain('40.00 tUSD8');
    expect(text).toContain('Active');
    expect(text).toContain('Revoked');
    expect(text).toContain('Expired');
    expect(text).toContain('Revoke');
  });

  it('fails closed when no policy is configured', () => {
    const entity = makeEntity({ dailySpendLimitMicro: 0, perTxLimitMicro: 0, dailySpentMicro: 0 });
    const summary = summarizeBudgetPolicy(entity, LEDGER, KEYS, NOW);
    expect(summary.status).toBe('no-policy');
    expect(summary.hasPolicy).toBe(false);
    expect(summary.remainingMicro).toBe(0);

    const text = renderText(entity);
    expect(text).toContain('No budget policy configured');
    expect(text).toContain('Fail-closed: autonomous spend is blocked');
    expect(text).toContain('never treated as unlimited spend');
    expect(text).toContain('Not configured');
    expect(text).not.toContain('Policy active');
    expect(text).toContain('Configure caps in Entity & Charter');
  });

  it('treats a missing per-transaction cap as no policy even with a daily cap', () => {
    const summary = summarizeBudgetPolicy(
      makeEntity({ perTxLimitMicro: 0 }),
      LEDGER,
      KEYS,
      NOW
    );
    expect(summary.status).toBe('no-policy');
  });

  it('shows the cap-exceeded state with zero remaining headroom', () => {
    const entity = makeEntity({ dailySpentMicro: 1_200 * TUSD8 });
    const summary = summarizeBudgetPolicy(entity, LEDGER, KEYS, NOW);
    expect(summary.status).toBe('cap-exceeded');
    expect(summary.isCapExceeded).toBe(true);
    expect(summary.remainingMicro).toBe(0);
    expect(summary.dailyBarPct).toBe(100);
    expect(summary.dailyPct).toBeGreaterThan(100);

    const text = renderText(entity);
    expect(text).toContain('Daily cap exceeded');
    expect(text).toContain('1,200.00 tUSD8');
    expect(text).toContain('0.00 tUSD8');
    expect(text).toContain('Further autonomous spend is blocked');
    expect(text).not.toContain('Policy active');
  });
});
