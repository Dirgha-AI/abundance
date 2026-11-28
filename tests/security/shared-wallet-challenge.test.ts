/**
 * A4.1d — a wallet sign-in nonce is issued by one daemon and redeemable on
 * another, exactly once.
 *
 * The signature check itself is viem's `verifyMessage`; these tests only need
 * the challenge lifecycle, so the signature is a dummy and the assertion is that
 * the challenge is consumed (the service reports the signature failure, which
 * proves it got past the nonce lookup) or that a second attempt finds nothing.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BankAuthService } from '../../src/bank/auth.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const pool = durable ? new Pool({ connectionString: url }) : null;
const wallet = '0x1234567890123456789012345678901234567890' as const;
const dummySignature = `0x${'11'.repeat(65)}` as `0x${string}`;

function daemon(): BankAuthService {
  return new BankAuthService('shared-wallet-suite-secret-0123456789ab');
}

async function expectChallengeMissing(service: BankAuthService): Promise<void> {
  await expect(
    service.verifyWalletLogin({ address: wallet, signature: dummySignature })
  ).rejects.toThrow(/challenge expired/i);
}

describe.skipIf(!durable)('A4.1d — wallet challenges are shared by every daemon', () => {
  beforeEach(async () => {
    const path = fileURLToPath(new URL('../../src/db/migrations/012_wallet_challenges.sql', import.meta.url));
    await pool!.query(readFileSync(path, 'utf8'));
    await pool!.query('TRUNCATE wallet_challenges');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('lets a challenge issued on A be redeemed on B', async () => {
    const alpha = daemon();
    const beta = daemon();
    const challenge = await alpha.createWalletChallenge(wallet);
    expect(challenge.nonce).toHaveLength(32);

    // A dummy signature reaches the cryptographic check on B, which means the
    // nonce lookup succeeded there.
    await expect(
      beta.verifyWalletLogin({ address: wallet, signature: dummySignature })
    ).rejects.toThrow(/signature verification failed/i);

    // And it is gone afterwards, on both daemons.
    await expectChallengeMissing(beta);
    await expectChallengeMissing(alpha);
  });

  it('refuses a nonce issued on one daemon to the other after a restart', async () => {
    const alpha = daemon();
    const challenge = await alpha.createWalletChallenge(wallet);
    const restarted = daemon();
    await expect(
      restarted.verifyWalletLogin({ address: wallet, signature: dummySignature })
    ).rejects.toThrow(/signature verification failed/i);
    expect(challenge.address.toLowerCase()).toBe(wallet.toLowerCase());
  });

  it('cannot be redeemed twice when two daemons race the same signature', async () => {
    const alpha = daemon();
    const beta = daemon();
    await alpha.createWalletChallenge(wallet);

    const results = await Promise.allSettled([
      alpha.verifyWalletLogin({ address: wallet, signature: dummySignature }),
      beta.verifyWalletLogin({ address: wallet, signature: dummySignature }),
    ]);
    const messages = results.map((result) =>
      result.status === 'rejected' ? (result.reason as Error).message : 'accepted'
    );
    // Exactly one attempt consumed the nonce; the other found nothing to redeem.
    expect(messages.filter((message) => /signature verification failed/i.test(message))).toHaveLength(1);
    expect(messages.filter((message) => /challenge expired/i.test(message))).toHaveLength(1);
  });

  it('replaces an older challenge for the same wallet', async () => {
    const alpha = daemon();
    const beta = daemon();
    const first = await alpha.createWalletChallenge(wallet);
    const second = await beta.createWalletChallenge(wallet);
    expect(second.nonce).not.toBe(first.nonce);

    const rows = await pool!.query('SELECT nonce FROM wallet_challenges');
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0].nonce).toBe(second.nonce);
  });
});
