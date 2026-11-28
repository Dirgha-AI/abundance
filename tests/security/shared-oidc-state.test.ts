/**
 * A4.1c — an OIDC authorization state started on one daemon is finishable on
 * another, exactly once.
 *
 * The IdP is a local stub: every callback gets past the state lookup and fails at
 * the token exchange with a 400, which is the assertion we want — it proves the
 * ceremony (nonce and PKCE verifier) was found on the daemon that never issued it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BankAuthService } from '../../src/bank/auth.js';
import { EnterpriseIdentityService } from '../../src/identity/service.js';
import type { OIDCProviderConfig } from '../../src/identity/types.js';
import { OIDCStateStore } from '../../src/db/oidc-state-store.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const pool = durable ? new Pool({ connectionString: url }) : null;

let idp: Server;
let tokenEndpoint = '';

function daemon(): EnterpriseIdentityService {
  return new EnterpriseIdentityService(new BankAuthService('shared-oidc-suite-secret-0123456789ab'));
}

function provider(issuer: string, endpoint = tokenEndpoint): OIDCProviderConfig {
  return {
    issuer,
    clientId: 'abundance-client',
    clientSecret: 'client-secret',
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint: endpoint,
    userInfoEndpoint: `${issuer}/userinfo`,
    jwksUri: `${issuer}/jwks`,
    redirectUri: 'https://app.example/api/auth/oidc/callback',
    scopes: ['openid', 'email', 'profile'],
  };
}

describe.skipIf(!durable)('A4.1c — OIDC state is shared by every daemon', () => {
  beforeAll(async () => {
    idp = createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
    const address = idp.address();
    if (!address || typeof address === 'string') throw new Error('stub IdP failed to listen');
    tokenEndpoint = `http://127.0.0.1:${address.port}/token`;
  });

  beforeEach(async () => {
    const path = fileURLToPath(new URL('../../src/db/migrations/017_oidc_states.sql', import.meta.url));
    await pool!.query(readFileSync(path, 'utf8'));
    await pool!.query('TRUNCATE oidc_states');
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => idp.close(() => resolve()));
    await pool?.end();
  });

  it('lets a state issued on A be redeemed on B, once', async () => {
    const alpha = daemon();
    const beta = daemon();
    alpha.registerOIDCProvider(provider('https://idp.example'));
    beta.registerOIDCProvider(provider('https://idp.example'));

    const { state, authorizationUrl } = await alpha.getOIDCAuthorizationUrl({
      provider: 'https://idp.example',
      redirectTo: '/dashboard',
    });
    expect(authorizationUrl).toContain(`state=${state}`);
    expect(authorizationUrl).toContain('code_challenge=');

    // B never issued this state; reaching the token exchange means it found the
    // ceremony in shared storage.
    await expect(beta.completeOIDCCallback({ code: 'code-1', state })).rejects.toThrow(
      /token exchange failed/i
    );

    // Consumed on both.
    await expect(alpha.completeOIDCCallback({ code: 'code-1', state })).rejects.toThrow(
      /invalid or expired OIDC state/i
    );
    await expect(beta.completeOIDCCallback({ code: 'code-1', state })).rejects.toThrow(
      /invalid or expired OIDC state/i
    );
  });

  it('redeems one state exactly once when two daemons race it', async () => {
    const alpha = daemon();
    const beta = daemon();
    alpha.registerOIDCProvider(provider('https://idp.example'));
    beta.registerOIDCProvider(provider('https://idp.example'));

    const { state } = await alpha.getOIDCAuthorizationUrl({
      provider: 'https://idp.example',
      redirectTo: '/dashboard',
    });

    const settled = await Promise.allSettled([
      alpha.completeOIDCCallback({ code: 'code-1', state }),
      beta.completeOIDCCallback({ code: 'code-1', state }),
    ]);
    const messages = settled.map((r) => (r.status === 'rejected' ? String(r.reason) : 'resolved'));
    expect(messages.filter((m) => /token exchange failed/i.test(m))).toHaveLength(1);
    expect(messages.filter((m) => /invalid or expired OIDC state/i.test(m))).toHaveLength(1);
  });

  it('carries the provider binding across daemons', async () => {
    const alpha = daemon();
    const beta = daemon();
    alpha.registerOIDCProvider(provider('https://idp.example'));

    const { state } = await alpha.getOIDCAuthorizationUrl({
      provider: 'https://idp.example',
      redirectTo: '/dashboard',
    });

    // The state is valid on B, which is how the error names the provider it
    // carried — no provider configured on B.
    await expect(beta.completeOIDCCallback({ code: 'code-1', state })).rejects.toThrow(
      /OIDC provider not found/i
    );
  });

  it('refuses an expired state and leaves no usable row', async () => {
    const beta = daemon();
    beta.registerOIDCProvider(provider('https://idp.example'));
    const store = new OIDCStateStore(url);
    await store.issue({
      state: 'expired-state',
      nonce: 'n',
      codeVerifier: 'v',
      redirectTo: '/',
      provider: 'https://idp.example',
      createdAt: Date.now() - 600_000,
      expiresAt: Date.now() - 1,
    });

    await expect(
      beta.completeOIDCCallback({ code: 'code-1', state: 'expired-state' })
    ).rejects.toThrow(/invalid or expired OIDC state/i);

    const remaining = await pool!.query('SELECT 1 FROM oidc_states WHERE state = $1', [
      'expired-state',
    ]);
    expect(remaining.rowCount).toBe(0);
  });
});
