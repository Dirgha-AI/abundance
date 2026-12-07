/**
 * PartnerAdapter tests: one interface (authorise/settle/confirm), two
 * partner kinds behind it, one receipt.
 *
 * The property under test is that swapping the partner does not change the
 * receipt a caller books — not just the key set, the values too (given the
 * same normalised external reference and clock). Unconfigured adapters must
 * fail closed on every operation, and each operation has a typed refusal
 * path that never reaches the partner's confirming entry point.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CustodianPartnerAdapter,
  FiatRampPartnerAdapter,
  PartnerAdapterError,
  PARTNER_RECEIPT_KEYS,
  buildPartnerReceipt,
  type CustodianClient,
  type FiatRampClient,
  type PartnerAdapter,
  type PartnerPaymentRequest,
  type PartnerReceipt,
} from '../../src/payments/partner-adapter.js';

const NOW = '2026-12-07T10:00:00.000Z';
const CONFIRMED_AT = '2026-12-07T10:05:00.000Z';
const options = { now: () => NOW };

function request(overrides: Partial<PartnerPaymentRequest> = {}): PartnerPaymentRequest {
  return {
    paymentId: 'pay-1',
    entityId: 'entity-1',
    payer: 'acct-payer',
    payee: 'acct-payee',
    amountMicro: 1_000_000,
    currency: 'USD',
    reference: 'invoice-42',
    ...overrides,
  };
}

function fakeCustodian(overrides: Partial<CustodianClient> = {}): CustodianClient {
  return {
    authorisePayment: vi.fn(async () => ({ authorisationId: 'cust-auth-1' })),
    settlePayment: vi.fn(async () => ({ custodyReference: 'partner-ref-1' })),
    confirmPayment: vi.fn(async () => ({ state: 'confirmed' as const, confirmedAt: CONFIRMED_AT })),
    ...overrides,
  };
}

function fakeFiatRamp(overrides: Partial<FiatRampClient> = {}): FiatRampClient {
  return {
    // Deliberately different partner vocabulary behind the same seam.
    authoriseRamp: vi.fn(async () => ({ rampAuthorisationId: 'ramp-auth-1' })),
    settleRamp: vi.fn(async () => ({ rampReference: 'partner-ref-1' })),
    confirmRamp: vi.fn(async () => ({ status: 'confirmed' as const, confirmedAt: CONFIRMED_AT })),
    ...overrides,
  };
}

function adapters(): Array<{ name: string; adapter: PartnerAdapter }> {
  return [
    { name: 'custodian', adapter: new CustodianPartnerAdapter(fakeCustodian(), options) },
    { name: 'fiat-ramp', adapter: new FiatRampPartnerAdapter(fakeFiatRamp(), options) },
  ];
}

async function assertPartnerError(
  fn: () => Promise<unknown>,
  code: string
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(PartnerAdapterError);
    expect((err as PartnerAdapterError).code).toBe(code);
    return;
  }
  throw new Error(`expected PartnerAdapterError ${code}, but the call succeeded`);
}

async function settleHappyPath(adapter: PartnerAdapter): Promise<PartnerReceipt> {
  const authorised = await adapter.authorise(request());
  if (!authorised.authorised) throw new Error('fixture authorisation refused');
  const settled = await adapter.settle(request(), authorised.authorisation);
  if (!settled.settled) throw new Error('fixture settlement refused');
  return settled.receipt;
}

describe('receipt is adapter-independent', () => {
  it('produces deep-equal settled and confirmed receipts for both partner kinds', async () => {
    const receipts: PartnerReceipt[] = [];
    const confirmed: PartnerReceipt[] = [];
    for (const { adapter } of adapters()) {
      const receipt = await settleHappyPath(adapter);
      receipts.push(receipt);
      const result = await adapter.confirm(receipt);
      if (!result.confirmed) throw new Error('fixture confirmation refused');
      confirmed.push(result.receipt);
    }
    // Same request, same normalised reference, same clock: the booked
    // receipt must not reveal which partner produced it.
    expect(receipts[1]).toEqual(receipts[0]);
    expect(confirmed[1]).toEqual(confirmed[0]);
  });

  it('fixes the receipt key set and order for every adapter', async () => {
    for (const { adapter } of adapters()) {
      const receipt = await settleHappyPath(adapter);
      expect(Object.keys(receipt)).toEqual([...PARTNER_RECEIPT_KEYS]);
    }
    const built = buildPartnerReceipt({
      request: request(),
      externalReference: 'partner-ref-1',
      settledAt: NOW,
    });
    expect(Object.keys(built)).toEqual([...PARTNER_RECEIPT_KEYS]);
  });

  it('keeps the key set identical even when partner references differ', async () => {
    const custodian = new CustodianPartnerAdapter(
      fakeCustodian({ settlePayment: vi.fn(async () => ({ custodyReference: 'cust-ref' })) }),
      options
    );
    const ramp = new FiatRampPartnerAdapter(
      fakeFiatRamp({ settleRamp: vi.fn(async () => ({ rampReference: 'ramp-ref' })) }),
      options
    );
    const a = await settleHappyPath(custodian);
    const b = await settleHappyPath(ramp);
    expect(Object.keys(a)).toEqual(Object.keys(b));
    expect(a.externalReference).toBe('cust-ref');
    expect(b.externalReference).toBe('ramp-ref');
    expect({ ...a, externalReference: 'x' }).toEqual({ ...b, externalReference: 'x' });
  });

  it('normalises partner-specific authorisation ids behind one shape', async () => {
    const shapes: string[][] = [];
    for (const { adapter } of adapters()) {
      const result = await adapter.authorise(request());
      expect(result.authorised).toBe(true);
      if (result.authorised) shapes.push(Object.keys(result.authorisation).sort());
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });
});

describe('unconfigured adapters fail closed', () => {
  it.each([
    ['custodian', () => new CustodianPartnerAdapter()],
    ['fiat-ramp', () => new FiatRampPartnerAdapter()],
  ])('%s without a client refuses every operation', async (_name, make) => {
    const adapter = make();
    expect(adapter.configured).toBe(false);
    await assertPartnerError(() => adapter.authorise(request()), 'PARTNER_UNCONFIGURED');
    await assertPartnerError(
      () =>
        adapter.settle(request(), {
          paymentId: 'pay-1',
          authorisationId: 'anything',
        }),
      'PARTNER_UNCONFIGURED'
    );
    await assertPartnerError(
      () =>
        adapter.confirm(
          buildPartnerReceipt({ request: request(), externalReference: 'r', settledAt: NOW })
        ),
      'PARTNER_UNCONFIGURED'
    );
  });

  it('treats an incomplete client as unconfigured, never as success', async () => {
    const partial = { authorisePayment: vi.fn(async () => ({ authorisationId: 'x' })) };
    const adapter = new CustodianPartnerAdapter(partial as unknown as CustodianClient);
    expect(adapter.configured).toBe(false);
    await assertPartnerError(() => adapter.authorise(request()), 'PARTNER_UNCONFIGURED');
  });
});

describe('authorise', () => {
  it('maps each partner vocabulary to the canonical authorisation', async () => {
    const custodian = new CustodianPartnerAdapter(fakeCustodian(), options);
    const c = await custodian.authorise(request());
    expect(c).toEqual({
      authorised: true,
      authorisation: { paymentId: 'pay-1', authorisationId: 'cust-auth-1' },
    });

    const ramp = new FiatRampPartnerAdapter(
      fakeFiatRamp({
        authoriseRamp: vi.fn(async () => ({
          rampAuthorisationId: 'ramp-auth-1',
          quoteExpiresAt: '2026-12-07T11:00:00.000Z',
        })),
      }),
      options
    );
    const r = await ramp.authorise(request());
    expect(r).toEqual({
      authorised: true,
      authorisation: {
        paymentId: 'pay-1',
        authorisationId: 'ramp-auth-1',
        expiresAt: '2026-12-07T11:00:00.000Z',
      },
    });
  });

  it('returns a typed refusal when the partner declines, and settle stays refused', async () => {
    const adapter = new CustodianPartnerAdapter(
      fakeCustodian({
        authorisePayment: vi.fn(async () => ({ refusalReason: 'insufficient funds' })),
      }),
      options
    );
    const result = await adapter.authorise(request());
    expect(result).toEqual({
      authorised: false,
      code: 'PARTNER_REFUSED',
      reason: 'insufficient funds',
    });
    const settled = await adapter.settle(request(), {
      paymentId: 'pay-1',
      authorisationId: 'forged',
    });
    expect(settled).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });
  });

  it('rejects malformed requests without calling the partner', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    for (const bad of [
      request({ amountMicro: 0 }),
      request({ amountMicro: -5 }),
      request({ amountMicro: 1.5 }),
      request({ paymentId: '' }),
      request({ currency: '' }),
    ]) {
      await assertPartnerError(() => adapter.authorise(bad), 'PARTNER_INVALID_REQUEST');
    }
    expect(client.authorisePayment).not.toHaveBeenCalled();
  });

  it('fails closed when the partner errors or answers with neither id nor refusal', async () => {
    const throwing = new FiatRampPartnerAdapter(
      fakeFiatRamp({
        authoriseRamp: vi.fn(async () => {
          throw new Error('ramp down');
        }),
      }),
      options
    );
    await assertPartnerError(() => throwing.authorise(request()), 'PARTNER_RPC_ERROR');

    const empty = new CustodianPartnerAdapter(
      fakeCustodian({ authorisePayment: vi.fn(async () => ({})) }),
      options
    );
    await assertPartnerError(() => empty.authorise(request()), 'PARTNER_RPC_ERROR');
  });

  it('returns the cached authorisation on re-authorise without a second partner call', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const first = await adapter.authorise(request());
    const second = await adapter.authorise(request());
    expect(second).toEqual(first);
    expect(client.authorisePayment).toHaveBeenCalledTimes(1);
  });

  it('does not return the cached authorisation for a changed payment (different parties)', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const first = await adapter.authorise(request());
    if (!first.authorised) throw new Error('fixture authorisation refused');

    // Same paymentId, different payee/entity/payer/amount: the cached
    // authorisation belongs to the ORIGINAL payment and must not be
    // handed back for a changed one (and no new partner call is made).
    for (const changed of [
      request({ payee: 'acct-other-payee' }),
      request({ entityId: 'entity-2' }),
      request({ payer: 'acct-other-payer' }),
      request({ amountMicro: 5 }),
      request({ currency: 'EUR' }),
    ]) {
      const result = await adapter.authorise(changed);
      expect(result).toMatchObject({ authorised: false, code: 'PARTNER_NOT_AUTHORISED' });
    }
    expect(client.authorisePayment).toHaveBeenCalledTimes(1);

    // The original payment still re-authorises idempotently.
    const again = await adapter.authorise(request());
    expect(again).toEqual(first);
    expect(client.authorisePayment).toHaveBeenCalledTimes(1);
  });

  it('refuses to authorise a paymentId that already settled', async () => {
    const { adapter } = adapters()[0]!;
    await settleHappyPath(adapter);
    const again = await adapter.authorise(request());
    expect(again).toMatchObject({ authorised: false, code: 'PARTNER_NOT_AUTHORISED' });
  });
});

describe('settle', () => {
  it('books the canonical receipt on the happy path', async () => {
    const receipt = await settleHappyPath(new CustodianPartnerAdapter(fakeCustodian(), options));
    expect(receipt).toEqual({
      paymentId: 'pay-1',
      entityId: 'entity-1',
      payer: 'acct-payer',
      payee: 'acct-payee',
      amountMicro: 1_000_000,
      currency: 'USD',
      reference: 'invoice-42',
      externalReference: 'partner-ref-1',
      status: 'settled',
      settledAt: NOW,
      confirmedAt: null,
    });
  });

  it('refuses settle before authorise and never calls the partner', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const result = await adapter.settle(request(), {
      paymentId: 'pay-1',
      authorisationId: 'cust-auth-1',
    });
    expect(result).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });
    expect(client.settlePayment).not.toHaveBeenCalled();
  });

  it('refuses a forged authorisation id and a changed amount', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const authorised = await adapter.authorise(request());
    if (!authorised.authorised) throw new Error('fixture authorisation refused');

    const forged = await adapter.settle(request(), {
      paymentId: 'pay-1',
      authorisationId: 'forged-id',
    });
    expect(forged).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });

    const changed = await adapter.settle(
      request({ amountMicro: 2_000_000 }),
      authorised.authorisation
    );
    expect(changed).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });
    expect(client.settlePayment).not.toHaveBeenCalled();
  });

  it('refuses settle with a different payee/entity/payer than authorised, booking nothing', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const authorised = await adapter.authorise(request());
    if (!authorised.authorised) throw new Error('fixture authorisation refused');

    // Probe: authorised to ent-1/acct-payee, settle attempt books
    // ent-2/acct-attacker. The receipt is bound to the authorised
    // payment, so every changed-party settle is refused pre-partner.
    for (const changed of [
      request({ payee: 'acct-attacker' }),
      request({ entityId: 'entity-2' }),
      request({ payer: 'acct-attacker' }),
    ]) {
      const result = await adapter.settle(changed, authorised.authorisation);
      expect(result).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });
    }
    expect(client.settlePayment).not.toHaveBeenCalled();

    // A refused settle does not consume the authorisation: settling the
    // authorised payment still works, and the receipt carries the
    // authorised parties (not anything from the refused attempts).
    const settled = await adapter.settle(request(), authorised.authorisation);
    if (!settled.settled) throw new Error('fixture settlement refused');
    expect(settled.receipt.entityId).toBe('entity-1');
    expect(settled.receipt.payer).toBe('acct-payer');
    expect(settled.receipt.payee).toBe('acct-payee');
    expect(client.settlePayment).toHaveBeenCalledTimes(1);
  });

  it('refuses settle after the authorisation expired', async () => {
    const client = fakeCustodian({
      authorisePayment: vi.fn(async () => ({
        authorisationId: 'cust-auth-1',
        expiresAt: '2026-12-07T09:00:00.000Z', // before the fixed clock (10:00)
      })),
    });
    const adapter = new CustodianPartnerAdapter(client, options);
    const authorised = await adapter.authorise(request());
    if (!authorised.authorised) throw new Error('fixture authorisation refused');
    const result = await adapter.settle(request(), authorised.authorisation);
    expect(result).toMatchObject({ settled: false, code: 'PARTNER_AUTHORISATION_EXPIRED' });
    expect(client.settlePayment).not.toHaveBeenCalled();
  });

  it('returns the partner refusal and leaves the authorisation usable', async () => {
    const settlePayment = vi
      .fn()
      .mockResolvedValueOnce({ refusalReason: 'payee account frozen' })
      .mockResolvedValueOnce({ custodyReference: 'partner-ref-1' });
    const adapter = new CustodianPartnerAdapter(fakeCustodian({ settlePayment }), options);
    const authorised = await adapter.authorise(request());
    if (!authorised.authorised) throw new Error('fixture authorisation refused');

    const refused = await adapter.settle(request(), authorised.authorisation);
    expect(refused).toEqual({
      settled: false,
      code: 'PARTNER_REFUSED',
      reason: 'payee account frozen',
    });

    const retried = await adapter.settle(request(), authorised.authorisation);
    expect(retried.settled).toBe(true);
    expect(settlePayment).toHaveBeenCalledTimes(2);
  });

  it('consumes the authorisation: replayed settle is refused without a partner call', async () => {
    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    const receipt = await settleHappyPath(adapter);
    const authorised = { paymentId: 'pay-1', authorisationId: 'cust-auth-1' };
    const replay = await adapter.settle(request(), authorised);
    expect(replay).toMatchObject({ settled: false, code: 'PARTNER_NOT_AUTHORISED' });
    expect(receipt.status).toBe('settled');
    expect(client.settlePayment).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the partner returns no reference and no refusal', async () => {
    const adapter = new FiatRampPartnerAdapter(
      fakeFiatRamp({ settleRamp: vi.fn(async () => ({})) }),
      options
    );
    const authorised = await adapter.authorise(request());
    if (!authorised.authorised) throw new Error('fixture authorisation refused');
    await assertPartnerError(
      () => adapter.settle(request(), authorised.authorisation),
      'PARTNER_RPC_ERROR'
    );
  });
});

describe('confirm', () => {
  it('confirms and returns the same receipt with status confirmed', async () => {
    for (const { adapter } of adapters()) {
      const receipt = await settleHappyPath(adapter);
      const result = await adapter.confirm(receipt);
      expect(result.confirmed).toBe(true);
      if (result.confirmed) {
        expect(result.receipt).toEqual({
          ...receipt,
          status: 'confirmed',
          confirmedAt: CONFIRMED_AT,
        });
        expect(Object.keys(result.receipt)).toEqual([...PARTNER_RECEIPT_KEYS]);
      }
    }
  });

  it.each([
    ['pending', 'PARTNER_CONFIRMATION_PENDING'],
    ['not_found', 'PARTNER_NOT_FOUND'],
    ['failed', 'PARTNER_CONFIRMATION_FAILED'],
  ] as const)('maps partner state %s to a typed refusal', async (state, code) => {
    const adapter = new CustodianPartnerAdapter(
      fakeCustodian({ confirmPayment: vi.fn(async () => ({ state })) }),
      options
    );
    const receipt = await settleHappyPath(adapter);
    const result = await adapter.confirm(receipt);
    expect(result.confirmed).toBe(false);
    if (!result.confirmed) expect(result.code).toBe(code);
  });

  it('fails closed on partner errors, unknown states, and malformed receipts', async () => {
    const receipt = buildPartnerReceipt({
      request: request(),
      externalReference: 'partner-ref-1',
      settledAt: NOW,
    });

    const down = new CustodianPartnerAdapter(
      fakeCustodian({
        confirmPayment: vi.fn(async () => {
          throw new Error('custodian down');
        }),
      }),
      options
    );
    await assertPartnerError(() => down.confirm(receipt), 'PARTNER_RPC_ERROR');

    const weird = new FiatRampPartnerAdapter(
      fakeFiatRamp({
        confirmRamp: vi.fn(async () => ({ status: 'settled-ish' as never })),
      }),
      options
    );
    await assertPartnerError(() => weird.confirm(receipt), 'PARTNER_RPC_ERROR');

    const client = fakeCustodian();
    const adapter = new CustodianPartnerAdapter(client, options);
    await assertPartnerError(
      () => adapter.confirm({ ...receipt, externalReference: '' }),
      'PARTNER_INVALID_REQUEST'
    );
    expect(client.confirmPayment).not.toHaveBeenCalled();
  });
});
