/**
 * x402 MCP transport — paid tools over the Model Context Protocol.
 *
 * Drives a real MCP client over an in-memory transport: the unpaid call gets
 * `isError: true` with the PaymentRequired in both content channels, the paid
 * retry carries the PaymentPayload in `_meta["x402/payment"]`, and the result
 * carries the settlement response in `_meta["x402/payment-response"]`.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { encodeErrorResult, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { createAbundanceMcpServer } from '../../src/mcp/server.js';
import { AEVUM_NETWORK } from '../../src/bank/types.js';
import {
  X402V2Adapter,
  MAX_PAYMENT_REQUIRED_HEADER_BYTES,
  type Eip3009Capability,
  type X402FacilitatorSigner,
} from '../../src/payments/x402-v2.js';
import { x402ReplayRegistry } from '../../src/payments/x402-replay.js';
import {
  X402_MCP_PAYMENT_META,
  X402_MCP_PAYMENT_RESPONSE_META,
  extractMcpPayment,
  mcpPaidToolResult,
  mcpPaymentFailureResult,
  mcpPaymentRequiredResult,
  mcpPaymentResponseMeta,
} from '../../src/payments/x402-mcp.js';
import { DEFAULT_CORS_CONFIG } from '../../src/security/cors.js';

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

function makeAdapter(withSigner = false): X402V2Adapter {
  return new X402V2Adapter({
    chain: 'qday-aevum',
    publicClient: stubClient(),
    publicClients: { base: stubClient() },
    ...(withSigner ? { signer: stubSigner() } : {}),
  });
}

async function signedPayload(
  requirements: PaymentRequirements,
  overrides: { value?: string } = {}
): Promise<PaymentPayload> {
  const account = privateKeyToAccount(AMR_PRIVATE_KEY);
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
  } as unknown as PaymentPayload;
}

async function connect(
  bank: AbundanceBankEngine,
  adapter: X402V2Adapter,
  options: { allowSandbox?: boolean } = {}
) {
  const server = createAbundanceMcpServer(bank, adapter, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'vitest-mcp-client', version: '0.0.0' }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

describe('x402 MCP transport helpers', () => {
  const paymentRequired = {
    x402Version: 2,
    error: 'Payment required',
    resource: { url: 'mcp://tool/purchase_resource/mkt-charge-bay-12', mimeType: 'application/json' },
    accepts: [],
  } as never;

  it('puts PaymentRequired in structuredContent and content[0].text', () => {
    const result = mcpPaymentRequiredResult(paymentRequired);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(paymentRequired);
    expect(JSON.parse(result.content[0].text)).toEqual(paymentRequired);
  });

  it('reads the payload from _meta["x402/payment"] and writes the response meta', () => {
    const payload = { x402Version: 2 } as never;
    expect(extractMcpPayment({ _meta: { [X402_MCP_PAYMENT_META]: payload } })).toBe(payload);
    expect(extractMcpPayment({ _meta: {} })).toBeUndefined();
    expect(extractMcpPayment(undefined)).toBeUndefined();
    const settlement = { success: true, transaction: TX_HASH, network: 'eip155:44005' } as never;
    expect(mcpPaymentResponseMeta(settlement)).toEqual({ [X402_MCP_PAYMENT_RESPONSE_META]: settlement });
    const paid = mcpPaidToolResult({ ok: true }, settlement);
    expect(paid.isError).toBeUndefined();
    expect(paid._meta).toEqual({ [X402_MCP_PAYMENT_RESPONSE_META]: settlement });
    expect(JSON.parse(paid.content[0].text)).toEqual({ ok: true });
  });

  it('reports a failed settlement as isError with the refreshed challenge and response meta', () => {
    const settlement = {
      success: false,
      errorReason: 'settlement_pending',
      errorMessage: 'receipt timeout',
      transaction: TX_HASH,
      network: 'eip155:44005',
    } as never;
    const result = mcpPaymentFailureResult(paymentRequired, settlement);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: 'receipt timeout' });
    expect(result._meta).toEqual({ [X402_MCP_PAYMENT_RESPONSE_META]: settlement });
  });
});

describe('purchase_resource over MCP', () => {
  let bank: AbundanceBankEngine;
  let adapter: X402V2Adapter;
  let client: Client;
  let close: () => Promise<void>;

  beforeEach(async () => {
    x402ReplayRegistry.reset();
    bank = AbundanceBankEngine.withDemoState();
    adapter = makeAdapter(true);
    const connected = await connect(bank, adapter, { allowSandbox: true });
    client = connected.client;
    close = connected.close;
  });

  it('lists purchase_resource and returns a PaymentRequired challenge when unpaid', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('purchase_resource');

    const result = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
    })) as { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    const challenge = result.structuredContent as {
      x402Version: number;
      resource: { url: string };
      accepts: PaymentRequirements[];
    };
    expect(challenge.x402Version).toBe(2);
    expect(challenge.resource.url).toBe(`mcp://tool/purchase_resource/${RESOURCE_ID}`);
    expect(challenge.accepts.length).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(result.content[0].text)).toEqual(challenge);
    await close();
  });

  it('settles a paid call and returns the settlement response in _meta', async () => {
    const unpaid = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
    })) as { structuredContent: { accepts: PaymentRequirements[] } };
    const aevum = unpaid.structuredContent.accepts.find(
      (a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`
    )!;
    const payload = await signedPayload(aevum);
    const before = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;

    const paid = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
      _meta: { [X402_MCP_PAYMENT_META]: payload },
    } as never)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
      _meta?: Record<string, { success: boolean; transaction: string; network: string; payer: string }>;
    };
    expect(paid.isError).toBeFalsy();
    const settlement = paid._meta?.[X402_MCP_PAYMENT_RESPONSE_META];
    expect(settlement).toMatchObject({
      success: true,
      network: aevum.network,
      payer: privateKeyToAccount(AMR_PRIVATE_KEY).address,
    });
    expect(settlement?.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    const body = JSON.parse(paid.content[0].text) as { settled: boolean; receipt: { txHash: string } };
    expect(body.settled).toBe(true);
    expect(body.receipt.txHash).toBe(settlement?.transaction);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(before - Number(aevum.amount));

    // Replaying the same authorization is refused, not settled twice.
    const replay = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
      _meta: { [X402_MCP_PAYMENT_META]: payload },
    } as never)) as { isError?: boolean; structuredContent?: { error?: string } };
    expect(replay.isError).toBe(true);
    expect(replay.structuredContent?.error).toBe('invalid_exact_evm_nonce_already_used');
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(before - Number(aevum.amount));
    await close();
  });

  it('fails closed without a facilitator signer unless sandbox is explicitly allowed', async () => {
    const strictBank = AbundanceBankEngine.withDemoState();
    const strict = await connect(strictBank, makeAdapter(true));
    const unpaid = (await strict.client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
    })) as { structuredContent: { accepts: PaymentRequirements[] } };
    const aevum = unpaid.structuredContent.accepts.find(
      (a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`
    )!;
    const payload = await signedPayload(aevum);
    const before = strictBank.getEntity(ENTITY_ID).tusd8BalanceMicro;
    const result = (await strict.client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
      _meta: { [X402_MCP_PAYMENT_META]: payload },
    } as never)) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No facilitator signer configured/);
    expect(strictBank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(before);
    await strict.close();
    await close();
  });

  it('returns the canonical verification code for an underpaid payment', async () => {
    const unpaid = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
    })) as { structuredContent: { accepts: PaymentRequirements[] } };
    const aevum = unpaid.structuredContent.accepts.find(
      (a) => a.network === `eip155:${AEVUM_NETWORK.chainId}`
    )!;
    const underpaid = await signedPayload(aevum, { value: (BigInt(aevum.amount) - 1n).toString() });
    const result = (await client.callTool({
      name: 'purchase_resource',
      arguments: { resourceId: RESOURCE_ID },
      _meta: { [X402_MCP_PAYMENT_META]: underpaid },
    } as never)) as { isError?: boolean; structuredContent?: { error?: string } };
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.error).toBe(
      'invalid_exact_evm_payload_authorization_value_mismatch'
    );
    await close();
  });
});

describe('x402 HTTP transport hardening', () => {
  it('exposes the V2 payment headers through CORS', () => {
    expect(DEFAULT_CORS_CONFIG.allowedHeaders).toEqual(
      expect.arrayContaining(['PAYMENT-SIGNATURE', 'X-AP2-Mandate'])
    );
    expect(DEFAULT_CORS_CONFIG.exposedHeaders).toEqual(
      expect.arrayContaining([
        'PAYMENT-REQUIRED',
        'PAYMENT-RESPONSE',
        'PAYMENT-SIGNATURE',
        'EXTENSION-RESPONSES',
        'WWW-Authenticate',
        'Payment-Receipt',
      ])
    );
  });

  it('keeps PAYMENT-REQUIRED under 8,190 bytes by dropping oversized extensions', async () => {
    const adapter = makeAdapter();
    const bank = AbundanceBankEngine.withDemoState();
    const challenge = bank.createX402Challenge(RESOURCE_ID);
    const url = 'https://treasury.example/api/x402/resource/mkt-charge-bay-12';
    const hugeBazaar = { bazaar: { info: { input: { type: 'http', method: 'GET' }, output: { type: 'json', example: { blob: 'x'.repeat(9000) } } }, schema: {} } };
    const offerReceipt = { 'offer-receipt': { info: { offers: [] }, schema: { type: 'object' } } };

    // Bazaar is dropped first; offer-receipt survives.
    const droppedBazaar = await adapter.challengeFor(challenge, url, { ...hugeBazaar, ...offerReceipt });
    expect(droppedBazaar.header.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUIRED_HEADER_BYTES);
    expect(droppedBazaar.paymentRequired.extensions?.bazaar).toBeUndefined();
    expect(droppedBazaar.paymentRequired.extensions?.['offer-receipt']).toBeDefined();

    // Offer-receipt is dropped second; payment-identifier survives.
    const droppedOffer = await adapter.challengeFor(challenge, url, {
      'payment-identifier': { info: { required: false }, schema: { type: 'object' } },
      'offer-receipt': { info: { offers: [{ blob: 'x'.repeat(9000) }] }, schema: { type: 'object' } },
    });
    expect(droppedOffer.header.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUIRED_HEADER_BYTES);
    expect(droppedOffer.paymentRequired.extensions?.['offer-receipt']).toBeUndefined();
    expect(droppedOffer.paymentRequired.extensions?.['payment-identifier']).toBeDefined();

    // Everything dropped when even the remaining extensions overflow.
    const allDropped = await adapter.challengeFor(challenge, url, {
      bazaar: hugeBazaar.bazaar,
      'offer-receipt': { info: { offers: [{ blob: 'x'.repeat(9000) }] }, schema: {} },
    });
    expect(allDropped.header.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUIRED_HEADER_BYTES);
    expect(allDropped.paymentRequired.extensions).toBeUndefined();

    // A bare challenge that is itself over the limit fails loudly.
    await expect(
      adapter.challengeFor(challenge, `https://treasury.example/${'a'.repeat(9000)}`)
    ).rejects.toThrow(/over the 8190-byte limit/);
  });
});
