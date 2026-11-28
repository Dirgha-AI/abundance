/**
 * x402 V2 cutover — behaviour that must not silently regress.
 *
 * The SDK is the protocol here, so these tests drive the real code paths:
 *  - the 402 challenge is built and encoded by `@x402/evm`/`@x402/core`,
 *  - a V2 payment is an EIP-3009 signature that the SDK recovers and checks,
 *  - a payment is credited once — replaying it is refused and moves no money,
 *  - V1 `X-PAYMENT` clients still settle, and are equally non-replayable,
 *  - a token without EIP-3009 is refused rather than advertised.
 *
 * The facilitator signer is stubbed (there is no funded spender in CI), but the
 * signature check itself is the SDK's: `recoverAddress` runs for real, so a
 * payload signed by the wrong key fails exactly as it would in production.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { encodeErrorResult, keccak256, parseAbi, toHex, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired } from '@x402/core/types';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { ComplianceService } from '../../src/compliance/service.js';
import { createBankRouter } from '../../src/routes/bank.js';
import { AEVUM_NETWORK } from '../../src/bank/types.js';
import {
  X402V2Adapter,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  type Eip3009Capability,
  type X402FacilitatorSigner,
} from '../../src/payments/x402-v2.js';
import { x402ReplayRegistry } from '../../src/payments/x402-replay.js';

/** agt-amr-07's registered wallet in the treasury seed data. */
const AMR_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
/**
 * A wallet that maps to no agent. Derived rather than taken from a known key
 * list, because several well-known dev keys double as seeded agent wallets —
 * signing with one of those settles from a real entity and proves nothing.
 */
const STRANGER_PRIVATE_KEY = keccak256(toHex('abundance-x402-unregistered-payer')) as Hex;

const SETTLEMENT_TOKEN = AEVUM_NETWORK.tusd8Contract;
const RESOURCE_ID = 'mkt-charge-bay-12';
const ENTITY_ID = 'ent-helios-aic';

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

/**
 * A facilitator signer that can verify but never broadcast.
 *
 * `getCode` is the only chain read the EIP-3009 verifier needs for an EOA payer:
 * empty code means "verify as ECDSA", and the SDK then recovers the signer
 * locally. The asset check needs a non-empty code for the token; the simulation
 * needs a successful `transferWithAuthorization` read.
 */
function stubSigner(): X402FacilitatorSigner {
  return {
    getAddresses: () => [],
    readContract: async () => undefined,
    verifyTypedData: async () => false,
    writeContract: async () => {
      throw new Error('no facilitator wallet in tests');
    },
    sendTransaction: async () => {
      throw new Error('no facilitator wallet in tests');
    },
    waitForTransactionReceipt: async () => ({ status: 'success' }),
    getCode: async ({ address }) =>
      address.toLowerCase() === SETTLEMENT_TOKEN.toLowerCase() ? '0x6080604052348015' : '0x',
  };
}

/** Read client stub: token metadata, plus the EIP-3009 probe outcome we want. */
function stubClient(capability: Eip3009Capability, symbol = 'tUSD8'): PublicClient {
  return {
    readContract: async (args: { functionName: string }) =>
      args.functionName === 'name' ? symbol : args.functionName === 'version' ? '2' : undefined,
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
      // A token without the function has no dispatcher entry: revert with no data.
      throw { data: '0x' };
    },
  } as unknown as PublicClient;
}

function makeAdapter(capability: Eip3009Capability = { supported: true, evidence: 'test' }) {
  return new X402V2Adapter({
    chain: 'qday-aevum',
    publicClient: stubClient(capability),
    // Base is advertised but its token is read through this stub, not the network.
    publicClients: { base: stubClient(capability, 'USDC') },
    signer: stubSigner(),
  });
}

async function challenge(app: ReturnType<typeof createBankRouter>) {
  const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`);
  expect(response.status).toBe(402);
  return response;
}

/** Sign an EIP-3009 authorization over the SDK's advertised requirements. */
async function signPayment(
  paymentRequired: PaymentRequired,
  privateKey: Hex,
  overrides: { value?: string; nonce?: Hex } = {}
): Promise<string> {
  const account = privateKeyToAccount(privateKey);
  const requirements = paymentRequired.accepts[0];
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: requirements.payTo,
    value: overrides.value ?? requirements.amount,
    validAfter: String(now - 60),
    validBefore: String(now + 600),
    nonce:
      overrides.nonce ??
      (`0x${Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}` as Hex),
  };

  const signature = await account.signTypedData({
    domain: {
      name: String(requirements.extra.name),
      version: String(requirements.extra.version),
      chainId: AEVUM_NETWORK.chainId,
      verifyingContract: requirements.asset as Address,
    },
    types: TRANSFER_WITH_AUTHORIZATION,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to as Address,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });

  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { signature, authorization },
  };
  return encodePaymentSignatureHeader(payload);
}

describe('x402 V2 cutover', () => {
  let bank: AbundanceBankEngine;
  let app: ReturnType<typeof createBankRouter>;
  let sandboxToken: string;
  let adapter: X402V2Adapter;

  function buildRouter(withAdapter: X402V2Adapter) {
    const comp = new ComplianceService(
      (null as unknown) as import('../../src/db/ledger.js').LedgerService
    );
    return createBankRouter(bank, undefined, undefined, comp, undefined, withAdapter);
  }

  async function sandboxBearer(app_: ReturnType<typeof createBankRouter>) {
    const login = await app_.request('/api/auth/sandbox', { method: 'POST' });
    expect(login.status).toBe(200);
    return ((await login.json()) as { token: string }).token;
  }

  beforeEach(async () => {
    x402ReplayRegistry.reset();
    bank = AbundanceBankEngine.withDemoState();
    adapter = makeAdapter();
    app = buildRouter(adapter);
    sandboxToken = await sandboxBearer(app);
  });

  it('emits the 402 challenge the upstream SDK builds, alongside the V1 one', async () => {
    const response = await challenge(app);

    const encoded = response.headers.get(PAYMENT_REQUIRED_HEADER);
    expect(encoded).toBeTruthy();
    const paymentRequired = decodePaymentRequiredHeader(encoded!);

    expect(paymentRequired.x402Version).toBe(2);
    expect(paymentRequired.resource.url).toContain(`/api/x402/resource/${RESOURCE_ID}`);
    // Two ways to pay: Aevum tUSD8 (this treasury's chain) and Base USDC.
    expect(paymentRequired.accepts).toHaveLength(2);
    expect(paymentRequired.accepts[1].network).toBe('eip155:8453');
    expect(paymentRequired.accepts[1].asset.toLowerCase()).toBe(
      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    );
    expect(paymentRequired.accepts[1].amount).toBe(paymentRequired.accepts[0].amount);

    const requirements = paymentRequired.accepts[0];
    expect(requirements.scheme).toBe('exact');
    expect(requirements.network).toBe(`eip155:${AEVUM_NETWORK.chainId}`);
    expect(requirements.asset).toBe(SETTLEMENT_TOKEN);
    expect(requirements.amount).toMatch(/^[0-9]+$/);
    expect(requirements.asset).toBe(SETTLEMENT_TOKEN);
    expect(requirements.maxTimeoutSeconds).toBeGreaterThan(0);
    // The EIP-712 domain the payer signs under, read from the token itself.
    expect(requirements.extra).toMatchObject({ name: 'tUSD8', version: '2' });

    // V1 clients keep the challenge they know.
    const legacy = JSON.parse(response.headers.get('X-PAYMENT-REQUIRED')!);
    expect(legacy.chainId).toBe(AEVUM_NETWORK.chainId);
    expect(legacy.paymentId).toMatch(/^pay-/);

    const body = (await response.json()) as { x402Version: number; paymentRequired: PaymentRequired };
    expect(body.x402Version).toBe(2);
    expect(body.paymentRequired.accepts[0].payTo).toBe(legacy.payeeAddress);
    expect(body.paymentRequired.accepts[0].amount).toBe(String(legacy.amountMicro));
  });

  it('settles a signed EIP-3009 authorization once and refuses the replay', async () => {
    const first = await challenge(app);
    const paymentRequired = decodePaymentRequiredHeader(first.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const paymentSignature = await signPayment(paymentRequired, AMR_PRIVATE_KEY);

    const balanceBefore = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;
    const price = Number(paymentRequired.accepts[0].amount);

    const settled = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, [PAYMENT_SIGNATURE_HEADER]: paymentSignature },
    });
    expect(settled.status).toBe(200);
    const settledBody = (await settled.json()) as {
      settled: boolean;
      x402Version: number;
      receipt: { txHash: string };
      transaction: { entityId: string; amountMicro: number };
    };
    expect(settledBody.settled).toBe(true);
    expect(settledBody.x402Version).toBe(2);
    expect(settledBody.transaction.entityId).toBe(ENTITY_ID);
    expect(settledBody.transaction.amountMicro).toBe(price);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(balanceBefore - price);
    expect(settled.headers.get('PAYMENT-RESPONSE')).toBeTruthy();

    // The very same authorization, replayed: refused before any debit.
    const replay = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, [PAYMENT_SIGNATURE_HEADER]: paymentSignature },
    });
    expect(replay.status).toBe(409);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(balanceBefore - price);
  });

  it('refuses a V2 authorization signed by a wallet that maps to no agent', async () => {
    const first = await challenge(app);
    const paymentRequired = decodePaymentRequiredHeader(first.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const paymentSignature = await signPayment(paymentRequired, STRANGER_PRIVATE_KEY);

    const balanceBefore = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;
    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, [PAYMENT_SIGNATURE_HEADER]: paymentSignature },
    });

    expect(response.status).toBe(403);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(balanceBefore);
  });

  it('refuses a V2 authorization whose value does not match the advertised price', async () => {
    const first = await challenge(app);
    const paymentRequired = decodePaymentRequiredHeader(first.headers.get(PAYMENT_REQUIRED_HEADER)!);
    const underpaid = (BigInt(paymentRequired.accepts[0].amount) - 1n).toString();
    const paymentSignature = await signPayment(paymentRequired, AMR_PRIVATE_KEY, { value: underpaid });

    const response = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, [PAYMENT_SIGNATURE_HEADER]: paymentSignature },
    });

    expect(response.status).toBe(402);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(
      AbundanceBankEngine.withDemoState().getEntity(ENTITY_ID).tusd8BalanceMicro
    );
  });

  it('keeps the legacy V1 X-PAYMENT path settling, and refuses its replay', async () => {
    const unpaid = await challenge(app);
    const legacyChallenge = JSON.parse(unpaid.headers.get('X-PAYMENT-REQUIRED')!);
    const legacyBody = JSON.stringify({
      paymentId: legacyChallenge.paymentId,
      entityId: ENTITY_ID,
      agentId: 'agt-amr-07',
      settlementMode: 'sandbox',
    });

    const balanceBefore = bank.getEntity(ENTITY_ID).tusd8BalanceMicro;

    const paid = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, 'X-PAYMENT': legacyBody },
    });
    expect(paid.status).toBe(200);
    const paidBody = (await paid.json()) as { settled: boolean; x402Version: number };
    expect(paidBody.settled).toBe(true);
    expect(paidBody.x402Version).toBe(1);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(
      balanceBefore - legacyChallenge.amountMicro
    );

    const replay = await app.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${sandboxToken}`, 'X-PAYMENT': legacyBody },
    });
    expect(replay.status).toBe(409);
    expect(bank.getEntity(ENTITY_ID).tusd8BalanceMicro).toBe(
      balanceBefore - legacyChallenge.amountMicro
    );
  });

  it('refuses V2 on a token that cannot perform EIP-3009 instead of advertising it', async () => {
    x402ReplayRegistry.reset();
    const unsupported = makeAdapter({
      supported: false,
      evidence: 'eth_call reverted with no data — the token has no dispatcher entry for selector 0xe3ee160e',
    });
    const plainApp = buildRouter(unsupported);

    const response = await challenge(plainApp);
    expect(response.headers.get(PAYMENT_REQUIRED_HEADER)).toBeNull();

    const body = (await response.json()) as { x402Version: number; v2Unavailable?: string };
    expect(body.x402Version).toBe(1);
    expect(body.v2Unavailable).toContain('0xe3ee160e');

    // V1 still works on such a chain…
    expect(response.headers.get('X-PAYMENT-REQUIRED')).toBeTruthy();

    // …and a V2 attempt is refused rather than credited.
    const unsupportedToken = await sandboxBearer(plainApp);
    const payment = await plainApp.request(`/api/x402/resource/${RESOURCE_ID}`, {
      headers: { Authorization: `Bearer ${unsupportedToken}`, [PAYMENT_SIGNATURE_HEADER]: 'anything' },
    });
    expect(payment.status).toBe(402);
    const paymentBody = (await payment.json()) as { error: string; detail?: string };
    expect(paymentBody.error).toMatch(/V2 is unavailable/i);
  });
});
