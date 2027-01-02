/**
 * Agent wallet — the boundary between an agent that proposes a payment and the
 * rails that settle it.
 *
 * The tests that matter here are the refusals. A wallet that authorizes everything
 * it is asked for is not a wallet; it is a key lying on the floor.
 */

import { describe, it, expect } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import type { Hex } from 'viem';
import {
  AgentWallet,
  WalletPolicyError,
  hashPurpose,
  paymentDomain,
  privateKeySigner,
  verifyPaymentAuthorization,
  PAYMENT_TYPES,
  type SpendLimits,
} from '../../src/wallet/agent-wallet.js';

const CHAIN_ID = 8453;
const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Hex;
const PAYEE = '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65' as Hex;
const OTHER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906' as Hex;

const NOW = 1_800_000_000;

function limits(overrides: Partial<SpendLimits> = {}): SpendLimits {
  return {
    chainId: CHAIN_ID,
    token: TOKEN,
    maxPerPaymentMicro: 10_000_000n,
    dailyLimitMicro: 25_000_000n,
    allowlistedPayees: [PAYEE],
    expiresAt: NOW + 3600,
    ...overrides,
  };
}

function setup(overrides: Partial<SpendLimits> = {}) {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const wallet = new AgentWallet({
    signer: privateKeySigner(key),
    limits: limits(overrides),
    now: () => NOW,
  });
  return { key, account, wallet };
}

describe('AgentWallet — policy enforcement', () => {
  it('authorizes a payment inside every limit', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 5_000_000n, purpose: 'gpu rental' });
    expect(auth.message.amountMicro).toBe(5_000_000n);
    expect(auth.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(wallet.spentToday).toBe(5_000_000n);
  });

  it('refuses a payment above the per-payment cap', async () => {
    const { wallet } = setup();
    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 10_000_001n, purpose: 'x' })
    ).rejects.toMatchObject({ code: 'EXCEEDS_PER_PAYMENT_LIMIT' });
  });

  it('refuses a payee that is not on the allowlist', async () => {
    const { wallet } = setup();
    await expect(
      wallet.authorize({ payee: OTHER, amountMicro: 1n, purpose: 'x' })
    ).rejects.toBeInstanceOf(WalletPolicyError);
  });

  it('refuses once the daily limit is reached, not after', async () => {
    const { wallet } = setup();
    await wallet.authorize({ payee: PAYEE, amountMicro: 10_000_000n, purpose: 'a' });
    await wallet.authorize({ payee: PAYEE, amountMicro: 10_000_000n, purpose: 'b' });
    // 20 spent; a 6 would cross the 25 limit.
    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 6_000_000n, purpose: 'c' })
    ).rejects.toMatchObject({ code: 'EXCEEDS_DAILY_LIMIT' });
    // And exactly the remainder still fits.
    const ok = await wallet.authorize({ payee: PAYEE, amountMicro: 5_000_000n, purpose: 'd' });
    expect(ok.message.amountMicro).toBe(5_000_000n);
  });

  it('refuses an expired session key', async () => {
    const { wallet } = setup({ expiresAt: NOW - 1 });
    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'x' })
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('refuses a non-positive amount and a malformed address', async () => {
    const { wallet } = setup({ allowlistedPayees: [] });
    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 0n, purpose: 'x' })
    ).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    await expect(
      wallet.authorize({ payee: '0xnotanaddress' as Hex, amountMicro: 1n, purpose: 'x' })
    ).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });
  });

  it('does not consume budget when signing fails', async () => {
    const signer = {
      address: OTHER,
      signTypedData: async () => {
        throw new Error('keystore locked');
      },
    };
    const wallet = new AgentWallet({ signer, limits: limits(), now: () => NOW });
    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 1_000_000n, purpose: 'x' })
    ).rejects.toThrow(/keystore locked/);
    expect(wallet.spentToday).toBe(0n);
  });

  it('issues a fresh nonce for every authorization', async () => {
    const { wallet } = setup();
    const a = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'a' });
    const b = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'b' });
    expect(a.message.nonce).toBe(0n);
    expect(b.message.nonce).toBe(1n);
  });

  it('caps the authorization deadline at the session expiry', async () => {
    const { wallet } = setup({ expiresAt: NOW + 30 });
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'a' });
    expect(auth.message.deadline).toBe(NOW + 30);
  });
});

describe('AgentWallet — signature verifies on the rails side', () => {
  it('round-trips an authorization through an independent verifier', async () => {
    const { wallet, account } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 2_500_000n, purpose: 'gpu rental' });

    const result = await verifyPaymentAuthorization(auth, {
      chainId: CHAIN_ID,
      token: TOKEN,
      now: NOW,
    });

    expect(result.valid).toBe(true);
    expect(result.payer?.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it('rejects an authorization replayed on another chain', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'a' });
    const result = await verifyPaymentAuthorization(auth, {
      chainId: 1,
      token: TOKEN,
      now: NOW,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/chain 8453/);
  });

  it('rejects an authorization for a different token', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'a' });
    const result = await verifyPaymentAuthorization(auth, {
      chainId: CHAIN_ID,
      token: OTHER,
      now: NOW,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/token/);
  });

  it('rejects an expired authorization', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1n, purpose: 'a' });
    const result = await verifyPaymentAuthorization(auth, {
      chainId: CHAIN_ID,
      token: TOKEN,
      now: NOW + 10_000,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/expired/);
  });

  it('rejects an authorization above the server-side policy cap', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 9_000_000n, purpose: 'a' });
    const result = await verifyPaymentAuthorization(auth, {
      chainId: CHAIN_ID,
      token: TOKEN,
      now: NOW,
      maxPerPaymentMicro: 1_000_000n,
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/policy cap/);
  });

  it('rejects a tampered amount, because the signature covers it', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1_000n, purpose: 'a' });
    const tampered = { ...auth, message: { ...auth.message, amountMicro: 9_000_000n } };
    const result = await verifyPaymentAuthorization(tampered, {
      chainId: CHAIN_ID,
      token: TOKEN,
      now: NOW,
    });
    expect(result.valid).toBe(false);
  });

  it('rejects an authorization whose signature came from another key', async () => {
    const { wallet } = setup();
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 1_000n, purpose: 'a' });
    const impostorKey = generatePrivateKey();
    const impostor = privateKeyToAccount(impostorKey);
    // Sign the same message with a different key, but keep the original payer field.
    const forgedSignature = await impostor.signTypedData({
      domain: paymentDomain(CHAIN_ID),
      types: PAYMENT_TYPES,
      primaryType: 'Payment',
      message: {
        payer: auth.message.payer,
        payee: auth.message.payee,
        token: auth.message.token,
        amountMicro: auth.message.amountMicro,
        chainId: BigInt(auth.message.chainId),
        nonce: auth.message.nonce,
        deadline: BigInt(auth.message.deadline),
        purposeHash: auth.message.purposeHash,
      },
    });
    const result = await verifyPaymentAuthorization(
      { message: auth.message, signature: forgedSignature },
      { chainId: CHAIN_ID, token: TOKEN, now: NOW }
    );
    expect(result.valid).toBe(false);
  });
});

describe('AgentWallet — purpose hashing', () => {
  it('is deterministic and distinguishes purposes', () => {
    expect(hashPurpose('gpu rental')).toBe(hashPurpose('gpu rental'));
    expect(hashPurpose('gpu rental')).not.toBe(hashPurpose('gpu rental '));
    expect(hashPurpose('')).toMatch(/^0x[0-9a-f]{64}$/);
  });
});


describe('AgentWallet — concurrency & zero-amount hardening', () => {
  it('enforces dailyLimitMicro atomically under concurrent authorize() calls', async () => {
    const clock = NOW;
    const baseSigner = privateKeySigner(generatePrivateKey());
    const delayedSigner = {
      address: baseSigner.address,
      async signTypedData(typedData: Parameters<typeof baseSigner.signTypedData>[0]) {
        await new Promise((r) => setTimeout(r, 15));
        return baseSigner.signTypedData(typedData);
      },
    };
    const wallet = new AgentWallet({
      signer: delayedSigner,
      limits: {
        chainId: CHAIN_ID,
        token: TOKEN,
        maxPerPaymentMicro: 10_000_000n,
        dailyLimitMicro: 20_000_000n,
        allowlistedPayees: [PAYEE],
        expiresAt: NOW + 3600,
      },
      now: () => clock,
    });

    const settled = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        wallet.authorize({ payee: PAYEE, amountMicro: 10_000_000n, purpose: `burst-${i}` })
      )
    );
    const fulfilled = settled.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<AgentWallet['authorize']>>> => r.status === 'fulfilled'
    );
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(8);
    expect(wallet.spentToday).toBe(20_000_000n);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(WalletPolicyError);
      expect((r.reason as WalletPolicyError).code).toBe('EXCEEDS_DAILY_LIMIT');
    }
    for (const r of fulfilled) {
      const v = await verifyPaymentAuthorization(r.value, {
        chainId: CHAIN_ID,
        token: TOKEN,
        now: clock,
        maxPerPaymentMicro: 10_000_000n,
      });
      expect(v.valid).toBe(true);
    }
  });

  it('releases reserved daily budget when the underlying signer fails', async () => {
    const baseSigner = privateKeySigner(generatePrivateKey());
    let shouldFail = true;
    const flakySigner = {
      address: baseSigner.address,
      async signTypedData(typedData: Parameters<typeof baseSigner.signTypedData>[0]) {
        if (shouldFail) throw new Error('HSM unavailable');
        return baseSigner.signTypedData(typedData);
      },
    };
    const wallet = new AgentWallet({
      signer: flakySigner,
      limits: { chainId: CHAIN_ID, token: TOKEN, maxPerPaymentMicro: 10_000_000n, dailyLimitMicro: 10_000_000n, allowlistedPayees: [PAYEE], expiresAt: NOW + 3600 },
      now: () => NOW,
    });

    await expect(
      wallet.authorize({ payee: PAYEE, amountMicro: 10_000_000n, purpose: 'fail' })
    ).rejects.toThrow('HSM unavailable');
    expect(wallet.spentToday).toBe(0n);

    shouldFail = false;
    const auth = await wallet.authorize({ payee: PAYEE, amountMicro: 10_000_000n, purpose: 'retry' });
    expect(auth.message.amountMicro).toBe(10_000_000n);
    expect(wallet.spentToday).toBe(10_000_000n);
  });

  it('rejects zero-amount signed authorizations in verifyPaymentAuthorization', async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const msg = {
      payer: signer.address,
      payee: PAYEE,
      token: TOKEN,
      amountMicro: 0n,
      chainId: CHAIN_ID,
      nonce: 1n,
      deadline: NOW + 300,
      purposeHash: hashPurpose('zero'),
    };
    const sig = await signer.signTypedData({
      domain: paymentDomain(CHAIN_ID),
      types: PAYMENT_TYPES,
      primaryType: 'Payment',
      message: {
        ...msg,
        chainId: BigInt(msg.chainId),
        deadline: BigInt(msg.deadline),
      },
    });
    const res = await verifyPaymentAuthorization(
      { message: msg, signature: sig },
      { chainId: CHAIN_ID, token: TOKEN, now: NOW }
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/positive/);
  });
});
