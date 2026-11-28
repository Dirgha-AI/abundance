import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { AbundanceBankEngine } from './engine.js';
import { BankAuthService } from './auth.js';
import { createBankRouter } from '../routes/bank.js';

test('BankAuthService enforces first-run setup lock, scrypt password check, and token revocation', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const auth = new BankAuthService('test-session-secret-only');
  const app = createBankRouter(bank, auth);

  // Unauthenticated access to protected bank state must fail with 401
  const unauthState = await app.request('/api/bank/state');
  assert.equal(unauthState.status, 401);

  // Status starts in first-run setup mode when env password is unset
  const status1 = (await (await app.request('/api/auth/status')).json()) as {
    requiresSetup: boolean;
  };
  assert.equal(status1.requiresSetup, true);

  // Claim first-run operator account
  const setupRes = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'ops@helios.aic',
      password: 'strong-treasury-password',
      displayName: 'Helios Sponsor',
    }),
  });
  assert.equal(setupRes.status, 201);
  const setupBody = (await setupRes.json()) as { token: string; session: { role: string } };
  assert.ok(setupBody.token);
  assert.equal(setupBody.session.role, 'sponsoring_admin');

  // Second setup attempt must be locked with 409
  const secondSetup = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'attacker@evil.io', password: 'password123' }),
  });
  assert.equal(secondSetup.status, 409);

  // Wrong password rejected with 401
  const badLogin = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'ops@helios.aic', password: 'wrong-password' }),
  });
  assert.equal(badLogin.status, 401);

  // Valid Bearer token grants access to /api/bank/state
  const authState = await app.request('/api/bank/state', {
    headers: { Authorization: `Bearer ${setupBody.token}` },
  });
  assert.equal(authState.status, 200);

  // Logout revokes token immediately
  const logoutRes = await app.request('/api/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${setupBody.token}` },
  });
  assert.equal(logoutRes.status, 200);

  const afterLogout = await app.request('/api/bank/state', {
    headers: { Authorization: `Bearer ${setupBody.token}` },
  });
  assert.equal(afterLogout.status, 401);
});

test('BankAuthService verifies real EIP-191 SIWE wallet signatures and blocks nonce replay', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const auth = new BankAuthService('test-siwe-secret-only');
  const app = createBankRouter(bank, auth);

  // Deterministic ephemeral test key for cryptographic EIP-191 verification
  const testAccount = privateKeyToAccount(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
  );

  const nonceRes = await app.request('/api/auth/wallet/nonce', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: testAccount.address }),
  });
  assert.equal(nonceRes.status, 200);
  const challenge = (await nonceRes.json()) as { message: string; nonce: string };
  assert.ok(challenge.message.includes('Chain ID 44005'));

  const signature = await testAccount.signMessage({ message: challenge.message });

  const verifyRes = await app.request('/api/auth/wallet/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: testAccount.address, signature }),
  });
  assert.equal(verifyRes.status, 200);
  const verified = (await verifyRes.json()) as { token: string; session: { walletAddress: string } };
  assert.equal(verified.session.walletAddress.toLowerCase(), testAccount.address.toLowerCase());

  // Replaying the same signature must fail because nonce was consumed
  const replayRes = await app.request('/api/auth/wallet/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: testAccount.address, signature }),
  });
  assert.equal(replayRes.status, 401);
});

// --- MFA Tests ---

test('BankAuthService MFA enrollment and verification', async () => {
  const auth = new BankAuthService('test-mfa-secret');
  const userId = 'operator:test@helios.aic';

  // Enroll MFA
  const enrollment = await auth.beginMFAEnrollment(userId);
  assert.ok(enrollment.secret, 'MFA secret should be returned');
  assert.ok(enrollment.otpAuthUrl, 'OTP auth URL should be returned');
  assert.ok(enrollment.recoveryCodes, 'Recovery codes should be returned');
  assert.equal(enrollment.recoveryCodes.length, 8, 'Should have 8 recovery codes');

  // The authenticator secret must not become active until a valid code confirms setup.
  assert.equal(await auth.isMFAEnrolled(userId), false);
  assert.equal(await auth.confirmMFAEnrollment(userId, '000000'), false);
  const code = generateTotp(enrollment.secret, Math.floor(Date.now() / 30000));
  assert.equal(await auth.confirmMFAEnrollment(userId, code), true);
  assert.equal(await auth.isMFAEnrolled(userId), true);

  // Generate a valid TOTP code for current window
  assert.equal(await auth.verifyMFA(userId, code), false, 'A TOTP step must not be reusable');
  assert.equal(await auth.verifyMFA(userId, '000000'), false, 'Invalid TOTP code should be rejected');

  // Recovery codes are single-use
  const recoveryCode = enrollment.recoveryCodes[0];
  assert.equal(await auth.verifyMFA(userId, recoveryCode), true, 'First recovery code use should succeed');
  assert.equal(await auth.verifyMFA(userId, recoveryCode), false, 'Second recovery code use should fail');
});

function generateTotp(base32Secret: string, step: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of base32Secret) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

// --- Account Lockout Tests ---

test('BankAuthService locks account after failed login attempts', async () => {
  const auth = new BankAuthService('test-lockout-secret');
  const email = 'locked@helios.aic';

  // Account should not be locked initially
  const initialStatus = await auth.isAccountLocked(email);
  assert.equal(initialStatus.locked, false);

  const firstFailedLogin = new BankAuthService('test-integrated-lockout-secret');
  firstFailedLogin.claimFirstRunAdmin({ email, password: 'strong-password' });
  for (let attempt = 1; attempt <= 5; attempt++) {
    await assert.rejects(() => firstFailedLogin.loginWithPassword({ email, password: 'wrong-password' }));
  }
  await assert.rejects(
    () => firstFailedLogin.loginWithPassword({ email, password: 'strong-password' }),
    /locked/i,
    'Correct credentials must not bypass an active lockout'
  );

  // Record failed attempts up to the limit
  for (let i = 0; i < 4; i++) {
    const result = await auth.recordFailedLogin(email);
    assert.equal(result.locked, false, `Attempt ${i + 1} should not lock`);
    assert.equal(result.remainingAttempts, 4 - i, `Remaining after attempt ${i + 1}`);
  }

  // 5th attempt should lock
  const lockResult = await auth.recordFailedLogin(email);
  assert.equal(lockResult.locked, true, '5th failed attempt should lock account');
  assert.equal(lockResult.remainingAttempts, 0);
  assert.ok(lockResult.lockedUntil, 'Locked until timestamp should be set');

  // Account should now be locked
  const lockedStatus = await auth.isAccountLocked(email);
  assert.equal(lockedStatus.locked, true);
  assert.ok(lockedStatus.lockedUntil);

  // Clearing failed logins should unlock
  await auth.clearFailedLogins(email);
  const clearedStatus = await auth.isAccountLocked(email);
  assert.equal(clearedStatus.locked, false, 'Account should be unlocked after clearing');
});

// --- Session Fixation Tests ---

test('BankAuthService session fixation protection', () => {
  const auth = new BankAuthService('test-fixation-secret');
  const userId = 'operator:fixation@helios.aic';

  // Register a session JTI
  auth.registerSession(userId, 'jti-1');
  auth.registerSession(userId, 'jti-2');

  // Both sessions should be valid
  assert.equal(auth.isSessionValid('jti-1'), true);
  assert.equal(auth.isSessionValid('jti-2'), true);

  // Invalidate prior sessions (simulating login)
  const invalidatedCount = auth.invalidatePriorSessions(userId);
  assert.equal(invalidatedCount, 2, 'Should invalidate 2 prior sessions');

  // Both JTIs should now be revoked
  assert.equal(auth.isSessionValid('jti-1'), false, 'jti-1 should be revoked after fixation protection');
  assert.equal(auth.isSessionValid('jti-2'), false, 'jti-2 should be revoked after fixation protection');

  // New JTI should be valid
  assert.equal(auth.isSessionValid('jti-3'), true, 'New JTI should be valid');

  // Invalidate non-existent user should return 0
  const count = auth.invalidatePriorSessions('nonexistent@helios.aic');
  assert.equal(count, 0, 'Invalidating non-existent user should return 0');
});

test('password login with MFA issues only an opaque one-time challenge until MFA succeeds', async () => {
  const auth = new BankAuthService('test-mfa-login-secret');
  auth.claimFirstRunAdmin({ email: 'mfa@helios.aic', password: 'strong-password' });
  const enrollment = await auth.beginMFAEnrollment('operator:mfa@helios.aic');
  const enrollmentStep = Math.floor(Date.now() / 30000);
  const enrollmentCode = generateTotp(enrollment.secret, enrollmentStep);
  assert.equal(await auth.confirmMFAEnrollment('operator:mfa@helios.aic', enrollmentCode), true);

  const pending = await auth.loginWithPassword({ email: 'mfa@helios.aic', password: 'strong-password' });
  assert.equal(pending.mfaRequired, true);
  assert.equal(pending.token, '');
  assert.ok(pending.mfaChallengeId);
  assert.equal(auth.verifyBearerToken(`Bearer ${pending.token}`), null);

  await assert.rejects(() => auth.completeMFALogin({ challengeId: pending.mfaChallengeId!, mfaCode: '000000' }));
  const loginCode = generateTotp(enrollment.secret, enrollmentStep + 1);
  const completed = await auth.completeMFALogin({ challengeId: pending.mfaChallengeId!, mfaCode: loginCode });
  assert.ok(auth.verifyBearerToken(`Bearer ${completed.token}`));
  await assert.rejects(() => auth.completeMFALogin({ challengeId: pending.mfaChallengeId!, mfaCode: loginCode }));
});

test('BankAuthService requires a strong persistent signing secret in production', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousSecret = process.env.ABUNDANCE_SESSION_SECRET;
  process.env.NODE_ENV = 'production';
  delete process.env.ABUNDANCE_SESSION_SECRET;
  assert.throws(() => new BankAuthService(), /ABUNDANCE_SESSION_SECRET/);
  process.env.ABUNDANCE_SESSION_SECRET = 'x'.repeat(32);
  assert.doesNotThrow(() => new BankAuthService());
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousSecret === undefined) delete process.env.ABUNDANCE_SESSION_SECRET;
  else process.env.ABUNDANCE_SESSION_SECRET = previousSecret;
});
