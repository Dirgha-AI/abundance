/**
 * S5 — the AP2 mandate: a signed statement of *why* a payment is authorised.
 *
 * Three layers, each with a test that fails if it breaks:
 *   1. coverage — a mandate covers one payee, one ceiling, one chain, one escrow,
 *      one agent, one principal, and a window of time;
 *   2. signature — EIP-712 over the mandate, so a changed ceiling or purpose is a
 *      different mandate and the old signature no longer verifies;
 *   3. the settle path — a verified mandate authorises one payment and is stamped
 *      on the ledger; a refused one blocks before the debit; a replay is blocked.
 *
 * The store tests run only with a database, because the property under test is
 * that a second daemon sees the consumed nonce.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { CHAINS } from '../../src/config/chains.js';
import {
  AP2_MANDATE_VERSION,
  ap2MandateTypedData,
  assertMandateCovers,
  mandateFingerprint,
  MandateRefusedError,
  verifyMandateSignature,
  type Ap2Mandate,
} from '../../src/payments/ap2-mandate.js';
import { MandateStore } from '../../src/db/mandate-store.js';
import { getPool } from '../../src/db/pool.js';

const principal = privateKeyToAccount('0x1111111111111111111111111111111111111111111111111111111111111111');
const stranger = privateKeyToAccount('0x2222222222222222222222222222222222222222222222222222222222222222');

const escrow = CHAINS['qday-aevum'].escrow!;
const chainId = CHAINS['qday-aevum'].chainId;
const payee = '0x9000000000000000000000000000000000000001' as const;
const agentWallet = '0x9000000000000000000000000000000000000002' as const;

const now = 1_800_000_000;

function mandate(overrides: Partial<Ap2Mandate> = {}): Ap2Mandate {
  return {
    version: AP2_MANDATE_VERSION,
    mandateId: 'mandate-1',
    entityId: 'ent-alpha',
    issuer: principal.address,
    agentId: 'agt-alpha',
    subject: agentWallet,
    payee,
    asset: 'tUSD8',
    chainId,
    maxAmountMicro: 5_000_000,
    escrow,
    purpose: 'Settle the GPU-hour invoice for the November training run',
    issuedAt: now - 60,
    expiresAt: now + 3_600,
    nonce: `0x${'ab'.repeat(32)}`,
    ...overrides,
  };
}

function payment(overrides: Partial<Parameters<typeof assertMandateCovers>[1]> = {}) {
  return {
    entityId: 'ent-alpha',
    issuer: principal.address,
    agentId: 'agt-alpha',
    payee,
    amountMicro: 4_000_000,
    asset: 'tUSD8',
    chainId,
    escrow,
    ...overrides,
  };
}

async function sign(input: Ap2Mandate) {
  const { domain, types, primaryType, message } = ap2MandateTypedData(input);
  return principal.signTypedData({ domain, types, primaryType, message });
}

describe('coverage — the mandate must cover this exact payment', () => {
  it('accepts a payment inside the ceiling and refuses every way out of it', () => {
    expect(() => assertMandateCovers(mandate(), payment(), now)).not.toThrow();

    const refusals: Array<[string, Partial<Ap2Mandate>, Partial<Parameters<typeof assertMandateCovers>[1]>]> = [
      ['payee-mismatch', {}, { payee: '0x90000000000000000000000000000000000000ff' }],
      ['amount-exceeds-mandate', {}, { amountMicro: 5_000_001 }],
      ['asset-mismatch', {}, { asset: 'USDC' }],
      ['chain-mismatch', {}, { chainId: 8453 }],
      ['escrow-mismatch', {}, { escrow: '0x90000000000000000000000000000000000000ee' }],
      ['entity-mismatch', {}, { entityId: 'ent-beta' }],
      ['agent-mismatch', {}, { agentId: 'agt-beta' }],
      ['issuer-mismatch', {}, { issuer: stranger.address }],
      ['expired', {}, {}],
    ];

    for (const [code, mandatePatch, paymentPatch] of refusals) {
      const at = code === 'expired' ? now + 4_000 : now;
      try {
        assertMandateCovers(mandate(mandatePatch), payment(paymentPatch), at);
        throw new Error(`${code} was not refused`);
      } catch (error) {
        expect(error, code).toBeInstanceOf(MandateRefusedError);
        expect((error as MandateRefusedError).code, code).toBe(code);
      }
    }
  });

  it('refuses a mandate issued in the future, and one that expires before it starts', () => {
    expect(() => assertMandateCovers(mandate({ issuedAt: now + 600 }), payment(), now)).toThrow(
      /not-yet-valid/
    );
    expect(() => assertMandateCovers(mandate({ expiresAt: now - 120, issuedAt: now - 60 }), payment(), now)).toThrow(
      /expiresAt is not after issuedAt/
    );
  });

  it('refuses a mandate with no stated purpose — that is not authorization evidence', () => {
    expect(() => assertMandateCovers(mandate({ purpose: '  ' }), payment(), now)).toThrow(/purpose/);
  });
});

describe('signature — EIP-712 over the mandate the principal wrote', () => {
  it('verifies for the issuer and fails once any signed field changes', async () => {
    const signed = mandate();
    const signature = await sign(signed);

    expect(await verifyMandateSignature({ mandate: signed, signature })).toBe(true);

    // The prose purpose is signed too: an agent cannot relabel the payment.
    expect(
      await verifyMandateSignature({
        mandate: { ...signed, purpose: 'Bonus for the manager' },
        signature,
      })
    ).toBe(false);

    // Nor can it raise its own ceiling.
    expect(
      await verifyMandateSignature({ mandate: { ...signed, maxAmountMicro: 50_000_000 }, signature })
    ).toBe(false);

    // A mandate signed for another chain or escrow is a different payload.
    expect(
      await verifyMandateSignature({ mandate: { ...signed, chainId: 8453 }, signature })
    ).toBe(false);
  });

  it('refuses a signature made by anyone other than the issuer', async () => {
    const signed = mandate();
    const { domain, types, primaryType, message } = ap2MandateTypedData({ ...signed, issuer: stranger.address });
    const fremdsignatur = await stranger.signTypedData({ domain, types, primaryType, message });
    expect(await verifyMandateSignature({ mandate: signed, signature: fremdsignatur })).toBe(false);
  });

  it('fingerprints content, not identity: two mandates with one changed field differ', () => {
    expect(mandateFingerprint(mandate())).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(mandateFingerprint(mandate())).toBe(mandateFingerprint(mandate()));
    expect(mandateFingerprint(mandate({ maxAmountMicro: 5_000_001 }))).not.toBe(
      mandateFingerprint(mandate())
    );
  });
});

const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!url)('durability — one mandate authorises one payment, on any daemon', () => {
  /** A fresh mandate id and nonce, so a rerun never inherits the last one's rows. */
  function fresh(overrides: Partial<Ap2Mandate> = {}): Ap2Mandate {
    return mandate({
      mandateId: `mandate-${randomUUID()}`,
      nonce: `0x${randomBytes(32).toString('hex')}` as `0x${string}`,
      ...overrides,
    });
  }

  beforeAll(async () => {
    if (!url) return;
    await getPool(url).query('DROP TABLE IF EXISTS ap2_mandates');
  });

  afterAll(async () => {
    if (!url) return;
    await getPool(url).query('DROP TABLE IF EXISTS ap2_mandates');
  });

  it('consumes once and refuses a second consume from a second daemon', async () => {
    const first = fresh();
    const signing = await sign(first);
    const one = new MandateStore(url);
    const two = new MandateStore(url);

    expect(await one.remember({ mandate: first, fingerprint: mandateFingerprint(first), signature: signing })).toBe(
      true
    );
    expect(await one.consume(first.mandateId, 'pay-1')).toBe(true);
    expect(await two.consume(first.mandateId, 'pay-2')).toBe(false);

    const stored = await two.get(first.mandateId);
    expect(stored?.consumedByPaymentId).toBe('pay-1');
    expect(stored?.signature).toBe(signing);
  });

  it('refuses the same nonce under a second mandate, and a changed body under one id', async () => {
    const first = fresh();
    const store = new MandateStore(url);
    await store.remember({ mandate: first, fingerprint: mandateFingerprint(first) });

    // Same issuer and nonce, different mandate id: a replay dressed as a new grant.
    const impostor = { ...first, mandateId: `mandate-${randomUUID()}` };
    await expect(
      store.remember({ mandate: impostor, fingerprint: mandateFingerprint(impostor) })
    ).rejects.toThrow(/nonce .* already used/);

    // Same id, different ceiling: an attempt to swap the signed artifact.
    await expect(
      store.remember({ mandate: { ...first, maxAmountMicro: 9_000_000 }, fingerprint: 'sha256:other' })
    ).rejects.toThrow(/already registered with different content/);
  });
});

describe('settle path — the mandate is the authorization the ledger shows', () => {
  // One engine for the file: each engine opens its own database pool, and five of
  // them pushed the shared PostgreSQL server to "too many clients".
  let shared: AbundanceBankEngine | undefined;
  let worlds = 0;
  const engine = () => (shared ??= new AbundanceBankEngine());

  async function world() {
    const bank = engine();
    const tag = ++worlds;
    const incorporate = (name: string) =>
      bank.incorporateEntity({
        legalName: `${name} ${tag}`,
        sponsoringMember: 'Helios Capital LLC',
        windDownBeneficiary: 'Helios Capital LLC',
        managerAgentName: `${name} Manager ${tag}`,
        initialCapitalTusd8: 10_000,
        perTxLimitTusd8: 1_000,
        dailySpendLimitTusd8: 5_000,
      });

    const seller = await incorporate('Seller Robotics AIC');
    const buyer = await incorporate('Buyer Logistics AIC');
    buyer.entity.treasuryAddress = principal.address;

    const listing = bank.publishListing({
      entityId: seller.entity.id,
      agentId: seller.managerAgent.agentId,
      title: `GPU hour ${tag}`,
      description: 'One H100 hour, settled over x402',
      category: 'compute',
      priceTusd8: 4,
      unit: 'per hour',
    });

    // The fail-closed payee rule refuses a payee with no settlement history, so
    // the fixture allowlists the seller — as a real entity does before its first
    // payment to a new counterparty.
    await bank.updateEntityPolicy(buyer.entity.id, { addAllowlistPayee: listing.sellerAddress });

    return { engine: bank, seller, buyer, listing };
  }

  function mandateFor(
    challenge: ReturnType<AbundanceBankEngine['createX402Challenge']>,
    buyer: Awaited<ReturnType<typeof world>>['buyer'],
    overrides: Partial<Ap2Mandate> = {}
  ): Ap2Mandate {
    const seconds = Math.floor(Date.now() / 1000);
    return mandate({
      mandateId: `mandate-${Math.random().toString(36).slice(2, 10)}`,
      entityId: buyer.entity.id,
      issuer: principal.address,
      agentId: buyer.managerAgent.agentId,
      payee: challenge.payeeAddress,
      maxAmountMicro: challenge.amountMicro,
      chainId: challenge.chainId,
      escrow,
      asset: challenge.tokenSymbol,
      issuedAt: seconds - 60,
      expiresAt: seconds + 3_600,
      purpose: `Settle "${challenge.resourceTitle}" for the buyer's compute plan`,
      nonce: `0x${Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(i * 7 + Math.floor(Math.random() * 16)) % 16]).join('')}` as `0x${string}`,
      ...overrides,
    });
  }

  it('settles, and the ledger row carries the mandate id, hash and purpose', async () => {
    const { engine, buyer, listing } = await world();
    const challenge = engine.createX402Challenge(listing.id);
    const signed = mandateFor(challenge, buyer);
    const signature = await sign(signed);

    const result = await engine.settleX402Payment({
      resourceId: listing.id,
      entityId: buyer.entity.id,
      agentId: buyer.managerAgent.agentId,
      paymentId: challenge.paymentId,
      settlementMode: 'sandbox',
      mandate: signed,
      mandateSignature: signature,
    });

    expect(result.settled).toBe(true);
    expect(result.transaction?.mandateId).toBe(signed.mandateId);
    expect(result.transaction?.mandateHash).toBe(mandateFingerprint(signed));
    expect(result.transaction?.mandatePurpose).toBe(signed.purpose);
    expect(result.transaction?.policyChecks.some((c) => c.rule === 'AP2 Mandate' && c.passed)).toBe(true);
  });

  it('blocks a payment the mandate does not cover, before any money moves', async () => {
    const { engine, buyer, listing } = await world();
    const challenge = engine.createX402Challenge(listing.id);
    const before = engine.getEntity(buyer.entity.id).tusd8BalanceMicro;

    // A ceiling below the price: the principal did not authorise this amount.
    const signed = mandateFor(challenge, buyer, { maxAmountMicro: challenge.amountMicro - 1 });
    const signature = await sign(signed);

    const result = await engine.settleX402Payment({
      resourceId: listing.id,
      entityId: buyer.entity.id,
      agentId: buyer.managerAgent.agentId,
      paymentId: challenge.paymentId,
      settlementMode: 'sandbox',
      mandate: signed,
      mandateSignature: signature,
    });

    expect(result.settled).toBe(false);
    expect(result.reason).toMatch(/amount-exceeds-mandate/);
    expect(result.transaction?.status).toBe('blocked');
    expect(engine.getEntity(buyer.entity.id).tusd8BalanceMicro).toBe(before);
  });

  it('blocks a forged mandate signed by someone other than the principal', async () => {
    const { engine, buyer, listing } = await world();
    const challenge = engine.createX402Challenge(listing.id);
    const signed = mandateFor(challenge, buyer, { issuer: stranger.address });
    const { domain, types, primaryType, message } = ap2MandateTypedData(signed);
    const signature = await stranger.signTypedData({ domain, types, primaryType, message });

    const result = await engine.settleX402Payment({
      resourceId: listing.id,
      entityId: buyer.entity.id,
      agentId: buyer.managerAgent.agentId,
      paymentId: challenge.paymentId,
      settlementMode: 'sandbox',
      mandate: signed,
      mandateSignature: signature,
    });

    expect(result.settled).toBe(false);
    expect(result.reason).toMatch(/issuer-mismatch/);
  });

  it('blocks a replay of the same mandate for a second payment', async () => {
    const { engine, buyer, listing } = await world();
    const first = engine.createX402Challenge(listing.id);
    const signed = mandateFor(first, buyer);
    const signature = await sign(signed);

    const settle = (paymentId: string) =>
      engine.settleX402Payment({
        resourceId: listing.id,
        entityId: buyer.entity.id,
        agentId: buyer.managerAgent.agentId,
        paymentId,
        settlementMode: 'sandbox',
        mandate: signed,
        mandateSignature: signature,
      });

    expect((await settle(first.paymentId)).settled).toBe(true);

    const second = engine.createX402Challenge(listing.id);
    const replay = await settle(second.paymentId);
    expect(replay.settled).toBe(false);
    expect(replay.reason).toMatch(/nonce-reused/);
  });

  it('requires a mandate when the entity says so, and takes the requirement from the policy patch', async () => {
    const { engine, buyer, listing } = await world();
    await engine.updateEntityPolicy(buyer.entity.id, { requirePaymentMandate: true });
    expect(engine.getEntity(buyer.entity.id).requirePaymentMandate).toBe(true);

    const challenge = engine.createX402Challenge(listing.id);
    const result = await engine.settleX402Payment({
      resourceId: listing.id,
      entityId: buyer.entity.id,
      agentId: buyer.managerAgent.agentId,
      paymentId: challenge.paymentId,
      settlementMode: 'sandbox',
    });

    expect(result.settled).toBe(false);
    expect(result.reason).toMatch(/mandate-required/);
  });
});
