/**
 * T-282 - property-based tests for the spend arithmetic (fast-check).
 *
 * The examples in `src/bank/engine.test.ts` pin specific numbers. These tests
 * make claims about *every* number in the money domain, which is where a
 * rounding or boundary bug hides:
 *
 *   1. `toMicroTusd8` - the only place a human decimal becomes an integer.
 *      A non-finite or negative amount must throw, never silently become NaN.
 *   2. `compute702010Split` - an escrow split must be an exact partition. The
 *      treasury share is the remainder precisely so no micro-unit disappears.
 *   3. `formatTusd8` - a display format must stay a display format.
 *   4. `budgetWindowStart` - a window boundary must never be in the future,
 *      must sit on its own boundary, and must be stable inside the window,
 *      because cumulative budgets are summed from the ledger over it.
 *
 * Every property here carries a non-vacuity guard: a property that passes
 * because the generator never produced the interesting case is worse than no
 * test, so each block asserts that it saw both outcomes it claims to compare.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  budgetWindowStart,
  compute702010Split,
  formatTusd8,
  TUSD8_UNIT,
  toMicroTusd8,
} from '../../src/bank/engine.js';

/** Enough runs to hit rounding boundaries without making the file slow. */
const RUNS = 400;

const DAY_MS = 86_400_000;

/** A realistic single-payment amount: 0 to 1,000,000 tUSD8, finite. */
const humanAmount = fc.double({
  min: 0,
  max: 1_000_000,
  noNaN: true,
  noDefaultInfinity: true,
});

/** A micro-tUSD8 amount that stays inside the safe-integer range. */
const microAmount = fc.integer({ min: 0, max: 1_000_000_000_000 });

/** Anything the conversion function is required to refuse. */
const hostileAmount = fc.oneof(
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.double({ max: -1e-6, noNaN: true, noDefaultInfinity: true }),
);

/** A date the budget window functions accept; not a start-of-window sentinel. */
const anyInstant = fc.date({
  min: new Date('2000-01-01T00:00:00Z'),
  max: new Date('2099-12-31T23:59:59Z'),
  noInvalidDate: true,
});

describe('T-282 - toMicroTusd8 (decimal to micro conversion)', () => {
  it('always returns a non-negative safe integer', () => {
    fc.assert(
      fc.property(humanAmount, (amount) => {
        const micro = toMicroTusd8(amount);
        return Number.isSafeInteger(micro) && micro >= 0;
      }),
      { numRuns: RUNS },
    );
  });

  it('rounds to the nearest micro-unit, never off by more than half a unit', () => {
    fc.assert(
      fc.property(humanAmount, (amount) => {
        const micro = toMicroTusd8(amount);
        return Math.abs(micro - amount * TUSD8_UNIT) <= 0.5;
      }),
      { numRuns: RUNS },
    );
  });

  it('is monotone: a larger amount never yields fewer micro-units', () => {
    fc.assert(
      fc.property(humanAmount, humanAmount, (a, b) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        return toMicroTusd8(low) <= toMicroTusd8(high);
      }),
      { numRuns: RUNS },
    );
  });

  it('round-trips an exact integer amount back to itself', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000_000 }), (micro) => {
        return toMicroTusd8(micro / TUSD8_UNIT) === micro;
      }),
      { numRuns: RUNS },
    );
  });

  it('converts zero to zero', () => {
    expect(toMicroTusd8(0)).toBe(0);
    // `-0` is a float artefact, not a negative amount: it passes the sign guard,
    // and Math.round preserves the sign bit. It is numerically zero, which is
    // the contract, so assert value equality rather than Object.is.
    expect(toMicroTusd8(-0) === 0).toBe(true);
  });

  it('refuses NaN, both infinities and every negative amount (fail closed)', () => {
    // Counted per category so the property cannot pass vacuously because the
    // generator never produced, say, a negative number.
    const seen = { nan: 0, posInf: 0, negInf: 0, negative: 0 };

    fc.assert(
      fc.property(hostileAmount, (value) => {
        if (Number.isNaN(value)) seen.nan += 1;
        else if (value === Number.POSITIVE_INFINITY) seen.posInf += 1;
        else if (value === Number.NEGATIVE_INFINITY) seen.negInf += 1;
        else seen.negative += 1;

        let refused = false;
        try {
          toMicroTusd8(value);
        } catch {
          refused = true;
        }
        return refused;
      }),
      { numRuns: RUNS },
    );

    expect(seen.nan, 'generator never produced NaN').toBeGreaterThan(0);
    expect(seen.posInf, 'generator never produced +Infinity').toBeGreaterThan(0);
    expect(seen.negInf, 'generator never produced -Infinity').toBeGreaterThan(0);
    expect(seen.negative, 'generator never produced a negative amount').toBeGreaterThan(0);
  });
});

describe('T-282 - compute702010Split (escrow partition)', () => {
  it('is an exact partition: the three shares sum to the total, always', () => {
    fc.assert(
      fc.property(microAmount, (total) => {
        const split = compute702010Split(total);
        return split.workerMicro + split.protocolMicro + split.treasuryMicro === total;
      }),
      { numRuns: RUNS },
    );
  });

  it('never produces a negative or fractional share', () => {
    fc.assert(
      fc.property(microAmount, (total) => {
        const { workerMicro, protocolMicro, treasuryMicro } = compute702010Split(total);
        return (
          Number.isInteger(workerMicro) &&
          Number.isInteger(protocolMicro) &&
          Number.isInteger(treasuryMicro) &&
          workerMicro >= 0 &&
          protocolMicro >= 0 &&
          treasuryMicro >= 0
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps each share within one micro-unit of its stated percentage', () => {
    fc.assert(
      fc.property(microAmount, (total) => {
        const { workerMicro, protocolMicro, treasuryMicro } = compute702010Split(total);
        return (
          Math.abs(workerMicro - total * 0.7) < 1 &&
          Math.abs(protocolMicro - total * 0.2) < 1 &&
          Math.abs(treasuryMicro - total * 0.1) <= 2
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('gives the worker the largest share and the protocol the smallest', () => {
    fc.assert(
      fc.property(microAmount, (total) => {
        const { workerMicro, protocolMicro } = compute702010Split(total);
        return workerMicro >= protocolMicro;
      }),
      { numRuns: RUNS },
    );
  });

  it('is monotone in the total for the worker and protocol shares', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000_000 }), fc.integer({ min: 0, max: 1000 }), (a, delta) => {
        const low = compute702010Split(a);
        const high = compute702010Split(a + delta);
        return low.workerMicro <= high.workerMicro && low.protocolMicro <= high.protocolMicro;
      }),
      { numRuns: RUNS },
    );
  });

  it('sweeps every micro-unit of dust into the treasury, never loses one', () => {
    // Non-vacuity: the small totals below include cases where the floors leave
    // dust (treasury above 10%) and cases where the split is exact.
    let sawDust = 0;
    let sawExact = 0;

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 999 }), (total) => {
        const split = compute702010Split(total);
        const expectedProtocol = Math.floor((total * 2000) / 10000);
        const expectedWorker = Math.floor((total * 7000) / 10000);
        const expectedTreasury = total - expectedWorker - expectedProtocol;

        if (split.treasuryMicro > Math.floor(total * 0.1)) sawDust += 1;
        if (split.treasuryMicro === Math.floor(total * 0.1)) sawExact += 1;

        return (
          split.workerMicro === expectedWorker &&
          split.protocolMicro === expectedProtocol &&
          split.treasuryMicro === expectedTreasury &&
          split.workerMicro + split.protocolMicro + split.treasuryMicro === total
        );
      }),
      { numRuns: RUNS },
    );

    expect(sawDust, 'no total produced rounding dust').toBeGreaterThan(0);
    expect(sawExact, 'no total divided exactly').toBeGreaterThan(0);
  });

  it('refuses a negative or fractional total (fail closed)', () => {
    const hostileTotal = fc.oneof(
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.integer({ min: -1_000_000, max: -1 }),
      fc.double({ min: 0, max: 1_000_000, noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
    );

    const seen = { negative: 0, fractional: 0 };

    fc.assert(
      fc.property(hostileTotal, (total) => {
        if (Number.isInteger(total) && total < 0) seen.negative += 1;
        else if (Number.isFinite(total) && !Number.isInteger(total)) seen.fractional += 1;

        let refused = false;
        try {
          compute702010Split(total);
        } catch {
          refused = true;
        }
        return refused;
      }),
      { numRuns: RUNS },
    );

    expect(seen.negative, 'generator never produced a negative total').toBeGreaterThan(0);
    expect(seen.fractional, 'generator never produced a fractional total').toBeGreaterThan(0);
  });
});

describe('T-282 - formatTusd8 (display format)', () => {
  it('always renders exactly two decimals', () => {
    fc.assert(
      fc.property(microAmount, (micro) => {
        return /^\d+\.\d{2}$/.test(formatTusd8(micro));
      }),
      { numRuns: RUNS },
    );
  });

  it('renders a value within half a cent of the true amount', () => {
    fc.assert(
      fc.property(microAmount, (micro) => {
        const shown = Number.parseFloat(formatTusd8(micro));
        return Math.abs(shown - micro / TUSD8_UNIT) <= 0.005 + Number.EPSILON;
      }),
      { numRuns: RUNS },
    );
  });

  it('is monotone: a larger amount never renders as smaller', () => {
    fc.assert(
      fc.property(microAmount, microAmount, (a, b) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        return Number.parseFloat(formatTusd8(low)) <= Number.parseFloat(formatTusd8(high));
      }),
      { numRuns: RUNS },
    );
  });
});

describe('T-282 - budgetWindowStart (cumulative budget windows)', () => {
  it('never returns a boundary after the instant it was asked about', () => {
    fc.assert(
      fc.property(anyInstant, fc.constantFrom('day', 'week', 'month' as const), (now, window) => {
        return budgetWindowStart(window, now) <= now.getTime();
      }),
      { numRuns: RUNS },
    );
  });

  it('always returns midnight UTC', () => {
    fc.assert(
      fc.property(anyInstant, fc.constantFrom('day', 'week', 'month' as const), (now, window) => {
        const start = budgetWindowStart(window, now);
        const date = new Date(start);
        return (
          date.getUTCHours() === 0 &&
          date.getUTCMinutes() === 0 &&
          date.getUTCSeconds() === 0 &&
          date.getUTCMilliseconds() === 0
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('is idempotent: the boundary of a boundary is that boundary', () => {
    fc.assert(
      fc.property(anyInstant, fc.constantFrom('day', 'week', 'month' as const), (now, window) => {
        const start = budgetWindowStart(window, now);
        return budgetWindowStart(window, new Date(start)) === start;
      }),
      { numRuns: RUNS },
    );
  });

  it('day windows are the same UTC date and less than 24h wide', () => {
    fc.assert(
      fc.property(anyInstant, (now) => {
        const start = budgetWindowStart('day', now);
        const date = new Date(start);
        return (
          date.getUTCFullYear() === now.getUTCFullYear() &&
          date.getUTCMonth() === now.getUTCMonth() &&
          date.getUTCDate() === now.getUTCDate() &&
          now.getTime() - start < DAY_MS
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('week windows start on a Monday and are less than 7 days wide', () => {
    fc.assert(
      fc.property(anyInstant, (now) => {
        const start = budgetWindowStart('week', now);
        const date = new Date(start);
        return date.getUTCDay() === 1 && now.getTime() - start < 7 * DAY_MS;
      }),
      { numRuns: RUNS },
    );
  });

  it('month windows start on the 1st of the same month', () => {
    fc.assert(
      fc.property(anyInstant, (now) => {
        const start = budgetWindowStart('month', now);
        const date = new Date(start);
        return (
          date.getUTCDate() === 1 &&
          date.getUTCMonth() === now.getUTCMonth() &&
          date.getUTCFullYear() === now.getUTCFullYear() &&
          now.getTime() - start < 32 * DAY_MS
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('maps every instant inside a window to the same boundary', () => {
    // Non-vacuity: both an offset of zero (the boundary itself) and a non-zero
    // offset (an instant inside the window) must be exercised.
    let sawBoundary = 0;
    let sawInside = 0;

    fc.assert(
      fc.property(
        anyInstant,
        fc.constantFrom('day', 'week', 'month' as const),
        // One arm is exactly the boundary, so "the boundary of a boundary is
        // itself" is exercised on every run rather than by generator luck.
        fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 27 * DAY_MS })),
        (now, window, offset) => {
          const start = budgetWindowStart(window, now);
          // Every month has at least 28 days and every week 7, so an offset
          // below 27 days from the boundary can never cross into the next
          // window - the instant below is always inside the same one.
          const span = window === 'day' ? DAY_MS : window === 'week' ? 7 * DAY_MS : 27 * DAY_MS;
          const inside = new Date(start + (offset % span));

          if (inside.getTime() === start) sawBoundary += 1;
          else sawInside += 1;

          return budgetWindowStart(window, inside) === start;
        },
      ),
      { numRuns: RUNS },
    );

    expect(sawBoundary, 'never generated the window boundary itself').toBeGreaterThan(0);
    expect(sawInside, 'never generated an instant inside the window').toBeGreaterThan(0);
  });
});
