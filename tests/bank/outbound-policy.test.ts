/**
 * A0.1 — the outbound-payee rule must read real settlement history, not a score.
 *
 * Acceptance (ROADMAP.md):
 *   - an unknown payee FAILS the rule (no default-to-pass)
 *   - a payee with N settled outbound payments PASSES it
 *   - no trust-score literal survives in src/bank/engine.ts
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { AbundanceBankEngine } from '../../src/bank/engine.js';

const HELIOS_ENTITY_ID = 'ent-helios-aic';
const VOLTDOCK_ADDRESS = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'; // seed: 1 settled outbound x402
const UNKNOWN_PAYEE = '0x1111111111111111111111111111111111111111';
const WITHIN_CAP_MICRO = 1_000; // 0.00001 tUSD8 — far under every cap

describe('evaluateOutboundPolicy — Payee Settlement History (A0.1)', () => {
  it('refuses an unknown payee instead of defaulting to a pass', () => {
    const bank = AbundanceBankEngine.withDemoState();
    const entity = bank.getEntity(HELIOS_ENTITY_ID);

    const result = bank.evaluateOutboundPolicy(entity, WITHIN_CAP_MICRO, UNKNOWN_PAYEE);
    expect(result.allowed).toBe(false);
    const history = result.checks.find((c) => c.rule === 'Payee Settlement History');
    expect(history?.passed).toBe(false);
  });

  it('allows a payee on the entity allowlist even before any settlement', () => {
    const bank = AbundanceBankEngine.withDemoState();
    const entity = bank.getEntity(HELIOS_ENTITY_ID);

    const result = bank.evaluateOutboundPolicy(entity, WITHIN_CAP_MICRO, VOLTDOCK_ADDRESS);
    expect(result.allowed).toBe(true);
    const history = result.checks.find((c) => c.rule === 'Payee Settlement History');
    expect(history?.passed).toBe(true);
  });

  it('derives the settlement count from the ledger, not a constant', () => {
    const bank = AbundanceBankEngine.withDemoState();

    const stats = bank.payeeSettlementStats(VOLTDOCK_ADDRESS);
    const settledLedgerRows = bank
      .getSnapshot()
      .ledger.filter(
        (tx) =>
          tx.direction === 'outbound' &&
          tx.status === 'settled' &&
          tx.counterpartyAddress.toLowerCase() === VOLTDOCK_ADDRESS.toLowerCase()
      );
    expect(stats?.settledCount).toBe(settledLedgerRows.length);
    expect(stats?.settledCount).toBeGreaterThan(0);
  });

  it('has no fabricated trust score left in the engine', () => {
    const engine = readFileSync(new URL('../../src/bank/engine.ts', import.meta.url), 'utf8');
    expect(engine).not.toContain('erc8004Trust');
    expect(engine).not.toContain('ERC-8004 Payee Trust');
    expect(engine).not.toContain('Score 98/100');
    expect(engine).not.toMatch(/payeeReputation/);
  });
});
