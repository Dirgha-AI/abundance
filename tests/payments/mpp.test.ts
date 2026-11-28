/**
 * S6 — MPP over x402 `exact`.
 *
 * The properties that matter are on the wire, so the tests talk to the wire:
 * a challenge a client can read, a credential the same server can turn back into
 * the `PAYMENT-SIGNATURE` it already verifies, and a receipt that names what was
 * paid. An `exact` credential must carry a real x402 payload — a different
 * scheme or method is refused rather than reinterpreted.
 */
import { describe, expect, it } from 'vitest';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequired } from '@x402/core/types';
import {
  MPP_ALREADY_CONSUMED_STATUS,
  MPP_RECEIPT_HEADER,
  encodeMppChallenge,
  encodeMppCredential,
  encodeMppReceipt,
  mppChallengeFor,
  mppProblem,
  mppProblemStatus,
  parseMppChallenge,
  parseMppCredential,
  parseMppReceipt,
  paymentSignatureFromCredential,
} from '../../src/payments/mpp.js';

const paymentRequired = {
  x402Version: 2,
  accepts: [
    {
      scheme: 'exact',
      network: 'eip155:84532',
      maxAmountRequired: '4000000',
      resource: 'https://abundance.example/api/x402/resource/gpu-hour',
      description: 'One H100 hour',
      mimeType: 'application/json',
      payTo: '0x9000000000000000000000000000000000000001',
      maxTimeoutSeconds: 60,
      asset: '0x0000000000000000000000000000000000000002',
      extra: { name: 'tUSD8', version: '1' },
    },
  ],
} as unknown as PaymentRequired;

const payload = {
  x402Version: 2,
  network: 'eip155:84532',
  accepts: paymentRequired.accepts,
  accepted: paymentRequired.accepts[0],
  payload: {
    signature: `0x${'11'.repeat(65)}`,
    authorization: {
      from: '0x9000000000000000000000000000000000000003',
      to: '0x9000000000000000000000000000000000000001',
      value: '4000000',
      validAfter: '0',
      validBefore: '4102444800',
      nonce: `0x${'22'.repeat(32)}`,
    },
  },
} as unknown as PaymentPayload;

describe('challenge — WWW-Authenticate: Payment', () => {
  it('round-trips the x402 offer inline as method=exact', () => {
    const challenge = mppChallengeFor(paymentRequired, 'chal-1');
    const header = encodeMppChallenge(challenge);

    expect(header.startsWith('Payment ')).toBe(true);
    expect(header).toContain('method="exact"');
    expect(header).toContain('intent="charge"');

    const parsed = parseMppChallenge(header);
    expect(parsed?.id).toBe('chal-1');
    expect(parsed?.method).toBe('exact');
    expect(parsed?.intent).toBe('charge');
    // The offer survives the wire exactly: same asset, amount and payTo.
    expect(parsed?.request).toEqual(paymentRequired);
  });

  it('accepts unquoted params and reordered sections, and rejects other schemes', () => {
    const b64 = Buffer.from(JSON.stringify(paymentRequired), 'utf8').toString('base64url');
    const parsed = parseMppChallenge(`Payment method=exact, intent=charge, id=abc, request=${b64}`);
    expect(parsed).toMatchObject({ id: 'abc', method: 'exact', intent: 'charge' });

    expect(parseMppChallenge('Bearer realm="api"')).toBeNull();
    expect(parseMppChallenge(undefined)).toBeNull();
    // A truncated request is not a challenge a client can act on.
    expect(parseMppChallenge('Payment id="a", method="exact", intent="charge", request="!!!"')).toBeNull();
    expect(parseMppChallenge('Payment id="a", method="exact", intent="charge"')).toBeNull();
  });
});

describe('credential — Authorization: Payment', () => {
  it('parses back what it encoded, and yields the PAYMENT-SIGNATURE x402 verifies', () => {
    const credential = { challengeId: 'chal-1', method: 'exact', intent: 'charge', payload };
    const header = encodeMppCredential(credential);
    expect(header.startsWith('Payment ')).toBe(true);

    const parsed = parseMppCredential(header);
    expect(parsed?.challengeId).toBe('chal-1');
    expect(parsed?.method).toBe('exact');
    expect(parsed?.payload).toEqual(payload);

    // The single code path: the same EIP-3009 authorization the x402 route reads.
    const signatureHeader = paymentSignatureFromCredential(parsed!);
    expect(decodePaymentSignatureHeader(signatureHeader)).toEqual(payload);
  });

  it('distinguishes "not an MPP credential" from "a broken one"', () => {
    expect(parseMppCredential('Bearer eyJhbGciOi.abc')).toBeNull();
    expect(parseMppCredential(undefined)).toBeNull();
    expect(() => parseMppCredential('Payment not-base64-json')).toThrow(/base64url/);
    expect(() =>
      parseMppCredential(`Payment ${Buffer.from('{"challengeId":"c"}').toString('base64url')}`)
    ).toThrow(/method/);
    expect(() =>
      parseMppCredential(`Payment ${Buffer.from('{"challengeId":"c","method":"exact"}').toString('base64url')}`)
    ).toThrow(/payload/);
  });

  it('refuses a method or scheme this server does not offer', () => {
    const notExact = parseMppCredential(
      encodeMppCredential({ challengeId: 'c', method: 'subscription', payload })
    );
    expect(() => paymentSignatureFromCredential(notExact!)).toThrow(/not supported here/);

    const wrongScheme = parseMppCredential(
      encodeMppCredential({
        challengeId: 'c',
        method: 'exact',
        payload: {
          ...payload,
          accepted: { ...(paymentRequired.accepts[0] as object), scheme: 'upto' },
        },
      })
    );
    expect(() => paymentSignatureFromCredential(wrongScheme!)).toThrow(/not "exact"/);

    const noPayload = parseMppCredential(
      encodeMppCredential({ challengeId: 'c', method: 'exact', payload: 'not-an-object' })
    );
    expect(() => paymentSignatureFromCredential(noPayload!)).toThrow(/must be an x402 PaymentPayload/);
  });
});

describe('receipt and problems', () => {
  it('round-trips a receipt naming the challenge and the settlement reference', () => {
    const header = encodeMppReceipt({
      challengeId: 'chal-1',
      method: 'exact',
      reference: '0xabc123',
      settledAt: '2026-11-28T10:00:00.000Z',
    });
    expect(parseMppReceipt(header)).toEqual({
      challengeId: 'chal-1',
      method: 'exact',
      reference: '0xabc123',
      settledAt: '2026-11-28T10:00:00.000Z',
    });
    expect(parseMppReceipt('not json')).toBeNull();
    expect(MPP_RECEIPT_HEADER).toBe('Payment-Receipt');
  });

  it('maps problems to retryable 402, and a consumed payment to 403', () => {
    for (const code of ['malformed-credential', 'invalid-challenge', 'verification-failed'] as const) {
      expect(mppProblemStatus(code)).toBe(402);
      expect(mppProblem(code, 'detail')).toEqual({ error: 'detail', problem: code });
    }
    expect(MPP_ALREADY_CONSUMED_STATUS).toBe(403);
  });
});
