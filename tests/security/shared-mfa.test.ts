/**
 * A4.1c — MFA enrollment and login challenges are shared by every daemon.
 *
 * Enrolling on one daemon used to leave another unable to verify, a login
 * challenge issued by one was unknown to the next, and a restart wiped both.
 * This runs two services against one PostgreSQL: enrol on A and verify on B, and
 * redeem a challenge issued by A on B.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BankAuthService } from '../../src/bank/auth.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const pool = durable ? new Pool({ connectionString: url }) : null;

function daemon(): BankAuthService {
  return new BankAuthService('shared-mfa-suite-secret-value-0123456789');
}

/** The service's own TOTP generator is private; mirror it from the mystery of the RFC. */
function totp(secret: string, step: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.replace(/=+$/, '').toUpperCase();
  let bits = '';
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

describe.skipIf(!durable)('A4.1c — MFA state is shared by every daemon', () => {
  beforeEach(async () => {
    const path = fileURLToPath(new URL('../../src/db/migrations/011_mfa_state.sql', import.meta.url));
    await pool!.query(readFileSync(path, 'utf8'));
    await pool!.query('TRUNCATE mfa_enrollments, mfa_pending_enrollments, mfa_challenges');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('verifies on another daemon a TOTP enrollment confirmed on the first', async () => {
    const alpha = daemon();
    const beta = daemon();
    const userId = 'operator:shared@helios.aic';

    const enrollment = await alpha.beginMFAEnrollment(userId);
    const step = Math.floor(Date.now() / 30000);
    expect(await alpha.confirmMFAEnrollment(userId, totp(enrollment.secret, step))).toBe(true);

    // A fresh service is a fresh process: no in-memory enrollment carried over.
    expect(await beta.isMFAEnrolled(userId)).toBe(true);
    expect(await beta.verifyMFA(userId, totp(enrollment.secret, step))).toBe(false);
    expect(await beta.verifyMFA(userId, totp(enrollment.secret, step + 1))).toBe(true);
  });

  it('refuses a TOTP step replayed on a second daemon', async () => {
    const alpha = daemon();
    const beta = daemon();
    const userId = 'operator:replay@helios.aic';
    const enrollment = await alpha.beginMFAEnrollment(userId);
    const step = Math.floor(Date.now() / 30000);
    await alpha.confirmMFAEnrollment(userId, totp(enrollment.secret, step));

    const code = totp(enrollment.secret, step + 1);
    const first = await alpha.verifyMFA(userId, code);
    const second = await beta.verifyMFA(userId, code);
    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it('consumes a recovery code only once across two daemons', async () => {
    const alpha = daemon();
    const beta = daemon();
    const userId = 'operator:recovery@helios.aic';
    const enrollment = await alpha.beginMFAEnrollment(userId);
    const step = Math.floor(Date.now() / 30000);
    await alpha.confirmMFAEnrollment(userId, totp(enrollment.secret, step));

    const recoveryCode = enrollment.recoveryCodes[0];
    expect(await alpha.verifyMFA(userId, recoveryCode)).toBe(true);
    expect(await beta.verifyMFA(userId, recoveryCode)).toBe(false);
  });

  it('lets a challenge issued during login on A be redeemed on B', async () => {
    const alpha = daemon();
    const beta = daemon();
    const email = 'challenge@helios.aic';
    alpha.claimFirstRunAdmin({ email, password: 'strong-password' });
    beta.claimFirstRunAdmin({ email, password: 'strong-password' });

    const enrollment = await alpha.beginMFAEnrollment(`operator:${email}`);
    const step = Math.floor(Date.now() / 30000);
    await alpha.confirmMFAEnrollment(`operator:${email}`, totp(enrollment.secret, step));

    const pending = await alpha.loginWithPassword({ email, password: 'strong-password' });
    expect(pending.mfaRequired).toBe(true);
    expect(pending.token).toBe('');
    expect(pending.mfaChallengeId).toBeTruthy();

    const completed = await beta.completeMFALogin({
      challengeId: pending.mfaChallengeId!,
      mfaCode: totp(enrollment.secret, step + 1),
    });
    expect(completed.token.length).toBeGreaterThan(0);

    // The challenge is one-time: a second redemption on either daemon fails.
    await expect(
      alpha.completeMFALogin({ challengeId: pending.mfaChallengeId!, mfaCode: totp(enrollment.secret, step + 2) })
    ).rejects.toThrow();
  });
});
