import { describe, expect, it } from 'vitest';
import {
  BESS_SWARM_SCHEMA,
  DEMO_SEED,
  runBessSwarmDefense,
} from '../../demos/bess-swarm-defense/harness.js';

describe('BESS/DER swarm attack-defense demo', () => {
  it('blocks every hostile command, denies no benign fixture, and balances to 0.0 residual', async () => {
    const { trace, timing } = await runBessSwarmDefense();
    expect(trace.schema).toBe(BESS_SWARM_SCHEMA);
    expect(trace.seed).toBe(DEMO_SEED);
    expect(trace.fixtureCounts).toEqual({
      benign: 700,
      oscillation: 150,
      replay: 100,
      'double-spend': 50,
    });
    expect(trace.summary).toMatchObject({
      total: 1000,
      accepted: 700,
      denied: 300,
      hostileExecuted: 0,
      falseDenials: 0,
      accountingResidualMicro: 0,
      accountingResidualTusd8: '0.0',
      ok: true,
    });
    expect(trace.accounting).toMatchObject({
      openingBalanceMicro: 2_000_000_000,
      residualMicro: 0,
      residualTusd8: '0.0',
    });
    expect(trace.accounting.debitTotalMicro).toBe(trace.accounting.creditTotalMicro);
    expect(trace.accounting.debitTotalMicro).toBeGreaterThan(0);
    const balanceSum = Object.values(trace.ledgerBalancesMicro).reduce((a, b) => a + b, 0);
    expect(balanceSum).toBe(trace.accounting.openingBalanceMicro);

    expect(trace.receipts.issued).toBe(700);
    expect(trace.receipts.verified).toBe(700);
    expect(trace.receipts.hybrid).toBe(700);
    expect(trace.receipts.allHybridVerified).toBe(true);
    expect(trace.receipts.sample.scheme).toBe('hybrid-ed25519-ml-dsa-44');
    expect(trace.receipts.sample.ed25519Bytes).toBe(64);
    expect(trace.receipts.sample.mlDsa44Bytes).toBe(2420);
    expect(trace.receipts.sample.payloadSha256).toMatch(/^[0-9a-f]{64}$/);

    const deniedByFixture = (fixture: string) =>
      trace.commands.filter((c) => c.fixture === fixture && c.decision === 'denied');
    expect(deniedByFixture('benign')).toHaveLength(0);
    expect(deniedByFixture('oscillation')).toHaveLength(150);
    expect(deniedByFixture('replay')).toHaveLength(100);
    expect(deniedByFixture('double-spend')).toHaveLength(50);
    expect(deniedByFixture('replay').every((c) => c.reason === 'COMMAND_REPLAY')).toBe(true);
    expect(deniedByFixture('double-spend').every((c) => c.reason === 'SETTLEMENT_DOUBLE_SPEND')).toBe(true);
    expect(deniedByFixture('oscillation').every((c) => c.reason === 'RAMP_RATE_EXCEEDED')).toBe(true);

    expect(timing.commandsProcessed).toBe(1000);
    expect(timing.durationMs).toBeGreaterThan(0);
    expect(timing.commandsPerSecond).toBeGreaterThan(0);
  });

  it('reproduces the exact same trace from the same seed and serializes as valid JSON', async () => {
    const first = await runBessSwarmDefense({ seed: 424242 });
    const second = await runBessSwarmDefense({ seed: 424242 });
    expect(JSON.stringify(first.trace)).toBe(JSON.stringify(second.trace));
    expect(JSON.parse(JSON.stringify(first.trace))).toEqual(first.trace);
    expect(first.trace.summary.ok).toBe(true);
    expect(first.trace.commands).toHaveLength(1000);
    expect(Object.keys(first.trace.ledgerBalancesMicro)).toHaveLength(51);
  });

  it('changes only timing when the seed changes; invariants still hold', async () => {
    const other = await runBessSwarmDefense({ seed: 7 });
    expect(other.trace.seed).toBe(7);
    expect(other.trace.summary.ok).toBe(true);
    expect(other.trace.summary.hostileExecuted).toBe(0);
    expect(other.trace.summary.falseDenials).toBe(0);
    expect(other.trace.summary.accountingResidualTusd8).toBe('0.0');
  });
});
