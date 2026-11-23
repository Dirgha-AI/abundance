import test from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { AbundanceBankEngine } from './engine.js';
import { BankAuthService } from './auth.js';
import { createBankRouter } from '../routes/bank.js';

test('BankAuthService enforces first-run setup lock, scrypt password check, and token revocation', async () => {
  const bank = new AbundanceBankEngine();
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
  const bank = new AbundanceBankEngine();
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
