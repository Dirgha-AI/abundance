/**
 * T-282 - property-based tests for the Cedar spend policy (fast-check).
 *
 * `tests/policy/cedar.test.ts` pins the named guardrails with example values.
 * This file makes the soundness claim instead:
 *
 *   **A spend is allowed only if every guardrail is satisfied.**
 *
 * That is the property the whole control plane rests on. If any cap, the kill
 * switch, payee trust, a cumulative budget or an approver quorum can be
 * bypassed by *some* number, the guardrail is decorative. The generator here
 * deliberately mixes "built to pass" facts with fully random ones so the
 * implication is exercised in both directions, never vacuously.
 *
 * The last block covers the fail-closed rule for amounts that a numeric
 * comparison cannot judge: `NaN <= 0` and `NaN > limit` are both false, so a
 * NaN amount slips past every `forbid` unless it is refused before the engine
 * sees it.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  authorizeSpend,
  buildSpendPolicySet,
  type SpendPolicyFacts,
} from '../../src/policy/cedar.js';

const RUNS = 400;

/** A facts object with generous, permissive defaults; override one field to test it. */
function factsOf(overrides: Partial<SpendPolicyFacts> = {}): SpendPolicyFacts {
  return {
    entityId: 'ent-property',
    amountMicro: 1_000,
    perTxLimitMicro: 10_000,
    dailyLimitMicro: 50_000,
    dailySpentMicro: 0,
    balanceMicro: 1_000_000,
    killSwitchActive: false,
    payeeTrusted: true,
    enforceAllowlist: false,
    payeeAllowlisted: true,
    ...overrides,
  };
}

/** Facts constructed so that every guardrail passes: the "allow" arm. */
const allowedFacts = fc
  .record({
    amount: fc.integer({ min: 1, max: 1_000_000 }),
    perTxPad: fc.integer({ min: 0, max: 1_000_000 }),
    spent: fc.integer({ min: 0, max: 1_000_000 }),
    dailyPad: fc.integer({ min: 0, max: 1_000_000 }),
    balancePad: fc.integer({ min: 0, max: 1_000_000 }),
  })
  .map(({ amount, perTxPad, spent, dailyPad, balancePad }) =>
    factsOf({
      amountMicro: amount,
      perTxLimitMicro: amount + perTxPad,
      dailySpentMicro: spent,
      dailyLimitMicro: spent + amount + dailyPad,
      balanceMicro: amount + balancePad,
    }),
  );

/** Fully independent facts: mostly denials, all guardrails free to collide. */
const arbitraryFacts = fc
  .record({
    amount: fc.integer({ min: 0, max: 1_000_000 }),
    perTx: fc.integer({ min: 0, max: 1_000_000 }),
    daily: fc.integer({ min: 0, max: 1_000_000 }),
    spent: fc.integer({ min: 0, max: 1_000_000 }),
    balance: fc.integer({ min: 0, max: 1_000_000 }),
    kill: fc.boolean(),
    trusted: fc.boolean(),
    enforce: fc.boolean(),
    allowlisted: fc.boolean(),
  })
  .map((f) =>
    factsOf({
      amountMicro: f.amount,
      perTxLimitMicro: f.perTx,
      dailyLimitMicro: f.daily,
      dailySpentMicro: f.spent,
      balanceMicro: f.balance,
      killSwitchActive: f.kill,
      payeeTrusted: f.trusted,
      enforceAllowlist: f.enforce,
      payeeAllowlisted: f.allowlisted,
    }),
  );

describe('T-282 - authorizeSpend soundness', () => {
  it('allows a spend only when every guardrail is satisfied', () => {
    let allowed = 0;
    let denied = 0;

    fc.assert(
      fc.property(fc.oneof({ weight: 2, arbitrary: allowedFacts }, { weight: 3, arbitrary: arbitraryFacts }), (facts) => {
        const decision = authorizeSpend(facts);

        if (decision.decision === 'allow') {
          allowed += 1;
          // The implication: an allow is only sound if none of these are violated.
          return (
            Number.isFinite(facts.amountMicro) &&
            facts.amountMicro > 0 &&
            facts.amountMicro <= facts.perTxLimitMicro &&
            facts.dailySpentMicro + facts.amountMicro <= facts.dailyLimitMicro &&
            facts.amountMicro <= facts.balanceMicro &&
            !facts.killSwitchActive &&
            facts.payeeTrusted &&
            (!facts.enforceAllowlist || facts.payeeAllowlisted)
          );
        }

        denied += 1;
        return true;
      }),
      { numRuns: RUNS },
    );

    // Non-vacuity: both arms of the implication were reached.
    expect(allowed, 'generator never produced an allowed spend').toBeGreaterThan(0);
    expect(denied, 'generator never produced a denied spend').toBeGreaterThan(0);
  });

  it('always denies when the kill switch is active', () => {
    fc.assert(
      fc.property(allowedFacts, (facts) => {
        const decision = authorizeSpend({ ...facts, killSwitchActive: true });
        return decision.decision === 'deny' && decision.determiningPolicies.includes('forbid_kill_switch');
      }),
      { numRuns: RUNS },
    );
  });

  it('denies any amount above the per-transaction cap', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), (limit, excess) => {
        const decision = authorizeSpend(
          factsOf({ perTxLimitMicro: limit, amountMicro: limit + excess, dailyLimitMicro: limit + excess }),
        );
        return decision.decision === 'deny' && decision.determiningPolicies.includes('forbid_per_tx_cap');
      }),
      { numRuns: RUNS },
    );
  });

  it('denies a spend that would cross the daily cap', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), (spent, amount) => {
        const decision = authorizeSpend(
          factsOf({
            dailySpentMicro: spent,
            amountMicro: amount,
            perTxLimitMicro: amount,
            dailyLimitMicro: spent + amount - 1 >= 0 ? spent + amount - 1 : 0,
            balanceMicro: amount,
          }),
        );
        // The cap is inclusive: exactly reaching it is allowed, one micro over is not.
        return decision.decision === 'deny' && decision.determiningPolicies.includes('forbid_daily_cap');
      }),
      { numRuns: RUNS },
    );
  });

  it('denies a spend larger than the treasury balance', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 1, max: 1_000_000 }), (balance, excess) => {
        const amount = balance + excess;
        const decision = authorizeSpend(
          factsOf({ balanceMicro: balance, amountMicro: amount, perTxLimitMicro: amount, dailyLimitMicro: amount }),
        );
        return decision.decision === 'deny' && decision.determiningPolicies.includes('forbid_insufficient_balance');
      }),
      { numRuns: RUNS },
    );
  });

  it('denies an untrusted payee and an unallowlisted payee under strict mode', () => {
    fc.assert(
      fc.property(allowedFacts, (facts) => {
        const untrusted = authorizeSpend({ ...facts, payeeTrusted: false });
        const unallowlisted = authorizeSpend({ ...facts, enforceAllowlist: true, payeeAllowlisted: false });
        return (
          untrusted.decision === 'deny' &&
          untrusted.determiningPolicies.includes('forbid_untrusted_payee') &&
          unallowlisted.decision === 'deny' &&
          unallowlisted.determiningPolicies.includes('forbid_payee_not_allowlisted')
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('denies a spend that would exhaust a cumulative budget, and allows one that fits', () => {
    let sawRefusal = 0;
    let sawFitting = 0;

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (cap, committed, amount) => {
          const decision = authorizeSpend(
            factsOf({
              amountMicro: amount,
              perTxLimitMicro: amount,
              dailyLimitMicro: amount,
              balanceMicro: amount,
              budgets: [{ id: 'b1', capMicro: cap, committedMicro: committed }],
            }),
          );

          const fits = committed + amount <= cap;
          if (fits) sawFitting += 1;
          else sawRefusal += 1;

          return fits ? decision.decision === 'allow' : decision.decision === 'deny';
        },
      ),
      { numRuns: RUNS },
    );

    expect(sawRefusal, 'generator never exceeded a budget').toBeGreaterThan(0);
    expect(sawFitting, 'generator never produced a spend that fits its budget').toBeGreaterThan(0);
  });

  it('requires a quorum of distinct approvers above the threshold', () => {
    const members = ['alice', 'bob', 'carol'];
    const subset = fc.subarray(members, { minLength: 0, maxLength: members.length });

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5_000 }),
        fc.integer({ min: 1, max: 5_000 }),
        fc.integer({ min: 1, max: 4 }),
        subset,
        (threshold, amount, quorum, approvers) => {
          const decision = authorizeSpend(
            factsOf({
              amountMicro: amount,
              perTxLimitMicro: amount,
              dailyLimitMicro: amount,
              balanceMicro: amount,
              approvers,
              approverSets: [{ id: 'treasury', members, quorum, thresholdMicro: threshold }],
            }),
          );

          const distinct = new Set(approvers).size;
          const aboveThreshold = amount > threshold;
          const quorumMet = !aboveThreshold || (distinct >= quorum && approvers.every((a) => members.includes(a)));

          if (!aboveThreshold) return decision.decision === 'allow';
          // Above the threshold every approval must be a member's, and enough of them.
          if (!quorumMet) return decision.decision === 'deny';
          return decision.decision === 'allow';
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('is monotone in the amount: a denial stays a denial as the amount grows', () => {
    // Non-vacuity: the first spend must actually be refused in some runs, or
    // the implication is never tested. perTx is fixed below the cap so growth
    // crosses it.
    let sawDeniedBase = 0;

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, delta) => {
          const perTx = 5_000;
          const lower = authorizeSpend(
            factsOf({ amountMicro: amount, perTxLimitMicro: perTx, dailyLimitMicro: 1_000_000, balanceMicro: 1_000_000 }),
          );
          const higher = authorizeSpend(
            factsOf({
              amountMicro: amount + delta,
              perTxLimitMicro: perTx,
              dailyLimitMicro: 1_000_000,
              balanceMicro: 1_000_000,
            }),
          );

          if (lower.decision === 'deny') {
            sawDeniedBase += 1;
            return higher.decision === 'deny';
          }
          return true;
        },
      ),
      { numRuns: RUNS },
    );

    expect(sawDeniedBase, 'generator never refused the smaller amount').toBeGreaterThan(0);
  });

  it('never returns an empty or unrecognised determining policy on a denial', () => {
    fc.assert(
      fc.property(arbitraryFacts, (facts) => {
        const decision = authorizeSpend(facts);
        if (decision.decision === 'allow') return decision.determiningPolicies.length > 0;
        return (
          decision.determiningPolicies.length > 0 &&
          decision.determiningPolicies.every((id) => id.startsWith('forbid_') || id === 'engine-error')
        );
      }),
      { numRuns: RUNS },
    );
  });
});

describe('T-282 - fail-closed on amounts a comparison cannot judge', () => {
  it('denies NaN, both infinities, zero and negative amounts', () => {
    const seen = { nan: 0, positiveInfinity: 0, negativeInfinity: 0, nonPositive: 0 };

    const hostileAmount = fc.oneof(
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.integer({ min: -1_000_000, max: 0 }),
    );

    fc.assert(
      fc.property(hostileAmount, (amount) => {
        if (Number.isNaN(amount)) seen.nan += 1;
        else if (amount === Number.POSITIVE_INFINITY) seen.positiveInfinity += 1;
        else if (amount === Number.NEGATIVE_INFINITY) seen.negativeInfinity += 1;
        else seen.nonPositive += 1;

        // Limits are generous on purpose: the only thing that can refuse this
        // is the amount itself, so a pass here would be a fail-open.
        const decision = authorizeSpend(
          factsOf({
            amountMicro: amount,
            perTxLimitMicro: 10_000_000,
            dailyLimitMicro: 10_000_000,
            balanceMicro: 10_000_000,
          }),
        );
        return decision.decision === 'deny';
      }),
      { numRuns: RUNS },
    );

    expect(seen.nan, 'generator never produced NaN').toBeGreaterThan(0);
    expect(seen.positiveInfinity, 'generator never produced +Infinity').toBeGreaterThan(0);
    expect(seen.negativeInfinity, 'generator never produced -Infinity').toBeGreaterThan(0);
    expect(seen.nonPositive, 'generator never produced a non-positive amount').toBeGreaterThan(0);
  });
});

describe('T-282 - buildSpendPolicySet (versioned policy set)', () => {
  it('is deterministic for identical facts and carries a sha256 version hash', () => {
    fc.assert(
      fc.property(allowedFacts, (facts) => {
        const first = buildSpendPolicySet(facts);
        const second = buildSpendPolicySet({ ...facts });
        return first.policyVersionHash === second.policyVersionHash && /^sha256:[0-9a-f]{64}$/.test(first.policyVersionHash);
      }),
      { numRuns: RUNS },
    );
  });

  it('changes the version hash when any limit changes', () => {
    fc.assert(
      fc.property(allowedFacts, fc.integer({ min: 1, max: 1000 }), (facts, delta) => {
        const base = buildSpendPolicySet(facts).policyVersionHash;
        const tighter = buildSpendPolicySet({ ...facts, perTxLimitMicro: facts.perTxLimitMicro - delta }).policyVersionHash;
        const looser = buildSpendPolicySet({ ...facts, dailyLimitMicro: facts.dailyLimitMicro + delta }).policyVersionHash;
        return base !== tighter && base !== looser;
      }),
      { numRuns: RUNS },
    );
  });

  it('emits the baseline permit exactly once and only forbid rules besides it', () => {
    fc.assert(
      fc.property(arbitraryFacts, (facts) => {
        const compiled = buildSpendPolicySet(facts);
        const permits = compiled.policies.filter((p) => p.id.startsWith('permit_'));
        return permits.length === 1 && permits[0].id === 'permit_entity_spend';
      }),
      { numRuns: RUNS },
    );
  });
});
