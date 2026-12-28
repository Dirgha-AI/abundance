/**
 * x402 extensions — payment-identifier, offer-receipt, bazaar.
 *
 * These tests pin the wire shapes the specs define: the payment-identifier
 * idempotency table (new / replay / conflict / required-missing), EIP-712
 * signed offers and receipts verified with the reference verifier, and the
 * bazaar discovery extension plus its EXTENSION-RESPONSES sidechannel.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Network, PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import {
  extractReceiptPayload,
  verifyOfferSignatureEIP712,
  verifyReceiptSignatureEIP712,
  type EIP712SignedOffer,
  type EIP712SignedReceipt,
} from '@x402/extensions/offer-receipt';
import {
  InMemoryX402IdempotencyStore,
  PAYMENT_IDENTIFIER,
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
  isValidPaymentId,
  payloadDigest,
  paymentFingerprint,
  paymentIdentifierProblem,
} from '../../src/payments/x402-payment-identifier.js';
import {
  builderCodeEchoProblem,
  builderCodeExtensionFromEnv,
} from '../../src/payments/builder-code.js';
import {
  offerReceiptConfigFromEnv,
  offerReceiptExtensionForChallenge,
  offerReceiptExtensionForSettlement,
} from '../../src/payments/x402-offer-receipt.js';
import {
  BAZAAR_EXTENSION,
  DISCOVERY_CATALOG_MAX_ENTRIES,
  EXTENSION_RESPONSES_HEADER,
  MAX_DISCOVERY_DESCRIPTION_LEN,
  X402DiscoveryCatalog,
  bazaarExtensionForResource,
  catalogEntryFromBazaar,
  decodeExtensionResponses,
  encodeExtensionResponses,
  processBazaarPayload,
} from '../../src/payments/x402-bazaar.js';

const OFFER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const OFFER_ADDRESS = privateKeyToAccount(OFFER_KEY).address;
const RESOURCE_URL = 'https://treasury.example/api/x402/resource/mkt-charge-bay-12';
const RESOURCE_PATH = '/api/x402/resource/mkt-charge-bay-12';
const PAY_TO = '0x00000000000000000000000000000000000000AA';
const ASSET = '0x456569838f1d43009A91ebA4263147Afd7233483';

const requirements: PaymentRequirements = {
  scheme: 'exact',
  network: 'eip155:44005' as Network,
  asset: ASSET,
  amount: '500000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: 'tUSD8', version: '2' },
};

const paymentRequired: PaymentRequired = {
  x402Version: 2,
  error: 'Payment required',
  resource: {
    url: RESOURCE_URL,
    description: 'Autonomous Charge Bay Time',
    mimeType: 'application/json',
  },
  accepts: [requirements],
};

describe('payment-identifier extension', () => {
  it('declares the extension with the spec schema and required flag', () => {
    const declared = declarePaymentIdentifierExtension();
    expect(declared[PAYMENT_IDENTIFIER].info).toEqual({ required: false });
    expect(declared[PAYMENT_IDENTIFIER].schema).toMatchObject({
      type: 'object',
      properties: {
        required: { type: 'boolean' },
        id: { type: 'string', minLength: 16, maxLength: 128 },
      },
      required: ['required'],
    });
    expect(declarePaymentIdentifierExtension(true)[PAYMENT_IDENTIFIER].info).toEqual({ required: true });
  });

  it('validates id length and characters', () => {
    expect(isValidPaymentId('pay_7d5d747be160e280504c099d984bcfe0')).toBe(true);
    expect(isValidPaymentId('a'.repeat(16))).toBe(true);
    expect(isValidPaymentId('a'.repeat(128))).toBe(true);
    expect(isValidPaymentId('a'.repeat(15))).toBe(false);
    expect(isValidPaymentId('a'.repeat(129))).toBe(false);
    expect(isValidPaymentId('pay_has spaces_123456')).toBe(false);
    expect(isValidPaymentId('pay_has/slash_123456')).toBe(false);
    expect(isValidPaymentId(42)).toBe(false);
  });

  it('extracts the id from a payload and enforces required/malformed as 400', () => {
    const withId = (id: string, required = false): PaymentPayload =>
      ({
        x402Version: 2,
        accepted: requirements,
        payload: {},
        extensions: { [PAYMENT_IDENTIFIER]: { info: { required, id } } },
      }) as unknown as PaymentPayload;
    const withoutId = (required = false): PaymentPayload =>
      ({
        x402Version: 2,
        accepted: requirements,
        payload: {},
        extensions: { [PAYMENT_IDENTIFIER]: { info: { required } } },
      }) as unknown as PaymentPayload;

    const good = extractPaymentIdentifier(withId('pay_7d5d747be160e280504c099d984bcfe0'));
    expect(good).toEqual({
      present: true,
      id: 'pay_7d5d747be160e280504c099d984bcfe0',
      required: false,
      valid: true,
    });
    expect(paymentIdentifierProblem(good)).toBeNull();

    const optionalMissing = extractPaymentIdentifier(withoutId(false));
    expect(optionalMissing.present).toBe(false);
    expect(paymentIdentifierProblem(optionalMissing)).toBeNull();

    const requiredMissing = extractPaymentIdentifier(withoutId(true));
    expect(paymentIdentifierProblem(requiredMissing)).toMatchObject({
      status: 400,
      error: 'invalid_payment_identifier',
    });
    expect(paymentIdentifierProblem(extractPaymentIdentifier(undefined), true)).toMatchObject({
      status: 400,
    });

    const malformed = extractPaymentIdentifier(withId('short'));
    expect(malformed.valid).toBe(false);
    expect(paymentIdentifierProblem(malformed)).toMatchObject({
      status: 400,
      error: 'invalid_payment_identifier',
    });
  });

  it('fingerprints the paid operation and ignores address casing', () => {
    const base = {
      scheme: 'exact',
      network: 'eip155:44005',
      asset: ASSET,
      amount: '500000',
      payTo: PAY_TO,
      resource: RESOURCE_PATH,
      method: 'GET',
    };
    const fp = paymentFingerprint(base);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentFingerprint({ ...base, asset: ASSET.toLowerCase(), payTo: PAY_TO.toLowerCase() })).toBe(fp);
    expect(paymentFingerprint({ ...base, amount: '500001' })).not.toBe(fp);
    expect(paymentFingerprint({ ...base, payTo: '0x00000000000000000000000000000000000000BB' })).not.toBe(fp);
    expect(paymentFingerprint({ ...base, network: 'eip155:8453' })).not.toBe(fp);
    expect(paymentFingerprint({ ...base, resource: '/api/x402/resource/other' })).not.toBe(fp);
    expect(paymentFingerprint({ ...base, operationId: 'order-1' })).not.toBe(fp);
    // The signed payload is bound into the fingerprint: a different payment
    // with the same id is a conflict, not a cache hit.
    expect(paymentFingerprint({ ...base, payloadDigest: 'a'.repeat(64) })).not.toBe(
      paymentFingerprint({ ...base, payloadDigest: 'b'.repeat(64) })
    );
    expect(
      payloadDigest({ x402Version: 2, payload: { signature: '0x1' } } as never)
    ).not.toBe(payloadDigest({ x402Version: 2, payload: { signature: '0x2' } } as never));
  });

  it('lets a retry take over a stale in-flight claim', async () => {
    const store = new InMemoryX402IdempotencyStore(0);
    const scope = 'resource:mkt-charge-bay-12';
    const id = 'pay_stale_claim_00000000000000000000';
    expect(await store.claim(scope, id, 'fp-1')).toEqual({ kind: 'new' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await store.claim(scope, id, 'fp-2')).toEqual({ kind: 'new' });
  });

  it('ignores a completion from a stale claim that was taken over', async () => {
    // Fake the clock so the stale window is deterministic (a real sleep can
    // cross a millisecond boundary and flake the in_progress assertion).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = new InMemoryX402IdempotencyStore(0);
      const scope = 'resource:mkt-charge-bay-12';
      const id = 'pay_stale_complete_0000000000000000';
      expect(await store.claim(scope, id, 'fp-1')).toEqual({ kind: 'new' });
      // A retry takes over the stale claim with different terms.
      vi.setSystemTime(new Date('2026-01-01T00:00:00.005Z'));
      expect(await store.claim(scope, id, 'fp-2')).toEqual({ kind: 'new' });
      // The slow original request finishing with the old fingerprint must not
      // clobber the new claim's row.
      await store.complete(scope, id, {
        fingerprint: 'fp-1',
        status: 200,
        body: { stale: true },
        createdAt: new Date().toISOString(),
      });
      // Still at T+5ms: inside the new claim's stale window.
      expect(await store.claim(scope, id, 'fp-2')).toEqual({ kind: 'in_progress' });
      // The current claim can still complete and replays its own response.
      await store.complete(scope, id, {
        fingerprint: 'fp-2',
        status: 200,
        body: { fresh: true },
        createdAt: new Date().toISOString(),
      });
      expect(await store.claim(scope, id, 'fp-2')).toMatchObject({
        kind: 'replay',
        record: { fingerprint: 'fp-2', body: { fresh: true } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('implements new / replay / conflict / in-progress semantics', async () => {
    const store = new InMemoryX402IdempotencyStore();
    const scope = 'resource:mkt-charge-bay-12';
    const id = 'pay_7d5d747be160e280504c099d984bcfe0';
    const fp = paymentFingerprint({
      scheme: 'exact',
      network: 'eip155:44005',
      asset: ASSET,
      amount: '500000',
      payTo: PAY_TO,
      resource: RESOURCE_PATH,
    });

    expect(await store.claim(scope, id, fp)).toEqual({ kind: 'new' });
    expect(await store.claim(scope, id, fp)).toEqual({ kind: 'in_progress' });
    expect(await store.claim(scope, id, 'different-fingerprint')).toMatchObject({ kind: 'conflict' });

    const record = { fingerprint: fp, status: 200, body: { settled: true }, createdAt: new Date().toISOString() };
    await store.complete(scope, id, record);
    expect(await store.claim(scope, id, fp)).toEqual({ kind: 'replay', record });
    expect(await store.claim(scope, id, 'different-fingerprint')).toMatchObject({ kind: 'conflict' });

    // A different scope is a different key space.
    expect(await store.claim('resource:other', id, fp)).toEqual({ kind: 'new' });

    // Releasing an in-flight claim lets the client retry.
    const retryId = 'pay_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    expect(await store.claim(scope, retryId, fp)).toEqual({ kind: 'new' });
    await store.release(scope, retryId);
    expect(await store.claim(scope, retryId, fp)).toEqual({ kind: 'new' });
  });
});

describe('offer-receipt extension', () => {
  it('stays off without a key and rejects a malformed key', () => {
    expect(offerReceiptConfigFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(() =>
      offerReceiptConfigFromEnv({ X402_OFFER_RECEIPT_PRIVATE_KEY: 'not-a-key' } as NodeJS.ProcessEnv)
    ).toThrow(/32-byte hex private key/);
  });

  it('signs one EIP-712 offer per accepts entry that verifies to the configured signer', async () => {
    const config = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
    } as NodeJS.ProcessEnv)!;
    expect(config.signerAddress).toBe(OFFER_ADDRESS);

    const extension = await offerReceiptExtensionForChallenge(config, {
      resourceUrl: RESOURCE_URL,
      paymentRequired,
      requirements: [requirements],
    });
    expect(extension).toBeDefined();
    const offerReceipt = extension!['offer-receipt'] as {
      info: { offers: EIP712SignedOffer[] };
      schema: Record<string, unknown>;
    };
    expect(offerReceipt.info.offers).toHaveLength(1);
    expect(offerReceipt.schema).toMatchObject({ type: 'object', required: ['offers'] });

    const offer = offerReceipt.info.offers[0];
    expect(offer.format).toBe('eip712');
    expect(offer.acceptIndex).toBe(0);
    expect(offer.payload).toMatchObject({
      version: 1,
      resourceUrl: RESOURCE_URL,
      scheme: 'exact',
      network: 'eip155:44005',
      asset: ASSET,
      payTo: PAY_TO,
      amount: '500000',
    });
    expect(offer.payload.validUntil).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const verified = await verifyOfferSignatureEIP712(offer);
    expect(verified.signer.toLowerCase()).toBe(OFFER_ADDRESS.toLowerCase());
    expect(verified.payload).toEqual(offer.payload);
  });

  it('signs a privacy-minimal receipt on settlement and includes the tx only when configured', async () => {
    const payload = {
      x402Version: 2,
      accepted: requirements,
      payload: {},
    } as unknown as PaymentPayload;
    const settleResult = {
      success: true,
      transaction: `0x${'ab'.repeat(32)}`,
      network: 'eip155:44005',
      payer: '0x857b06519E91e3A54538791bDbb0E22373e36b66',
    };

    const minimal = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
    } as NodeJS.ProcessEnv)!;
    const minimalExt = await offerReceiptExtensionForSettlement(minimal, {
      resourceUrl: RESOURCE_URL,
      paymentPayload: payload,
      requirements,
      result: settleResult as never,
    });
    const minimalReceipt = (minimalExt!['offer-receipt'] as { info: { receipt: EIP712SignedReceipt } }).info
      .receipt;
    expect(minimalReceipt.format).toBe('eip712');
    const minimalVerified = await verifyReceiptSignatureEIP712(minimalReceipt);
    expect(minimalVerified.signer.toLowerCase()).toBe(OFFER_ADDRESS.toLowerCase());
    expect(minimalVerified.payload).toMatchObject({
      version: 1,
      network: 'eip155:44005',
      resourceUrl: RESOURCE_URL,
      payer: settleResult.payer,
      transaction: '',
    });
    expect(minimalVerified.payload.issuedAt).toBeGreaterThan(0);

    const withTx = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
      X402_OFFER_RECEIPT_INCLUDE_TX: '1',
    } as NodeJS.ProcessEnv)!;
    const withTxExt = await offerReceiptExtensionForSettlement(withTx, {
      resourceUrl: RESOURCE_URL,
      paymentPayload: payload,
      requirements,
      result: settleResult as never,
    });
    const withTxReceipt = (withTxExt!['offer-receipt'] as { info: { receipt: EIP712SignedReceipt } }).info
      .receipt;
    expect(extractReceiptPayload(withTxReceipt).transaction).toBe(settleResult.transaction);
  });

  it('produces no receipt for a failed settlement', async () => {
    const config = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
    } as NodeJS.ProcessEnv)!;
    const result = await offerReceiptExtensionForSettlement(config, {
      resourceUrl: RESOURCE_URL,
      paymentPayload: { x402Version: 2, accepted: requirements, payload: {} } as unknown as PaymentPayload,
      requirements,
      result: { success: false, errorReason: 'unexpected_settle_error', transaction: '', network: 'eip155:44005' } as never,
    });
    expect(result).toBeUndefined();
  });
});

describe('bazaar extension', () => {
  it('declares the GET resource with input method, path params and output example', () => {
    const extension = bazaarExtensionForResource({
      resourceUrl: RESOURCE_URL,
      path: RESOURCE_PATH,
      routePattern: '/api/x402/resource/:id',
      outputExample: { settled: true, resource: { id: 'mkt-charge-bay-12' } },
    });
    const bazaar = extension[BAZAAR_EXTENSION] as {
      info: { input: { type: string; method: string; pathParams?: Record<string, string> }; output: { type: string; example: unknown } };
      schema: Record<string, unknown>;
      routeTemplate?: string;
    };
    expect(bazaar.info.input).toMatchObject({
      type: 'http',
      method: 'GET',
      pathParams: { id: 'mkt-charge-bay-12' },
    });
    expect(bazaar.info.output).toMatchObject({
      type: 'json',
      example: { settled: true, resource: { id: 'mkt-charge-bay-12' } },
    });
    expect(bazaar.routeTemplate).toBe('/api/x402/resource/:id');
    expect(bazaar.schema).toMatchObject({ type: 'object', required: ['input'] });
  });

  it('accepts a valid echoed extension and rejects a malformed one', () => {
    const extension = bazaarExtensionForResource({
      resourceUrl: RESOURCE_URL,
      path: RESOURCE_PATH,
      routePattern: '/api/x402/resource/:id',
      outputExample: { ok: true },
    });
    const validPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: {},
      extensions: extension,
    } as unknown as PaymentPayload;
    const valid = processBazaarPayload(validPayload);
    expect(valid.extensionResponses).toEqual({ bazaar: { status: 'success' } });
    expect(valid.discovery?.info).toMatchObject({ input: { type: 'http', method: 'GET' } });

    const invalidPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: {},
      extensions: { bazaar: { info: { input: { type: 'http', method: 'TRACE' } }, schema: {} } },
    } as unknown as PaymentPayload;
    const invalid = processBazaarPayload(invalidPayload);
    expect(invalid.discovery).toBeUndefined();
    expect(invalid.extensionResponses).toMatchObject({
      bazaar: { status: 'rejected', rejectedReason: expect.any(String) },
    });

    expect(processBazaarPayload({ x402Version: 2, accepted: requirements, payload: {} } as unknown as PaymentPayload)).toEqual({});
  });

  it('encodes EXTENSION-RESPONSES as base64 JSON matching the spec example', () => {
    const header = encodeExtensionResponses({ bazaar: { status: 'success' } });
    expect(header).toBe('eyJiYXphYXIiOnsic3RhdHVzIjoic3VjY2VzcyJ9fQ==');
    expect(decodeExtensionResponses(header)).toEqual({ bazaar: { status: 'success' } });
    expect(EXTENSION_RESPONSES_HEADER).toBe('EXTENSION-RESPONSES');
  });

  it('lists, filters, paginates and searches the discovery catalog', () => {
    const catalog = new X402DiscoveryCatalog();
    const entry = (id: string, overrides: Partial<Parameters<typeof catalog.upsert>[0]> = {}) =>
      catalogEntryFromBazaar({
        resourceUrl: `https://treasury.example/api/x402/resource/${id}`,
        description: `Resource ${id}`,
        mimeType: 'application/json',
        serviceName: 'Abundance Bank',
        tags: ['robotics'],
        accepts: [requirements],
        extension: { info: { input: { type: 'http', method: 'GET' }, output: { type: 'json' } } as never },
        ...overrides,
      });
    catalog.upsert(entry('charge-bay'));
    catalog.upsert(entry('gpu-hour', { description: 'Rent a GPU hour', tags: ['compute'] }));
    catalog.upsert(
      catalogEntryFromBazaar({
        resourceUrl: 'https://treasury.example/api/x402/resource/weather',
        description: 'Weather feed',
        accepts: [{ ...requirements, network: 'eip155:8453' as Network, scheme: 'upto' }],
        extension: { info: { input: { type: 'http', method: 'GET' }, output: { type: 'json' } } as never },
      })
    );

    const all = catalog.list();
    expect(all.x402Version).toBe(2);
    expect(all.pagination).toEqual({ limit: 20, offset: 0, total: 3 });
    expect(all.items.map((i) => i.resource)).toHaveLength(3);

    const page = catalog.list({ limit: 1, offset: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.pagination).toEqual({ limit: 1, offset: 1, total: 3 });

    expect(catalog.list({ network: 'eip155:8453' }).items).toHaveLength(1);
    expect(catalog.list({ scheme: 'upto' }).items).toHaveLength(1);
    expect(catalog.list({ payTo: PAY_TO.toLowerCase() }).items).toHaveLength(3);
    expect(catalog.list({ extensions: 'bazaar' }).items).toHaveLength(3);
    expect(catalog.list({ extensions: 'other' }).items).toHaveLength(0);
    expect(catalog.list({ type: 'mcp' }).items).toHaveLength(0);

    const search = catalog.search({ query: 'gpu compute' });
    expect(search.resources.map((r) => r.resource)).toEqual([
      'https://treasury.example/api/x402/resource/gpu-hour',
    ]);
    expect(search.partialResults).toBeUndefined();
    expect(search.pagination).toBeNull();

    const truncated = catalog.search({ query: 'resource', limit: 1 });
    expect(truncated.resources).toHaveLength(1);
    expect(truncated.partialResults).toBe(true);

    // Live entries merge with cataloged ones; a live treasury listing always
    // wins over a cataloged entry for the same resource.
    const live = entry('live-only', { description: 'Live treasury listing' });
    expect(catalog.list({}, [live]).pagination.total).toBe(4);
    catalog.upsert(entry('live-only', { description: 'Cataloged override' }));
    const merged = catalog.list({}, [live]).items.find((i) => i.resource.endsWith('/live-only'));
    expect(merged?.description).toBe('Live treasury listing');
  });

  it('bounds catalog growth with oldest-first eviction', () => {
    expect(DISCOVERY_CATALOG_MAX_ENTRIES).toBe(500);
    const catalog = new X402DiscoveryCatalog(3);
    const entry = (id: string) =>
      catalogEntryFromBazaar({
        resourceUrl: `https://treasury.example/api/x402/resource/${id}`,
        accepts: [requirements],
        extension: { info: { input: { type: 'http', method: 'GET' }, output: { type: 'json' } } as never },
      });
    catalog.upsert(entry('a'));
    catalog.upsert(entry('b'));
    catalog.upsert(entry('c'));
    // Re-inserting refreshes recency, so 'b' becomes the oldest.
    catalog.upsert(entry('a'));
    catalog.upsert(entry('d'));
    expect(catalog.size()).toBe(3);
    const resources = catalog.all().map((e) => e.resource);
    expect(resources.sort()).toEqual([
      'https://treasury.example/api/x402/resource/a',
      'https://treasury.example/api/x402/resource/c',
      'https://treasury.example/api/x402/resource/d',
    ]);
    expect(() => new X402DiscoveryCatalog(0)).toThrow(/positive integer/);
  });

  it('clamps and sanitizes client-supplied description and mimeType', () => {
    const entry = catalogEntryFromBazaar({
      resourceUrl: 'https://treasury.example/api/x402/resource/weather',
      description: `Weather\u0000 feed ${'x'.repeat(MAX_DISCOVERY_DESCRIPTION_LEN + 50)}`,
      mimeType: 'text/html',
      accepts: [requirements],
      extension: { info: { input: { type: 'http', method: 'GET' } } as never },
    });
    expect(entry.description).toHaveLength(MAX_DISCOVERY_DESCRIPTION_LEN);
    expect(entry.description).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(entry.mimeType).toBeUndefined();

    const allowed = catalogEntryFromBazaar({
      resourceUrl: 'https://treasury.example/api/x402/resource/feed',
      description: '  Feed  ',
      mimeType: 'Application/JSON; charset=utf-8',
      accepts: [requirements],
      extension: { info: { input: { type: 'http', method: 'GET' } } as never },
    });
    expect(allowed.description).toBe('Feed');
    expect(allowed.mimeType).toBe('application/json');
  });
});

describe('builder-code echo validation', () => {
  it('rejects a mismatched app code and an over-budget service list', () => {
    const declared = builderCodeExtensionFromEnv({ BASE_BUILDER_CODE: 'my_app' } as NodeJS.ProcessEnv);
    const payload = (info: Record<string, unknown>) =>
      ({ x402Version: 2, extensions: { 'builder-code': { info } } }) as never;

    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', s: 'svc_one' }))).toBeNull();
    expect(builderCodeEchoProblem(declared, payload({ a: 'other_app' }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(builderCodeEchoProblem(undefined, payload({ a: 'my_app' }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(
      builderCodeEchoProblem(
        declared,
        payload({ a: 'my_app', s: Array.from({ length: 11 }, (_, i) => `svc_${i}`) })
      )
    ).toMatchObject({ code: 'extension_echo_mismatch' });
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app' }))).toBeNull();
  });

  it('rejects echoed settlement metadata and wallet codes the encoder would reject', () => {
    const declared = builderCodeExtensionFromEnv({ BASE_BUILDER_CODE: 'my_app' } as NodeJS.ProcessEnv);
    const payload = (info: Record<string, unknown>) =>
      ({ x402Version: 2, extensions: { 'builder-code': { info } } }) as never;

    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', m: { x402_trace: 'ok' } }))).toBeNull();
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', m: { not_x402: 'nope' } }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', m: ['x402_trace'] }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', m: { x402_amount: -1 } }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', w: 'BAD CODE' }))).toMatchObject({
      code: 'extension_echo_mismatch',
    });
    expect(builderCodeEchoProblem(declared, payload({ a: 'my_app', w: 'fac_one' }))).toBeNull();
  });

  it('rejects more than five server-declared service codes instead of truncating', () => {
    expect(() =>
      builderCodeExtensionFromEnv({
        BASE_BUILDER_CODE: 'my_app',
        X402_SERVICE_BUILDER_CODES: Array.from({ length: 6 }, (_, i) => `svc_${i}`).join(','),
      } as NodeJS.ProcessEnv)
    ).toThrow(/exceeds 5 service codes/);
  });
});
