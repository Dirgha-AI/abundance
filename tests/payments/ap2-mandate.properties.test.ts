/**
 * T-282 - property-based tests for AP2 mandate coverage (fast-check).
 *
 * `tests/payments/ap2-mandate.test.ts` proves the signature layer and the
 * settle path with examples. This file makes the coverage claim about *every*
 * payment the daemon could be asked to settle:
 *
 *   a mandate covers a payment only if the payment is inside its ceiling, its
 *   payee, its asset, its chain, its escrow, its agent, its entity, its issuer
 *   and its time window - and it must refuse a payment it cannot judge.
 *
 * That last clause matters more than it looks: `NaN > maxAmountMicro` is false,
 * so a naive ceiling check *covers* a NaN amount. A mandate is authorisation
 * evidence; an amount that is not a positive integer cannot be authorised by
 * comparison, so it must be refused rather than quietly accepted.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { getAddress } from 'viem';
import {
  AP2_MANDATE_VERSION,
  assertMandateCovers,
  assertMandateShape,
  mandateFingerprint,
  MandateRefusedError,
  type Ap2Mandate,
  type MandateCoverageQuery,
} from '../../src/payments/ap2-mandate.js';

const RUNS = 400;

const issuer = '0x1111111111111111111111111111111111111111' as const;
const subject = '0x2222222222222222222222222222222222222222' as const;
const payee = '0x3333333333333333333333333333333333333333' as const;
const escrow = '0x4444444444444444444444444444444444444444' as const;
const otherAddress = '0x5555555555555555555555555555555555555555' as const;
const nonce = `0x${'ab'.repeat(32)}` as const;

const ISSUED_AT = 1_800_000_000;
const EXPIRES_AT = 1_800_604_800;
const IN_WINDOW = ISSUED_AT + 3_600;

function mandateOf(overrides: Partial<Ap2Mandate> = {}): Ap2Mandate {
  return {
    version: AP2_MANDATE_VERSION,
    mandateId: 'mandate-property',
    entityId: 'ent-alpha',
    issuer,
    agentId: 'agt-alpha',
    subject,
    payee,
    asset: 'tUSD8',
    chainId: 44005,
    maxAmountMicro: 5_000_000,
    escrow,
    purpose: 'Settle the GPU-hour invoice for the November training run',
    issuedAt: ISSUED_AT,
    expiresAt: EXPIRES_AT,
    nonce,
    ...overrides,
  };
}

function paymentOf(overrides: Partial<MandateCoverageQuery> = {}): MandateCoverageQuery {
  return {
    entityId: 'ent-alpha',
    issuer,
    agentId: 'agt-alpha',
    payee,
    amountMicro: 1_000_000,
    asset: 'tUSD8',
    chainId: 44005,
    escrow,
    ...overrides,
  };
}

/** Run a coverage check and return the refusal code, or null when it passed. */
function refusalCode(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    if (error instanceof MandateRefusedError) return error.code;
    return 'not-a-mandate-refusal';
  }
}

describe('T-282 - assertMandateCovers (coverage)', () => {
  it('covers a payment that sits inside every one of its terms', () => {
    let covered = 0;

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000_000 }), (amount) => {
        const code = refusalCode(() => assertMandateCovers(mandateOf(), paymentOf({ amountMicro: amount }), IN_WINDOW));
        covered += 1;
        return code === null;
      }),
      { numRuns: RUNS },
    );

    expect(covered, 'no payment was ever covered').toBeGreaterThan(0);
  });

  it('refuses any amount above the ceiling, and names the ceiling', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5_000_000 }), fc.integer({ min: 1, max: 5_000_000 }), (max, excess) => {
        const mandate = mandateOf({ maxAmountMicro: max || 1 });
        const ceiling = mandate.maxAmountMicro;
        return (
          refusalCode(() =>
            assertMandateCovers(mandate, paymentOf({ amountMicro: ceiling + excess }), IN_WINDOW),
          ) === 'amount-exceeds-mandate'
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('covers every amount from 1 up to a covered amount (monotone)', () => {
    let checked = 0;

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000_000 }), fc.integer({ min: 0, max: 5_000_000 }), (amount, reduction) => {
        const smaller = Math.max(1, amount - reduction);
        const big = refusalCode(() => assertMandateCovers(mandateOf(), paymentOf({ amountMicro: amount }), IN_WINDOW));
        if (big !== null) return true;
        checked += 1;
        const small = refusalCode(() =>
          assertMandateCovers(mandateOf(), paymentOf({ amountMicro: smaller }), IN_WINDOW),
        );
        return small === null;
      }),
      { numRuns: RUNS },
    );

    expect(checked, 'no covered amount was produced, so monotonicity was untested').toBeGreaterThan(0);
  });

  it('refuses NaN, both infinities, zero and negative amounts (fail closed)', () => {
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

        const code = refusalCode(() =>
          assertMandateCovers(mandateOf(), paymentOf({ amountMicro: amount }), IN_WINDOW),
        );
        // Not "refused somehow": the amount is the reason, and it is named.
        return code === 'amount-invalid';
      }),
      { numRuns: RUNS },
    );

    expect(seen.nan, 'generator never produced NaN').toBeGreaterThan(0);
    expect(seen.positiveInfinity, 'generator never produced +Infinity').toBeGreaterThan(0);
    expect(seen.negativeInfinity, 'generator never produced -Infinity').toBeGreaterThan(0);
    expect(seen.nonPositive, 'generator never produced a non-positive amount').toBeGreaterThan(0);
  });

  it('refuses once the mandate has expired, and covers it right up to expiry', () => {
    // Non-vacuity: both sides of the boundary are exercised.
    expect(refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), EXPIRES_AT))).toBe('expired');
    expect(refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), EXPIRES_AT + 86_400))).toBe('expired');
    expect(refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), EXPIRES_AT - 1))).toBeNull();
    expect(refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), ISSUED_AT))).toBeNull();
  });

  it('refuses a mandate that is not valid yet, beyond the clock skew', () => {
    fc.assert(
      // One second past the 60s skew, so the property is never satisfied by
      // the tolerated window.
      fc.property(fc.integer({ min: 61, max: 86_400 }), (futureOffset) => {
        const now = ISSUED_AT - futureOffset;
        return (
          refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), now, { clockSkewSeconds: 60 })) ===
          'not-yet-valid'
        );
      }),
      { numRuns: RUNS },
    );
  });

  it('tolerates issuance inside the clock skew, and refuses one second past it', () => {
    const now = ISSUED_AT - 60;
    expect(refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), now, { clockSkewSeconds: 60 }))).toBeNull();
    expect(
      refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(), now - 1, { clockSkewSeconds: 60 })),
    ).toBe('not-yet-valid');
  });

  it('treats payee addresses case-insensitively', () => {
    const lower = `0x${'a'.repeat(40)}` as const;
    // viem only accepts a mixed-case address when its EIP-55 checksum is valid,
    // so use a checksummed form of the same address rather than arbitrary case.
    const checksummed = getAddress(lower);

    expect(
      refusalCode(() => assertMandateCovers(mandateOf({ payee: checksummed }), paymentOf({ payee: lower }), IN_WINDOW)),
    ).toBeNull();
    expect(
      refusalCode(() => assertMandateCovers(mandateOf({ payee: lower }), paymentOf({ payee: checksummed }), IN_WINDOW)),
    ).toBeNull();
    // A different address is not "the same address in another case".
    expect(refusalCode(() => assertMandateCovers(mandateOf({ payee: lower }), paymentOf({ payee }), IN_WINDOW))).toBe(
      'payee-mismatch',
    );
  });

  it('names the term that does not match', () => {
    const cases: Array<[string, Partial<MandateCoverageQuery>, string]> = [
      ['payee', { payee: otherAddress }, 'payee-mismatch'],
      ['asset', { asset: 'USDC' }, 'asset-mismatch'],
      ['chain', { chainId: 1 }, 'chain-mismatch'],
      ['escrow', { escrow: otherAddress }, 'escrow-mismatch'],
      ['agent', { agentId: 'agt-other' }, 'agent-mismatch'],
      ['entity', { entityId: 'ent-other' }, 'entity-mismatch'],
      ['issuer', { issuer: otherAddress }, 'issuer-mismatch'],
    ];

    for (const [label, override, expected] of cases) {
      const code = refusalCode(() => assertMandateCovers(mandateOf(), paymentOf(override), IN_WINDOW));
      expect(code, `${label} mismatch must be refused as ${expected}`).toBe(expected);
    }
  });
});

describe('T-282 - assertMandateShape (shape)', () => {
  it('accepts every well-formed mandate the generators build', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000_000 }), (max) => {
        return refusalCode(() => assertMandateShape(mandateOf({ maxAmountMicro: max }))) === null;
      }),
      { numRuns: RUNS },
    );
  });

  it('refuses a malformed mandate, naming it malformed', () => {
    const cases: Array<[string, Partial<Ap2Mandate>]> = [
      ['empty purpose', { purpose: '' }],
      ['whitespace purpose', { purpose: '   ' }],
      ['empty mandateId', { mandateId: '' }],
      ['empty entityId', { entityId: '' }],
      ['empty agentId', { agentId: '' }],
      ['empty asset', { asset: '' }],
      ['issuer not an address', { issuer: 'not-an-address' }],
      ['subject not an address', { subject: '0x1234' }],
      ['payee not an address', { payee: '0xzzzz' }],
      ['escrow not an address', { escrow: '' }],
      ['short nonce', { nonce: '0xabcd' }],
      ['chainId zero', { chainId: 0 }],
      ['chainId fractional', { chainId: 1.5 }],
      ['maxAmountMicro zero', { maxAmountMicro: 0 }],
      ['maxAmountMicro negative', { maxAmountMicro: -1 }],
      ['maxAmountMicro fractional', { maxAmountMicro: 1.5 }],
      ['expiresAt before issuedAt', { expiresAt: ISSUED_AT - 1 }],
      ['expiresAt equals issuedAt', { expiresAt: ISSUED_AT }],
      ['issuedAt not an integer', { issuedAt: 1.5 }],
      ['wrong version', { version: 'ap2/9.9' as never }],
    ];

    for (const [label, override] of cases) {
      expect(refusalCode(() => assertMandateShape(mandateOf(override))), `${label} must be malformed`).toBe('malformed');
    }
  });

  it('refuses a malformed mandate before it judges coverage', () => {
    expect(refusalCode(() => assertMandateCovers(mandateOf({ purpose: '  ' }), paymentOf(), IN_WINDOW))).toBe(
      'malformed',
    );
  });
});

describe('T-282 - mandateFingerprint (ledger traceability)', () => {
  it('is deterministic for the same mandate', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5_000_000 }), (max) => {
        const mandate = mandateOf({ maxAmountMicro: max });
        return mandateFingerprint(mandate) === mandateFingerprint({ ...mandate });
      }),
      { numRuns: RUNS },
    );
  });

  it('ignores key insertion order', () => {
    const mandate = mandateOf();
    const reversed = Object.fromEntries(Object.entries(mandate).reverse()) as Ap2Mandate;
    expect(mandateFingerprint(reversed)).toBe(mandateFingerprint(mandate));
  });

  it('changes when any signed field changes', () => {
    const base = mandateFingerprint(mandateOf());
    const mutations: Array<[string, Partial<Ap2Mandate>]> = [
      ['mandateId', { mandateId: 'mandate-other' }],
      ['entityId', { entityId: 'ent-beta' }],
      ['issuer', { issuer: otherAddress }],
      ['agentId', { agentId: 'agt-beta' }],
      ['subject', { subject: otherAddress }],
      ['payee', { payee: otherAddress }],
      ['asset', { asset: 'USDC' }],
      ['chainId', { chainId: 1 }],
      ['maxAmountMicro', { maxAmountMicro: 4_999_999 }],
      ['escrow', { escrow: otherAddress }],
      ['purpose', { purpose: 'A different stated purpose' }],
      ['issuedAt', { issuedAt: ISSUED_AT + 1 }],
      ['expiresAt', { expiresAt: EXPIRES_AT + 1 }],
      ['nonce', { nonce: `0x${'cd'.repeat(32)}` }],
    ];

    for (const [label, override] of mutations) {
      expect(mandateFingerprint(mandateOf(override)), `${label} must change the fingerprint`).not.toBe(base);
    }
  });

  it('is formatted as a sha256 digest', () => {
    expect(mandateFingerprint(mandateOf())).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
