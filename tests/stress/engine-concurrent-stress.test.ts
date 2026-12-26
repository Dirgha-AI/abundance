/**
 * Concurrent-spend stress for the off-chain treasury engine, the x402 replay
 * registry and the HTTP route. Fires 50-100 concurrent intents at each cap
 * and fails if any scenario breaches a cap or leaves the ledger inconsistent.
 *
 *   npx vitest run tests/stress/engine-concurrent-stress.test.ts
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { runStress } from './engine-concurrent-stress.js';

describe('concurrent-spend stress — off-chain engine', () => {
  it('holds the per-tx, per-day and replay caps under concurrent intents', { timeout: 120_000 }, async () => {
    const output = process.env.PROOF_PACK_OUTPUT ?? resolve(process.cwd(), 'artifacts/proof-pack/engine-concurrent-stress.json');
    const { breachedScenarios, scenarios } = await runStress(output);
    expect(breachedScenarios).toEqual([]);
    const byId = (id: string) => scenarios.find((s) => s.id === id)!;
    expect(byId('S1').settled).toBe(0);
    expect(byId('S2').settled).toBe(10);
    expect(byId('S3').settled).toBe(1);
    expect(byId('S4a').settled).toBe(1);
    expect(byId('S4b').settled).toBe(3);
    expect(byId('S5').settled).toBe(10);
    expect(byId('S5').errors).toBe(0);
    expect(byId('S6').settled).toBe(10);
    expect(byId('S7').settled).toBe(10);
    expect(byId('S8').settled).toBe(3);
    expect(byId('S8').blocked).toBe(10);
    expect(byId('S8').errors).toBe(0);
  });
});
