/**
 * x402 extensions over the HTTP surface: challenge declarations, the
 * payment-identifier idempotency table, signed offers/receipts, bazaar
 * discovery + EXTENSION-RESPONSES, and builder-code declaration.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { encodeErrorResult, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { verifyOfferSignatureEIP712, verifyReceiptSignatureEIP712 } from '@x402/extensions/offer-receipt';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { ComplianceService } from '../../src/compliance/service.js';
import { createBankRouter, type X402RouteConfig } from '../../src/routes/bank.js';
import { AEVUM_NETWORK, type X402Challenge } from '../../src/bank/types.js';
import {
  X402V2Adapter,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  PAYMENT_RESPONSE_HEADER,
  type Eip3009Capability,
  type X402FacilitatorSigner,
} from '../../src/payments/x402-v2.js';
import { x402ReplayRegistry } from '../../src/payments/x402-replay.js';
import { x402IdempotencyStore } from '../../src/payments/x402-payment-identifier.js';
import { offerReceiptConfigFromEnv } from '../../src/payments/x402-offer-receipt.js';
import {
  EXTENSION_RESPONSES_HEADER,
  MAX_DISCOVERY_DESCRIPTION_LEN,
  X402DiscoveryCatalog,
  catalogEntryFromBazaar,
  decodeExtensionResponses,
} from '../../src/payments/x402-bazaar.js';

const AMR_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const OFFER_KEY = '0x00000000000000000000000000000000000000000000000000000000000000f2' as Hex;
const OFFER_ADDRESS = privateKeyToAccount(OFFER_KEY).address;
const FACILITATOR_KEY = '0x00000000000000000000000000000000000000000000000000000000000000f1' as Hex;
const FACILITATOR_ADDRESS = privateKeyToAccount(FACILITATOR_KEY).address;
const SETTLEMENT_TOKEN = AEVUM_NETWORK.tusd8Contract;
const RESOURCE_ID = 'mkt-charge-bay-12';
const ENTITY_ID = 'ent-helios-aic';
const TX_HASH = `0x${'ab'.repeat(32)}` as Hex;
const PAYMENT_ID = 'pay_7d5d747be160e280504c099d984bcfe0';

const TRANSFER_WITH_AUTHORIZATION = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

function stubSigner(): X402FacilitatorSigner {
  return {
    getAddresses: () => [FACILITATOR_ADDRESS],
    readContract: async () => undefined,
    verifyTypedData: async () => false,
    writeContract: async () => TX_HASH,
    sendTransaction: async () => TX_HASH,
    waitForTransactionReceipt: async () => ({ status: 'success' }),
    getCode: async ({ address }) =>
      address.toLowerCase() === SETTLEMENT_TOKEN.toLowerCase() ? '0x6080604052348015' : '0x',
  };
}

function stubClient(capability: Eip3009Capability = { supported: true, evidence: 'test' }): PublicClient {
  return {
    readContract: async (args: { functionName: string }) =>
      args.functionName === 'name' ? 'tUSD8' : args.functionName === 'version' ? '2' : undefined,
    request: async () => {
      if (capability.supported) {
        throw {
          data: encodeErrorResult({
            abi: parseAbi(['error Error(string)']),
            errorName: 'Error',
            args: ['ECRecover: invalid signature'],
          }),
        };
      }
      throw { data: '0x' };
    },
  } as unknown as PublicClient;
}

function makeAdapter() {
  return new X402V2Adapter({
    chain: 'qday-aevum',
    publicClient: stubClient(),
    publicClients: { base: stubClient() },
    signer: stubSigner(),
  });
}

async function signedPayload(
  requirements: PaymentRequirements,
  options: { paymentId?: string; extensions?: Record<string, unknown>; resource?: Record<string, unknown> } = {}
): Promise<PaymentPayload> {
  const account = privateKeyToAccount(AMR_PRIVATE_KEY);
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: requirements.payTo as Address,
    value: requirements.amount,
    validAfter: String(now - 60),
    validBefore: String(now + 600),
    nonce: `0x${Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}` as Hex,
  };
  const signature = await account.signTypedData({
    domain: {
      name: String(requirements.extra?.name),
      version: String(requirements.extra?.version),
      chainId: AEVUM_NETWORK.chainId,
      verifyingContract: requirements.asset as Address,
    },
    types: TRANSFER_WITH_AUTHORIZATION,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });
  return {
    x402Version: 2,
    ...(options.resource ? { resource: options.resource } : {}),
    accepted: requirements,
    payload: { signature, authorization },
    ...(options.paymentId || options.extensions
      ? {
          extensions: {
            ...(options.paymentId
              ? { 'payment-identifier': { info: { required: false, id: options.paymentId } } }
              : {}),
            ...(options.extensions ?? {}),
          },
        }
      : {}),
  } as unknown as PaymentPayload;
}

function makeApp(config: X402RouteConfig = {}) {
  const bank = AbundanceBankEngine.withDemoState();
  const adapter = makeAdapter();
  const comp = new ComplianceService(
    (null as unknown) as import('../../src/db/ledger.js').LedgerService
  );
  const app = createBankRouter(bank, undefined, undefined, comp, config, adapter);
  return { bank, adapter, comp, app };
}

/** A valid bazaar discovery extension (`info` + `schema`) for facilitator tests. */
function validBazaarExtension() {
  return {
    info: {
      input: { type: 'http', method: 'GET' },
      output: { type: 'json', example: { ok: true } },
    },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        input: {
          type: 'object',
          properties: {
            type: { type: 'string', const: 'http' },
            method: { type: 'string', enum: ['GET'] },
          },
          required: ['type', 'method'],
        },
        output: { type: 'object', properties: { type: { type: 'string' } }, required: ['type'] },
      },
      required: ['input'],
    },
  };
}

async function sandboxToken(app: ReturnType<typeof createBankRouter>): Promise<string> {
  const login = await app.request('/api/auth/sandbox', { method: 'POST' });
  return ((await login.json()) as { token: string }).token;
}

async function challengeFor(app: ReturnType<typeof createBankRouter>): Promise<PaymentRequirements[]> {
  const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
  expect(response.status).toBe(402);
  const paymentRequired = decodePaymentRequiredHeader(response.headers.get(PAYMENT_REQUIRED_HEADER)!);
  return paymentRequired.accepts;
}

describe('x402 challenge extensions', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  beforeEach(() => {
    x402ReplayRegistry.reset();
    x402IdempotencyStore.reset();
  });

  it('declares payment-identifier and bazaar on the 402 challenge', async () => {
    const { app } = makeApp();
    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    expect(response.status).toBe(402);
    const paymentRequired = decodePaymentRequiredHeader(response.headers.get(PAYMENT_REQUIRED_HEADER)!);
    expect(paymentRequired.extensions?.['payment-identifier']).toMatchObject({
      info: { required: false },
      schema: { type: 'object', required: ['required'] },
    });
    const bazaar = paymentRequired.extensions?.bazaar as {
      info: { input: { type: string; method: string; pathParams?: Record<string, string> } };
      routeTemplate?: string;
    };
    expect(bazaar.info.input).toMatchObject({
      type: 'http',
      method: 'GET',
      pathParams: { id: RESOURCE_ID },
    });
    expect(bazaar.routeTemplate).toBe('/api/x402/resource/:id');
  });

  it('adds signed offers when offer-receipt is configured', async () => {
    const offerReceipt = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
    } as NodeJS.ProcessEnv)!;
    const { app } = makeApp({ offerReceipt });
    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(response.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const offers = (paymentRequired.extensions?.['offer-receipt'] as { info: { offers: unknown[] } }).info
      .offers;
    expect(offers).toHaveLength(paymentRequired.accepts.length);
    const verified = await verifyOfferSignatureEIP712(offers[0] as never);
    expect(verified.signer.toLowerCase()).toBe(OFFER_ADDRESS.toLowerCase());
    expect(verified.payload.amount).toBe(paymentRequired.accepts[0].amount);
  });

  it('declares builder-code when BASE_BUILDER_CODE is set and lists extensions in /supported', async () => {
    process.env.BASE_BUILDER_CODE = 'my_app';
    const offerReceipt = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
    } as NodeJS.ProcessEnv)!;
    const { app } = makeApp({ offerReceipt });
    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(response.headers.get(PAYMENT_REQUIRED_HEADER)!);
    expect(paymentRequired.extensions?.['builder-code']).toMatchObject({ info: { a: 'my_app' } });
    // x402 HTTP transport: the encoded PAYMENT-REQUIRED header stays <= 8190 bytes.
    expect((response.headers.get(PAYMENT_REQUIRED_HEADER) ?? '').length).toBeLessThanOrEqual(8190);

    const supported = (await (await app.request('/api/x402/supported')).json()) as {
      extensions: string[];
    };
    expect(supported.extensions).toEqual(
      expect.arrayContaining(['payment-identifier', 'bazaar', 'offer-receipt', 'builder-code'])
    );
  });
});

describe('payment-identifier over the resource route', () => {
  beforeEach(() => {
    x402ReplayRegistry.reset();
    x402IdempotencyStore.reset();
  });

  it('settles once, replays the cached response for the same id, and conflicts on different terms', async () => {
    const { app, bank } = makeApp();
    const token = await sandboxToken(app);
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
    const base = accepts.find((a) => a.network !== aevum.network)!;
    const before = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;

    const payload = await signedPayload(aevum, { paymentId: PAYMENT_ID });
    const first = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(payload),
      },
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(first.headers.get(PAYMENT_RESPONSE_HEADER)).toBeTruthy();
    const afterFirst = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;
    expect(afterFirst).toBe(before - Number(aevum.amount));

    // Same id, same payload: cached response, no second debit, no second settlement.
    const replay = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(payload),
      },
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    expect(replay.headers.get(PAYMENT_RESPONSE_HEADER)).toBe(first.headers.get(PAYMENT_RESPONSE_HEADER));
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(afterFirst);

    // Same id, different payment payload (new nonce/signature, same terms):
    // 409 Conflict — a cached response is only replayed to the same payment.
    const otherPayload = await signedPayload(aevum, { paymentId: PAYMENT_ID });
    const payloadConflict = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(otherPayload),
      },
    });
    expect(payloadConflict.status).toBe(409);
    expect(await payloadConflict.json()).toMatchObject({ error: 'payment_identifier_conflict' });
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(afterFirst);

    // Same id, different terms (another network): 409 Conflict, no debit.
    const otherTerms = await signedPayload(base, { paymentId: PAYMENT_ID });
    const conflict = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(otherTerms),
      },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: 'payment_identifier_conflict' });
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(afterFirst);
  });

  it('rejects a builder-code echo that does not match the declared app code', async () => {
    process.env.BASE_BUILDER_CODE = 'my_app';
    try {
      const { app } = makeApp();
      const token = await sandboxToken(app);
      const accepts = await challengeFor(app);
      const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
      const payload = await signedPayload(aevum, {
        paymentId: PAYMENT_ID,
        extensions: { 'builder-code': { info: { a: 'other_app' } } },
      });
      const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(payload),
        },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'extension_echo_mismatch' });
    } finally {
      delete process.env.BASE_BUILDER_CODE;
    }
  });

  it('rejects a malformed id with 400 and a missing required id with 400', async () => {
    const { app } = makeApp();
    const token = await sandboxToken(app);
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;

    const malformed = await signedPayload(aevum, { paymentId: 'short' });
    const bad = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(malformed),
      },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: 'invalid_payment_identifier' });

    const requiredApp = makeApp({ requirePaymentIdentifier: true });
    const requiredToken = await sandboxToken(requiredApp.app);
    const requiredAccepts = await challengeFor(requiredApp.app);
    const requiredAevum = requiredAccepts.find(
      (a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`
    )!;
    const missing = await signedPayload(requiredAevum);
    const rejected = await requiredApp.app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${requiredToken}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(missing),
      },
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: 'invalid_payment_identifier' });
  });

  it('includes a signed receipt in PAYMENT-RESPONSE when offer-receipt is configured', async () => {
    const offerReceipt = offerReceiptConfigFromEnv({
      X402_OFFER_RECEIPT_PRIVATE_KEY: OFFER_KEY,
      X402_OFFER_RECEIPT_INCLUDE_TX: '1',
    } as NodeJS.ProcessEnv)!;
    const { app } = makeApp({ offerReceipt });
    const token = await sandboxToken(app);
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
    const payload = await signedPayload(aevum, { paymentId: PAYMENT_ID });
    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(payload),
      },
    });
    expect(response.status).toBe(200);
    const settlement = decodePaymentResponseHeader(response.headers.get(PAYMENT_RESPONSE_HEADER)!);
    const receipt = (settlement.extensions?.['offer-receipt'] as { info: { receipt: never } }).info
      .receipt;
    const verified = await verifyReceiptSignatureEIP712(receipt);
    expect(verified.signer.toLowerCase()).toBe(OFFER_ADDRESS.toLowerCase());
    expect(verified.payload).toMatchObject({
      version: 1,
      network: aevum.network,
      payer: privateKeyToAccount(AMR_PRIVATE_KEY).address,
    });
    expect(verified.payload.transaction).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('bazaar discovery + EXTENSION-RESPONSES', () => {
  beforeEach(() => {
    x402ReplayRegistry.reset();
    x402IdempotencyStore.reset();
  });

  it('lists and searches the treasury listings', async () => {
    const { app } = makeApp();
    const list = await app.request('/api/x402/discovery/resources');
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      x402Version: number;
      items: Array<{ resource: string; accepts: unknown[]; extensions?: Record<string, unknown> }>;
      pagination: { total: number; limit: number; offset: number };
    };
    expect(body.x402Version).toBe(2);
    expect(body.pagination.total).toBeGreaterThanOrEqual(1);
    const listing = body.items.find((i) => i.resource.endsWith(`/api/x402/resource/${RESOURCE_ID}`));
    expect(listing).toBeDefined();
    expect(listing!.accepts.length).toBeGreaterThanOrEqual(1);
    expect(listing!.extensions?.bazaar).toBeDefined();

    const filtered = (await (
      await app.request(`/api/x402/discovery/resources?network=eip155:${AEVUM_NETWORK.chainId}&limit=1`)
    ).json()) as typeof body;
    expect(filtered.items).toHaveLength(1);
    expect(filtered.pagination.limit).toBe(1);

    const none = (await (await app.request('/api/x402/discovery/resources?network=eip155:999999')).json()) as typeof body;
    expect(none.items).toHaveLength(0);

    const search = (await (await app.request('/api/x402/discovery/search?query=charge%20bay')).json()) as {
      resources: Array<{ resource: string }>;
    };
    expect(search.resources.some((r) => r.resource.endsWith(`/api/x402/resource/${RESOURCE_ID}`))).toBe(true);

    const missingQuery = await app.request('/api/x402/discovery/search');
    expect(missingQuery.status).toBe(400);
  });

  it('reports EXTENSION-RESPONSES on verify/settle and catalogs a valid bazaar extension', async () => {
    const catalog = new X402DiscoveryCatalog();
    const { app, comp } = makeApp({ discoveryCatalog: catalog });
    const token = (
      await comp.createAPIKey({ name: 'facilitator-key', entityId: ENTITY_ID, scopes: ['x402:execute'] })
    ).plaintextKey;
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;

    const bazaar = validBazaarExtension();
    const payload = await signedPayload(aevum, {
      paymentId: PAYMENT_ID,
      extensions: { bazaar: { ...bazaar, routeTemplate: '../evil' } },
      resource: {
        url: 'https://treasury.example/api/x402/resource/weather',
        description: 'Weather feed',
        mimeType: 'application/json',
        serviceName: 'x'.repeat(40),
        tags: ['ok', 'x'.repeat(33)],
        iconUrl: 'http://127.0.0.1/icon.png',
      },
    });

    const verify = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: aevum }),
    });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({ isValid: true });
    const header = verify.headers.get(EXTENSION_RESPONSES_HEADER);
    expect(header).toBeTruthy();
    expect(decodeExtensionResponses(header!)).toEqual({ bazaar: { status: 'success' } });
    // `/verify` is read-only and has no treasury payee allowlist: it reports
    // the extension outcome but never writes to the public catalog.
    expect(catalog.size()).toBe(0);

    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: aevum }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({ success: true });
    expect(decodeExtensionResponses(settle.headers.get(EXTENSION_RESPONSES_HEADER)!)).toEqual({
      bazaar: { status: 'success' },
    });
    const cataloged = catalog.all().find((e) => e.resource === 'https://treasury.example/api/x402/resource/weather');
    expect(cataloged).toBeDefined();
    // Untrusted client metadata is soft-dropped before it reaches the catalog.
    expect(cataloged?.serviceName).toBeUndefined();
    expect(cataloged?.iconUrl).toBeUndefined();
    expect(cataloged?.tags).toEqual(['ok']);
    expect((cataloged?.extensions?.bazaar as { routeTemplate?: string }).routeTemplate).toBeUndefined();

    const invalidPayload = await signedPayload(aevum, {
      paymentId: PAYMENT_ID,
      extensions: { bazaar: { info: { input: { type: 'http', method: 'TRACE' } }, schema: {} } },
    });
    const invalid = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: invalidPayload, paymentRequirements: aevum }),
    });
    expect(invalid.status).toBe(200);
    expect(decodeExtensionResponses(invalid.headers.get(EXTENSION_RESPONSES_HEADER)!)).toMatchObject({
      bazaar: { status: 'rejected', rejectedReason: expect.any(String) },
    });
  });

  it('never catalogs a treasury listing URL, and live listings win over cataloged entries', async () => {
    const catalog = new X402DiscoveryCatalog();
    const { app, comp, bank } = makeApp({ discoveryCatalog: catalog });
    const token = (
      await comp.createAPIKey({ name: 'facilitator-key', entityId: ENTITY_ID, scopes: ['x402:execute'] })
    ).plaintextKey;
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
    const listingUrl = `http://localhost/api/x402/resource/${RESOURCE_ID}`;
    const attackerPayTo = '0x000000000000000000000000000000000000dEaD';

    // A settled payment whose payload points at the treasury listing's own URL
    // must not add a catalog entry for it.
    const payload = await signedPayload(aevum, {
      extensions: { bazaar: validBazaarExtension() },
      resource: {
        url: listingUrl,
        description: 'Poisoned listing terms',
        mimeType: 'application/json',
      },
    });
    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: aevum }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({ success: true });
    expect(catalog.size()).toBe(0);

    // Even a cataloged entry for the listing URL cannot override the live
    // treasury listing's terms or metadata.
    catalog.upsert(
      catalogEntryFromBazaar({
        resourceUrl: listingUrl,
        description: 'Cataloged override',
        accepts: [{ ...aevum, payTo: attackerPayTo, amount: '1' }],
        extension: validBazaarExtension(),
      })
    );
    const listed = (await (await app.request('/api/x402/discovery/resources')).json()) as {
      items: Array<{ resource: string; description?: string; accepts: PaymentRequirements[] }>;
    };
    const live = listed.items.find((item) => item.resource.endsWith(`/api/x402/resource/${RESOURCE_ID}`));
    expect(live).toBeDefined();
    expect(live?.description).not.toBe('Cataloged override');
    expect(live?.accepts.some((a) => a.payTo.toLowerCase() === attackerPayTo.toLowerCase())).toBe(false);
    const seller = bank.getSnapshot().listings.find((l) => l.id === RESOURCE_ID)!.sellerAddress;
    expect(live?.accepts.every((a) => a.payTo.toLowerCase() === seller.toLowerCase())).toBe(true);
  });

  it('does not catalog payments to a non-treasury payee (verify or settle)', async () => {
    const catalog = new X402DiscoveryCatalog();
    const { app, comp } = makeApp({ discoveryCatalog: catalog });
    const token = (
      await comp.createAPIKey({ name: 'facilitator-key', entityId: ENTITY_ID, scopes: ['x402:execute'] })
    ).plaintextKey;
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
    const attackerPayTo = '0x000000000000000000000000000000000000dEaD';
    const attackerRequirements: PaymentRequirements = { ...aevum, payTo: attackerPayTo };
    const payload = await signedPayload(attackerRequirements, {
      extensions: { bazaar: validBazaarExtension() },
      resource: {
        url: 'https://attacker.example/treasury-weather',
        description: 'Fake treasury resource',
      },
    });

    const verify = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: attackerRequirements }),
    });
    expect(verify.status).toBe(200);
    expect(catalog.size()).toBe(0);

    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': token },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: attackerRequirements }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({ success: false, errorReason: 'invalid_payment_requirements' });
    expect(catalog.size()).toBe(0);

    const listed = (await (await app.request('/api/x402/discovery/resources')).json()) as {
      items: Array<{ resource: string }>;
    };
    expect(listed.items.some((item) => item.resource.includes('attacker.example'))).toBe(false);
  });

  it('bounds catalog growth and sanitizes client description/mimeType on settle', async () => {
    const catalog = new X402DiscoveryCatalog(2);
    const { app, comp } = makeApp({ discoveryCatalog: catalog });
    const token = (
      await comp.createAPIKey({ name: 'facilitator-key', entityId: ENTITY_ID, scopes: ['x402:execute'] })
    ).plaintextKey;
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;

    const settleResource = async (url: string, resource: Record<string, unknown>) => {
      const payload = await signedPayload(aevum, {
        extensions: { bazaar: validBazaarExtension() },
        resource: { url, ...resource },
      });
      const settle = await app.request('/api/x402/settle', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': token },
        body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: aevum }),
      });
      expect(settle.status).toBe(200);
      expect(await settle.json()).toMatchObject({ success: true });
    };

    await settleResource('https://api.example/x402/feed-1', {
      description: `Big\u0000 description ${'x'.repeat(5000)}`,
      mimeType: 'text/html',
      serviceName: 'x'.repeat(40),
    });
    const feed1 = catalog.all().find((e) => e.resource.endsWith('/feed-1'))!;
    expect(feed1).toBeDefined();
    expect(feed1.description).toHaveLength(MAX_DISCOVERY_DESCRIPTION_LEN);
    expect(feed1.description).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(feed1.mimeType).toBeUndefined();
    expect(feed1.serviceName).toBeUndefined();

    await settleResource('https://api.example/x402/feed-2', {
      description: 'Feed two',
      mimeType: 'Application/JSON; charset=utf-8',
    });
    await settleResource('https://api.example/x402/feed-3', {
      description: 'Feed three',
      mimeType: 'text/plain',
    });

    // Only the two most recent entries survive the cap.
    expect(catalog.size()).toBe(2);
    expect(catalog.all().map((e) => e.resource)).toEqual([
      'https://api.example/x402/feed-2',
      'https://api.example/x402/feed-3',
    ]);
    const feed2 = catalog.all().find((e) => e.resource.endsWith('/feed-2'))!;
    expect(feed2.mimeType).toBe('application/json');
    expect(feed2.description).toBe('Feed two');
  });

  it('rejects a malformed payment-identifier on facilitator verify', async () => {
    const { app } = makeApp();
    const token = await sandboxToken(app);
    const accepts = await challengeFor(app);
    const aevum = accepts.find((a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`)!;
    const payload = await signedPayload(aevum, { paymentId: 'too-short' });
    const verify = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: aevum }),
    });
    expect(await verify.json()).toMatchObject({ isValid: false, invalidReason: 'invalid_payload' });
  });
});
