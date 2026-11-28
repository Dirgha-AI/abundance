/**
 * A3.3 — demo fixtures are opt-in, and production refuses them.
 *
 * The UI must render empty states on a real deployment: an engine built without
 * `seedDemo` has no entities, no listings, and nothing to pretend about. Asking
 * for the fixtures with `NODE_ENV=production` is a boot error, not a warning.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AbundanceBankEngine } from '../../src/bank/engine.js';

const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe('A3.3 demo fixtures', () => {
  it('starts empty when the caller does not ask for the fixtures', () => {
    const bank = new AbundanceBankEngine();
    expect(bank.getSnapshot().entities).toHaveLength(0);
    expect(bank.getSnapshot().listings).toHaveLength(0);
    expect(bank.getSnapshot().ledger ?? []).toHaveLength(0);
  });

  it('still offers the fixtures explicitly, for tests and --seed-demo', () => {
    const bank = AbundanceBankEngine.withDemoState();
    expect(bank.getSnapshot().entities.length).toBeGreaterThan(0);
  });

  it('refuses to seed under NODE_ENV=production', () => {
    process.env.NODE_ENV = 'production';
    expect(
      () => new AbundanceBankEngine(undefined, undefined, undefined, undefined, { seedDemo: true })
    ).toThrow(/Refusing to seed demo data/);
    expect(new AbundanceBankEngine().getSnapshot().entities).toHaveLength(0);
  });
});
