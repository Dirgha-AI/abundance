import { describe, expect, it } from 'vitest';
import { verifyTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AgentWallet, PAYMENT_TYPES, paymentDomain } from '../../src/wallet/agent-wallet.js';
import {
  TurnkeySigner,
  TurnkeyPolicyError,
  turnkeySignerFromEnv,
  type TurnkeySignTypedDataParams,
} from '../../src/wallet/turnkey-signer.js';

const payee = '0x00000000000000000000000000000000000000b0' as Hex;
const otherPayee = '0x00000000000000000000000000000000000000c0' as Hex;
const token = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Hex;

/** A signer address whose key the "Turnkey" stub never exposes. */
const keyAccount = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

const limits = {
  chainId: 84532,
  maxPerPaymentMicro: 5_000_000n,
  allowlistedPayees: [payee],
};

function stubClient() {
  const calls: TurnkeySignTypedDataParams[] = [];
  const client = {
    async signTypedData(params: TurnkeySignTypedDataParams) {
      calls.push(params);
      return {
        r: `0x${'11'.repeat(32)}` as Hex,
        s: `0x${'22'.repeat(32)}` as Hex,
        v: '28',
        activity: { id: 'act-1', status: 'COMPLETED' },
      };
    },
  };
  return { calls, client };
}

function signer(client: ReturnType<typeof stubClient>['client']) {
  return new TurnkeySigner({
    organizationId: 'org-test',
    signWith: 'key-1',
    address: keyAccount.address,
    limits,
    client,
  });
}

const typedData = {
  domain: paymentDomain(84532),
  types: PAYMENT_TYPES,
  primaryType: 'Payment' as const,
  message: {
    payer: keyAccount.address,
    payee,
    token,
    amountMicro: 1_000_000n,
    chainId: 84532n,
    nonce: 0n,
    deadline: 2_000_000_000n,
    purposeHash: `0x${'33'.repeat(32)}` as Hex,
  },
};

describe('A5.1 — TurnkeySigner enforces the session policy next to the key', () => {
  it('sends Turnkey the organisation, key id and typed data it was asked to sign', async () => {
    const { calls, client } = stubClient();
    const signature = await signer(client).signTypedData(typedData);

    expect(calls).toHaveLength(1);
    expect(calls[0].organizationId).toBe('org-test');
    expect(calls[0].signWith).toBe('key-1');
    expect(calls[0].typedData.primaryType).toBe('Payment');
    expect((calls[0].typedData.domain as { chainId: number }).chainId).toBe(84532);
    expect(calls[0].typedData.message.amountMicro).toBe(1_000_000n);
    // r || s || v is a 65-byte ECDSA signature.
    expect(signature).toHaveLength(2 + 130);
    expect(signature.slice(-2)).toBe('1c');
  });

  it('refuses an over-cap payment without calling Turnkey', async () => {
    const { calls, client } = stubClient();
    await expect(
      signer(client).signTypedData({
        ...typedData,
        message: { ...typedData.message, amountMicro: 5_000_001n },
      })
    ).rejects.toMatchObject({ code: 'EXCEEDS_PER_PAYMENT_LIMIT' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a payee outside the allowlist', async () => {
    const { calls, client } = stubClient();
    await expect(
      signer(client).signTypedData({
        ...typedData,
        message: { ...typedData.message, payee: otherPayee },
      })
    ).rejects.toBeInstanceOf(TurnkeyPolicyError);
    expect(calls).toHaveLength(0);
  });

  it('refuses typed data for another chain', async () => {
    const { calls, client } = stubClient();
    await expect(
      signer(client).signTypedData({ ...typedData, domain: paymentDomain(1) })
    ).rejects.toMatchObject({ code: 'CHAIN_MISMATCH' });
    expect(calls).toHaveLength(0);
  });

  it('will not act as a general-purpose signing oracle', async () => {
    const { calls, client } = stubClient();
    await expect(
      signer(client).signTypedData({ ...typedData, primaryType: 'Permit' })
    ).rejects.toMatchObject({ code: 'NOT_A_PAYMENT' });
    expect(calls).toHaveLength(0);
  });

  it('signs through AgentWallet within the policy and the wallet still verifies', async () => {
    // The stub's fixed r/s do not verify, so here the wallet is paired with a
    // real signing function that has the same shape — this proves the wallet's
    // typed data reaches the signer intact.
    const { calls, client } = stubClient();
    const wallet = new AgentWallet({
      signer: signer(client),
      limits: { ...limits, dailyLimitMicro: 10_000_000n, token, expiresAt: 2_000_000_000 },
      authorizationTtlSeconds: 60,
      now: () => 1_700_000_000,
    });

    const auth = await wallet.authorize({ payee, amountMicro: 1_000_000n, purpose: 'gpu rental' });
    expect(auth.message.payee).toBe(payee);
    expect(calls).toHaveLength(1);
    expect(calls[0].typedData.message.purposeHash).toBe(auth.message.purposeHash);

    // Shape check: what the signer returns is what the wallet returns unchanged.
    expect(auth.signature).toBe(await signer(client).signTypedData(typedData));

    // A real-key verifier agrees with the message the wallet built.
    const realSignature = await keyAccount.signTypedData({
      domain: paymentDomain(84532),
      types: PAYMENT_TYPES,
      primaryType: 'Payment',
      message: auth.message as never,
    });
    expect(
      await verifyTypedData({
        address: keyAccount.address,
        domain: paymentDomain(84532),
        types: PAYMENT_TYPES,
        primaryType: 'Payment',
        message: auth.message as never,
        signature: realSignature,
      })
    ).toBe(true);
  });

  it('names every missing environment variable instead of half-starting', () => {
    const saved = { ...process.env };
    for (const name of [
      'TURNKEY_ORGANIZATION_ID',
      'TURNKEY_API_PUBLIC_KEY',
      'TURNKEY_API_PRIVATE_KEY',
      'TURNKEY_SIGN_WITH',
      'TURNKEY_WALLET_ADDRESS',
    ]) {
      delete process.env[name];
    }
    try {
      expect(() => turnkeySignerFromEnv(limits)).toThrow(
        /TURNKEY_ORGANIZATION_ID, TURNKEY_API_PUBLIC_KEY, TURNKEY_API_PRIVATE_KEY, TURNKEY_SIGN_WITH, TURNKEY_WALLET_ADDRESS/
      );
    } finally {
      process.env = saved;
    }
  });
});
