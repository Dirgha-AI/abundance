/**
 * x402 facilitator surface — the protocol's own shape for verify / settle / supported.
 *
 * The facilitator is what any x402 resource server delegates to, so the tests
 * drive the wire contract: `GET /supported` returns `{ kinds, extensions,
 * signers }`; `POST /verify` is read-only and returns canonical codes; `POST
 * /settle` broadcasts and reports `settlement_pending` with the transaction
 * hash when confirmation cannot be established. The facilitator signer is
 * stubbed (no funded spender in CI) but signature recovery is real.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { encodeErrorResult, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { ComplianceService } from '../../src/compliance/service.js';
import { createBankRouter } from '../../src/routes/bank.js';
import { AEVUM_NETWORK, type X402Challenge } from '../../src/bank/types.js';
import {
  X402V2Adapter,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  type Eip3009Capability,
  type X402FacilitatorSigner,
} from '../../src/payments/x402-v2.js';
import { X402FacilitatorServer } from '../../src/payments/x402-facilitator-server.js';
import { x402ReplayRegistry } from '../../src/payments/x402-replay.js';
import {
  canonicalErrorCode,
  isX402CanonicalErrorCode,
  normalizeSettleResponse,
  settlementFailure,
} from '../../src/payments/x402-errors.js';

const AMR_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const FACILITATOR_KEY = '0x00000000000000000000000000000000000000000000000000000000000000f1' as Hex;
const FACILITATOR_ADDRESS = privateKeyToAccount(FACILITATOR_KEY).address;
const SETTLEMENT_TOKEN = AEVUM_NETWORK.tusd8Contract;
const RESOURCE_ID = 'mkt-charge-bay-12';
const ENTITY_ID = 'ent-helios-aic';
const TX_HASH = `0x${'ab'.repeat(32)}` as Hex;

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

interface SignerBehaviour {
  receipt?: () => Promise<{ status: string; logs?: readonly unknown[] }>;
  write?: () => Promise<Hex>;
}

function stubSigner(behaviour: SignerBehaviour = {}): X402FacilitatorSigner {
  return {
    getAddresses: () => [FACILITATOR_ADDRESS],
    readContract: async () => undefined,
    verifyTypedData: async () => false,
    writeContract: behaviour.write ?? (async () => TX_HASH),
    sendTransaction: async () => TX_HASH,
    waitForTransactionReceipt: behaviour.receipt ?? (async () => ({ status: 'success' })),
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

function makeAdapter(behaviour: SignerBehaviour = {}) {
  return new X402V2Adapter({
    chain: 'qday-aevum',
    publicClient: stubClient(),
    publicClients: { base: stubClient() },
    signer: stubSigner(behaviour),
  });
}

function challengeOn(chainId: number, caip2: string): X402Challenge {
  return {
    protocol: 'x402-aevum/1.0',
    paymentId: 'pay-facilitator-test',
    resourceId: RESOURCE_ID,
    resourceTitle: 'Autonomous Charge Bay Time',
    chainId,
    network: caip2,
    tokenSymbol: 'tUSD8',
    tokenContract: SETTLEMENT_TOKEN,
    decimals: 6,
    amountMicro: 500000,
    amountFormatted: '0.50',
    payeeName: 'Charge Bay',
    payeeAddress: '0x00000000000000000000000000000000000000AA',
    payeeErc8004Id: 'ERC8004-SELLER',
  } as unknown as X402Challenge;
}

async function signedPayload(
  requirements: PaymentRequirements,
  privateKey: Hex = AMR_PRIVATE_KEY,
  overrides: { value?: string } = {}
): Promise<PaymentPayload> {
  const account = privateKeyToAccount(privateKey);
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: requirements.payTo as Address,
    value: overrides.value ?? requirements.amount,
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
    accepted: requirements,
    payload: { signature, authorization },
  };
}

describe('X402FacilitatorServer — GET /supported', () => {
  it('advertises exact and upto kinds per settleable network, with signers', () => {
    const adapter = makeAdapter();
    const server = new X402FacilitatorServer({ adapter });
    const supported = server.supported();

    const kinds = supported.kinds.map((k) => `${k.scheme}@${k.network}`);
    expect(kinds).toContain('exact@eip155:44005');
    expect(kinds).toContain('exact@eip155:8453');
    expect(kinds).toContain('upto@eip155:44005');
    expect(kinds).toContain('upto@eip155:8453');
    expect(supported.kinds.every((k) => k.x402Version === 2)).toBe(true);
    expect(supported.extensions).toEqual([]);
    expect(supported.signers['eip155:*']).toContain(FACILITATOR_ADDRESS);

    // The upto scheme binds the payer's authorization to the facilitator address.
    const upto = supported.kinds.find((k) => k.scheme === 'upto');
    expect(upto?.extra?.facilitatorAddress).toBe(FACILITATOR_ADDRESS);
  });

  it('advertises nothing when the adapter has no facilitator wallet', () => {
    const adapter = new X402V2Adapter({
      chain: 'qday-aevum',
      publicClient: stubClient(),
      publicClients: { base: stubClient() },
    });
    const server = new X402FacilitatorServer({ adapter });
    expect(server.supported().kinds).toEqual([]);
  });
});

describe('X402FacilitatorServer — POST /verify', () => {
  let adapter: X402V2Adapter;
  let server: X402FacilitatorServer;
  let requirements: PaymentRequirements;

  beforeEach(async () => {
    adapter = makeAdapter();
    server = new X402FacilitatorServer({ adapter });
    [requirements] = await adapter.acceptsFor(challengeOn(AEVUM_NETWORK.chainId, `eip155:${AEVUM_NETWORK.chainId}`));
  });

  it('rejects malformed requests with canonical codes', async () => {
    expect(await server.verify(null)).toMatchObject({ isValid: false, invalidReason: 'invalid_payload' });
    expect(await server.verify({ x402Version: 1, paymentPayload: {} as never, paymentRequirements: requirements })).toMatchObject({
      isValid: false,
      invalidReason: 'invalid_x402_version',
    });
    expect(await server.verify({ x402Version: 2, paymentRequirements: requirements })).toMatchObject({
      isValid: false,
      invalidReason: 'invalid_payload',
    });
    expect(await server.verify({ x402Version: 2, paymentPayload: {} as never })).toMatchObject({
      isValid: false,
      invalidReason: 'invalid_payment_requirements',
    });
  });

  it('verifies a correctly signed EIP-3009 authorization and reports the payer', async () => {
    const payload = await signedPayload(requirements);
    const result = await server.verify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(result.isValid).toBe(true);
    expect(result.payer?.toLowerCase()).toBe(privateKeyToAccount(AMR_PRIVATE_KEY).address.toLowerCase());
  });

  it('returns the canonical code for an underpaid authorization', async () => {
    const payload = await signedPayload(requirements, AMR_PRIVATE_KEY, {
      value: (BigInt(requirements.amount) - 1n).toString(),
    });
    const result = await server.verify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
  });

  it('maps an unknown network and an unsupported scheme to canonical codes', async () => {
    const payload = await signedPayload(requirements);
    const unknownNetwork = await server.verify({
      x402Version: 2,
      paymentPayload: payload,
      paymentRequirements: { ...requirements, network: 'eip155:999999' as never },
    });
    expect(unknownNetwork.isValid).toBe(false);
    expect(unknownNetwork.invalidReason).toBe('invalid_network');

    const unsupported = await server.verify({
      x402Version: 2,
      paymentPayload: payload,
      paymentRequirements: { ...requirements, scheme: 'batch-settlement' },
    });
    expect(unsupported.isValid).toBe(false);
    expect(unsupported.invalidReason).toBe('unsupported_scheme');
  });
});

describe('X402FacilitatorServer — POST /settle', () => {
  let adapter: X402V2Adapter;
  let requirements: PaymentRequirements;

  beforeEach(async () => {
    adapter = makeAdapter();
    [requirements] = await adapter.acceptsFor(challengeOn(AEVUM_NETWORK.chainId, `eip155:${AEVUM_NETWORK.chainId}`));
  });

  it('broadcasts the authorization and returns the transaction hash', async () => {
    const server = new X402FacilitatorServer({ adapter });
    const payload = await signedPayload(requirements);
    const result = await server.settle({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(result.success).toBe(true);
    expect(result.transaction).toBe(TX_HASH);
    expect(result.network).toBe(requirements.network);
    expect(result.payer?.toLowerCase()).toBe(privateKeyToAccount(AMR_PRIVATE_KEY).address.toLowerCase());
  });

  it('reports settlement_pending with the broadcast hash when confirmation cannot be established', async () => {
    const pendingAdapter = makeAdapter({
      receipt: async () => {
        throw new Error('RPC timeout waiting for receipt');
      },
    });
    const server = new X402FacilitatorServer({ adapter: pendingAdapter });
    const payload = await signedPayload(requirements);
    const result = await server.settle({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe('settlement_pending');
    expect(result.transaction).toBe(TX_HASH);
    expect(result.network).toBe(requirements.network);
  });

  it('reports the exact-EVM transaction-failed code when the transaction reverts', async () => {
    const revertedAdapter = makeAdapter({ receipt: async () => ({ status: 'reverted' }) });
    const server = new X402FacilitatorServer({ adapter: revertedAdapter });
    const payload = await signedPayload(requirements);
    const result = await server.settle({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
    expect(result.success).toBe(false);
    // The reference exact-EVM scheme emits its namespaced code; §9's standard
    // equivalent for a failed transaction is `invalid_transaction_state`.
    expect(result.errorReason).toBe('invalid_exact_evm_transaction_failed');
    expect(result.transaction).toBe(TX_HASH);
  });

  it('rejects a malformed settle request with a canonical code and empty transaction', async () => {
    const server = new X402FacilitatorServer({ adapter });
    const result = await server.settle({ x402Version: 2, paymentPayload: {} as never });
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe('invalid_payment_requirements');
    expect(result.transaction).toBe('');
  });
});

describe('facilitator routes', () => {
  let bank: AbundanceBankEngine;
  let app: ReturnType<typeof createBankRouter>;
  let adapter: X402V2Adapter;
  let comp: ComplianceService;
  let sandboxToken: string;
  let apiKey: string;

  beforeEach(async () => {
    x402ReplayRegistry.reset();
    bank = AbundanceBankEngine.withDemoState();
    adapter = makeAdapter();
    comp = new ComplianceService(
      (null as unknown) as import('../../src/db/ledger.js').LedgerService
    );
    app = createBankRouter(bank, undefined, undefined, comp, undefined, adapter);
    const login = await app.request('/api/auth/sandbox', { method: 'POST' });
    sandboxToken = ((await login.json()) as { token: string }).token;
    const created = await comp.createAPIKey({
      name: 'facilitator-key',
      entityId: ENTITY_ID,
      scopes: ['x402:execute'],
    });
    apiKey = created.plaintextKey;
  });

  it('serves GET /api/x402/supported publicly', async () => {
    const response = await app.request('/api/x402/supported');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { kinds: Array<{ scheme: string; network: string }>; signers: Record<string, string[]> };
    expect(body.kinds.some((k) => k.scheme === 'exact' && k.network === 'eip155:44005')).toBe(true);
    expect(body.kinds.some((k) => k.scheme === 'upto')).toBe(true);
    expect(body.signers['eip155:*']).toContain(FACILITATOR_ADDRESS);
  });

  it('requires a credential on /verify and /settle by default', async () => {
    const verify = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(verify.status).toBe(401);
    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(settle.status).toBe(401);
  });

  it('refuses to broadcast a facilitator settlement for a sandbox session', async () => {
    const challengeResponse = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const payload = await signedPayload(requirements);
    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${sandboxToken}` },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements }),
    });
    expect(settle.status).toBe(403);
    expect(await settle.json()).toMatchObject({ success: false, errorReason: 'invalid_payment_requirements' });
    expect(comp.getEvents().some((e) => e.resource === '/api/x402/settle' && e.eventType === 'permission_denied')).toBe(true);
  });

  it('verifies and settles a real authorization through the HTTP facilitator endpoints', async () => {
    const challengeResponse = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    expect(challengeResponse.status).toBe(402);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const payload = await signedPayload(requirements);

    const verify = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements }),
    });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({ isValid: true });
    const verifyAudit = comp.getEvents().find((e) => e.resource === '/api/x402/verify' && e.action === 'x402_facilitate');
    expect(verifyAudit).toMatchObject({ outcome: 'allowed', action: 'x402_facilitate' });
    expect(verifyAudit?.metadata).toMatchObject({ valid: true });

    const settle = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({ success: true, transaction: TX_HASH, network: requirements.network });
    const settleAudit = comp.getEvents().find((e) => e.resource === '/api/x402/settle' && e.action === 'x402_facilitate');
    expect(settleAudit).toMatchObject({ outcome: 'allowed' });
  });

  it('reports settlement_pending as a non-terminal outcome over HTTP', async () => {
    const pendingAdapter = makeAdapter({
      receipt: async () => {
        throw new Error('RPC timeout waiting for receipt');
      },
    });
    const pendingComp = new ComplianceService(
      (null as unknown) as import('../../src/db/ledger.js').LedgerService
    );
    const pendingApp = createBankRouter(bank, undefined, undefined, pendingComp, undefined, pendingAdapter);
    const pendingKey = (
      await pendingComp.createAPIKey({ name: 'pending-key', entityId: ENTITY_ID, scopes: ['x402:execute'] })
    ).plaintextKey;
    const challengeResponse = await pendingApp.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const payload = await signedPayload(requirements);
    const settle = await pendingApp.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': pendingKey },
      body: JSON.stringify({ x402Version: 2, paymentPayload: payload, paymentRequirements: requirements }),
    });
    expect(settle.status).toBe(200);
    expect(await settle.json()).toMatchObject({
      success: false,
      errorReason: 'settlement_pending',
      transaction: TX_HASH,
      network: requirements.network,
    });
    const audit = pendingComp.getEvents().find((e) => e.resource === '/api/x402/settle' && e.action === 'x402_facilitate');
    expect(audit).toMatchObject({ outcome: 'allowed', requiresReview: true });
    expect(audit?.metadata).toMatchObject({ pending: true, errorReason: 'settlement_pending' });
  });

  it('refuses to settle to a payee the treasury does not know, or on an unregistered network', async () => {
    const challengeResponse = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const payload = await signedPayload(requirements);

    const stranger = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: payload,
        paymentRequirements: { ...requirements, payTo: '0x00000000000000000000000000000000000000EE' },
      }),
    });
    expect(stranger.status).toBe(200);
    expect(await stranger.json()).toMatchObject({
      success: false,
      errorReason: 'invalid_payment_requirements',
      transaction: '',
    });

    const wrongNetwork = await app.request('/api/x402/settle', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: payload,
        paymentRequirements: { ...requirements, network: 'eip155:999999' },
      }),
    });
    expect(wrongNetwork.status).toBe(200);
    expect(await wrongNetwork.json()).toMatchObject({
      success: false,
      errorReason: 'invalid_network',
      transaction: '',
    });
  });

  it('returns a canonical 402 body for a malformed verify request', async () => {
    const response = await app.request('/api/x402/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ x402Version: 2, paymentPayload: {}, paymentRequirements: {} }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { isValid: boolean; invalidReason: string };
    expect(body.isValid).toBe(false);
    expect(body.invalidReason).toMatch(/^invalid_/);
  });

  it('refreshes PAYMENT-REQUIRED with the canonical code when the resource route rejects a payment', async () => {
    const challengeResponse = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const underpaid = await signedPayload(requirements, AMR_PRIVATE_KEY, {
      value: (BigInt(requirements.amount) - 1n).toString(),
    });
    const rejected = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: {
        Authorization: `Bearer ${sandboxToken}`,
        [PAYMENT_SIGNATURE_HEADER]: encodePaymentSignatureHeader(underpaid),
      },
    });
    expect(rejected.status).toBe(402);
    expect(await rejected.json()).toMatchObject({
      invalidReason: 'invalid_exact_evm_payload_authorization_value_mismatch',
    });
    const refreshed = decodePaymentRequiredHeader(rejected.headers.get(PAYMENT_REQUIRED_HEADER)!);
    expect(refreshed.error).toBe('invalid_exact_evm_payload_authorization_value_mismatch');
    expect(refreshed.accepts.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps the resource route settling the same authorization the facilitator verified', async () => {
    const challengeResponse = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
    const paymentRequired = decodePaymentRequiredHeader(challengeResponse.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const requirements = paymentRequired.accepts[0];
    const payload = await signedPayload(requirements);
    const header = encodePaymentSignatureHeader(payload);

    const settled = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, [PAYMENT_SIGNATURE_HEADER]: header },
    });
    expect(settled.status).toBe(200);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(
      AbundanceBankEngine.withDemoState().getEntity(ENTITY_ID).tusd8BalanceMicro - Number(requirements.amount)
    );
  });
});

describe('x402 error codes', () => {
  it('accepts §9 standard codes and scheme-specific codes, rejects prose', () => {
    expect(isX402CanonicalErrorCode('invalid_payload')).toBe(true);
    expect(isX402CanonicalErrorCode('settlement_pending')).toBe(true);
    expect(isX402CanonicalErrorCode('invalid_exact_evm_transaction_failed')).toBe(true);
    expect(isX402CanonicalErrorCode('invalid_upto_evm_payload_settlement_exceeds_amount')).toBe(true);
    expect(isX402CanonicalErrorCode('upto_facilitator_mismatch')).toBe(true);
    expect(isX402CanonicalErrorCode('Error: fetch failed')).toBe(false);
    expect(isX402CanonicalErrorCode('')).toBe(false);
    expect(isX402CanonicalErrorCode(undefined)).toBe(false);
  });

  it('maps a non-code reason to the phase default and keeps the message', () => {
    expect(canonicalErrorCode('ECONNRESET', 'unexpected_settle_error')).toBe('unexpected_settle_error');
    const failed = settlementFailure({
      errorReason: 'ECONNRESET',
      errorMessage: 'socket hang up',
      network: 'eip155:44005',
    });
    expect(failed).toMatchObject({
      success: false,
      errorReason: 'unexpected_settle_error',
      errorMessage: 'socket hang up',
      transaction: '',
      network: 'eip155:44005',
    });
  });

  it('keeps settlement_pending with its broadcast hash through normalisation', () => {
    const pending = normalizeSettleResponse({
      success: false,
      errorReason: 'settlement_pending',
      errorMessage: 'receipt timeout',
      transaction: TX_HASH,
      network: 'eip155:44005' as never,
    });
    expect(pending).toMatchObject({
      success: false,
      errorReason: 'settlement_pending',
      transaction: TX_HASH,
    });
  });
});
