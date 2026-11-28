/**
 * Identity route tests — passkey enrolment, passkey login and the OIDC callback.
 *
 * Every fixture is real: a fresh P-256 keypair per test, COSE public keys and
 * authenticator data built byte by byte, assertions signed with node:crypto,
 * and ID tokens signed with a jose RS256 key whose JWKS is served by a local
 * node:http server. Nothing mocks a verifier, so each refusal below is a genuine
 * verification failure answered with a 401 and no token.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signWithKey,
  type KeyObject,
} from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { BankAuthService } from '../../src/bank/auth.js';
import { ComplianceService } from '../../src/compliance/service.js';
import { EnterpriseIdentityService } from '../../src/identity/service.js';
import { createBankRouter } from '../../src/routes/bank.js';
import type { OIDCProviderConfig } from '../../src/identity/types.js';

const RP_ID = 'abundance.example';
const ORIGIN = 'https://app.abundance.example';

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;

// --- minimal CBOR encoder (definite lengths only) -------------------------

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  const buffer = Buffer.alloc(3);
  buffer[0] = (major << 5) | 25;
  buffer.writeUInt16BE(length, 1);
  return buffer;
}

function cbor(value: unknown): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([cborHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported value ${String(value)}`);
}

// --- authenticator fixtures ----------------------------------------------

interface CredentialFixture {
  id: string;
  credentialId: Buffer;
  coseKey: Buffer;
  privateKey: KeyObject;
}

function makeCredential(): CredentialFixture {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error('fixture: P-256 key has no affine coordinates');

  const coseKey = cbor(
    new Map<unknown, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ])
  );

  const credentialId = randomBytes(32);
  return { id: credentialId.toString('base64url'), credentialId, coseKey, privateKey };
}

function buildAuthData(
  rpId: string,
  counter: number,
  attested?: { credentialId: Buffer; coseKey: Buffer }
): Buffer {
  const head = Buffer.alloc(37);
  createHash('sha256').update(rpId).digest().copy(head, 0);
  head[32] =
    FLAG_USER_PRESENT | FLAG_USER_VERIFIED | (attested ? FLAG_ATTESTED_CREDENTIAL : 0);
  head.writeUInt32BE(counter, 33);
  if (!attested) return head;

  const length = Buffer.alloc(2);
  length.writeUInt16BE(attested.credentialId.length, 0);
  return Buffer.concat([
    head,
    Buffer.alloc(16),
    length,
    attested.credentialId,
    attested.coseKey,
  ]);
}

function clientDataJSON(type: string, challenge: string, origin: string): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
}

function attestationObject(authData: Buffer): Buffer {
  return cbor(
    new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map<string, unknown>()],
      ['authData', authData],
    ])
  );
}

function registrationCredential(
  credential: CredentialFixture,
  challenge: string,
  counter = 1
): { id: string; rawId: string; response: { attestationObject: string; clientDataJSON: string; transports: string[] } } {
  const authData = buildAuthData(RP_ID, counter, {
    credentialId: credential.credentialId,
    coseKey: credential.coseKey,
  });
  return {
    id: credential.id,
    rawId: credential.id,
    response: {
      attestationObject: attestationObject(authData).toString('base64url'),
      clientDataJSON: clientDataJSON('webauthn.create', challenge, ORIGIN).toString('base64url'),
      transports: ['internal'],
    },
  };
}

function assertionCredential(
  credential: CredentialFixture,
  challenge: string,
  counter: number,
  userHandle?: string
): {
  id: string;
  rawId: string;
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string;
  };
} {
  const authData = buildAuthData(RP_ID, counter);
  const clientData = clientDataJSON('webauthn.get', challenge, ORIGIN);
  const clientDataHash = createHash('sha256').update(clientData).digest();
  const signature = signWithKey(
    'sha256',
    Buffer.concat([authData, clientDataHash]),
    credential.privateKey
  );
  const response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string;
  } = {
    authenticatorData: authData.toString('base64url'),
    clientDataJSON: clientData.toString('base64url'),
    signature: signature.toString('base64url'),
  };
  if (userHandle) response.userHandle = Buffer.from(userHandle, 'utf8').toString('base64url');
  return { id: credential.id, rawId: credential.id, response };
}

// --- local OIDC provider --------------------------------------------------

interface OidcHarness {
  issuer: string;
  provider: OIDCProviderConfig;
  /** Serve this ID token from the provider's token endpoint. */
  serveIdToken: (idToken: string) => void;
  signIdToken: (claims: {
    nonce: string;
    sub?: string;
    email?: string;
    name?: string;
    expiresAt?: number;
    iss?: string;
  }) => Promise<string>;
  stop: () => Promise<void>;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
}

/** A port nothing is listening on (refused connections, never a timeout). */
async function closedPort(): Promise<number> {
  const scratch = createServer(() => {});
  const port = await listen(scratch);
  await closeServer(scratch);
  return port;
}

async function startOidcProvider(overrides: { jwksUri?: string } = {}): Promise<OidcHarness> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };

  let idToken = '';
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id_token: idToken, access_token: 'access-token' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const port = await listen(server);
  const issuer = `http://127.0.0.1:${port}`;

  return {
    issuer,
    provider: {
      issuer,
      clientId: 'abundance-console',
      clientSecret: 'client-secret',
      authorizationEndpoint: `${issuer}/authorize`,
      tokenEndpoint: `${issuer}/token`,
      userInfoEndpoint: `${issuer}/userinfo`,
      jwksUri: overrides.jwksUri ?? `${issuer}/jwks`,
      redirectUri: `${issuer}/callback`,
      scopes: ['openid', 'email', 'profile'],
    },
    serveIdToken: (token: string) => {
      idToken = token;
    },
    signIdToken: async (claims) => {
      const builder = new SignJWT({
        nonce: claims.nonce,
        email: claims.email ?? 'sso@abundance.example',
        name: claims.name ?? 'SSO Operator',
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(claims.iss ?? issuer)
        .setAudience('abundance-console')
        .setSubject(claims.sub ?? 'idp-user-1')
        .setIssuedAt()
        .setExpirationTime(claims.expiresAt ?? Math.floor(Date.now() / 1000) + 300);
      return builder.sign(privateKey);
    },
    stop: () => closeServer(server),
  };
}

// --- suite ----------------------------------------------------------------

describe('Identity routes — passkeys and OIDC', () => {
  let auth: BankAuthService;
  let identity: EnterpriseIdentityService;
  let app: ReturnType<typeof createBankRouter>;
  let adminToken: string;
  let adminSubject: string;

  // /api/auth/setup is rate limited per client IP (5 requests a minute, then a
  // 30-minute block) and that window is durable once DATABASE_URL is set. A fixed
  // IP would block the sixth test in this file and every run for the next half
  // hour, so each test gets its own client address and the rows are deleted after.
  const runId = randomUUID();
  let clientIp: string;

  afterAll(async () => {
    const url = process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    if (!url) return;
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: url });
    try {
      await pool.query('DELETE FROM rate_limit_windows WHERE identifier LIKE $1', [
        `auth_setup:test-${runId}%`,
      ]);
    } finally {
      await pool.end();
    }
  });

  beforeEach(async () => {
    process.env.WEBAUTHN_RP_ID = RP_ID;
    process.env.WEBAUTHN_ORIGIN = ORIGIN;
    clientIp = `test-${runId}-${randomUUID()}`;

    auth = new BankAuthService('test-identity-secret');
    identity = new EnterpriseIdentityService(auth);
    const comp = new ComplianceService(
      null as unknown as import('../../src/db/ledger.js').LedgerService
    );
    app = createBankRouter(new AbundanceBankEngine(), auth, identity, comp);

    const setupRes = await app.request('/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': clientIp },
      body: JSON.stringify({
        email: 'admin@helios.aic',
        password: 'strong-identity-password',
        displayName: 'Identity Admin',
      }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as { token: string; session: { sub: string } };
    adminToken = setupBody.token;
    adminSubject = setupBody.session.sub;
  });

  afterEach(() => {
    delete process.env.WEBAUTHN_RP_ID;
    delete process.env.WEBAUTHN_ORIGIN;
    vi.useRealTimers();
  });

  function authed(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${adminToken}`, ...extra };
  }

  async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  async function beginRegistration(): Promise<{ registrationId: string; challenge: string }> {
    const res = await post('/api/auth/passkey/register/options', {}, authed());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      registrationId: string;
      publicKey: { challenge: string; rp: { id: string }; user: { id: string } };
    };
    expect(typeof body.publicKey.challenge).toBe('string');
    expect(body.publicKey.rp.id).toBe(RP_ID);
    return { registrationId: body.registrationId, challenge: body.publicKey.challenge };
  }

  async function registerPasskey(counter = 1): Promise<CredentialFixture> {
    const credential = makeCredential();
    const { registrationId, challenge } = await beginRegistration();
    const res = await post(
      '/api/auth/passkey/register/verify',
      { registrationId, credential: registrationCredential(credential, challenge, counter) },
      authed()
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { registered: boolean; credentialId: string };
    expect(body.registered).toBe(true);
    expect(body.credentialId).toBe(credential.id);
    return credential;
  }

  async function beginLogin(email?: string): Promise<{
    loginId: string;
    challenge: string;
    allowCredentials: Array<{ id: string; type: string }>;
  }> {
    const res = await post('/api/auth/passkey/login/options', email ? { email } : {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      loginId: string;
      publicKey: { challenge: string; allowCredentials: Array<{ id: string; type: string }> };
    };
    return {
      loginId: body.loginId,
      challenge: body.publicKey.challenge,
      allowCredentials: body.publicKey.allowCredentials,
    };
  }

  describe('passkey enrolment', () => {
    it('refuses register/options without a bearer token', async () => {
      const res = await post('/api/auth/passkey/register/options', {});
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Authentication required to enrol a passkey.' });
    });

    it('refuses register/verify without a bearer token', async () => {
      const credential = makeCredential();
      const res = await post('/api/auth/passkey/register/verify', {
        registrationId: 'anything',
        credential: registrationCredential(credential, randomBytes(32).toString('base64url')),
      });
      expect(res.status).toBe(401);
    });

    it('issues creation options with a server-generated challenge', async () => {
      const first = await beginRegistration();
      const second = await beginRegistration();
      expect(first.challenge).not.toBe(second.challenge);
      expect(first.registrationId).not.toBe(second.registrationId);
    });

    it('enrols a real P-256 credential for the authenticated user', async () => {
      const credential = await registerPasskey(3);

      const stored = identity.listUserPasskeys(adminSubject);
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe(credential.id);
      expect(stored[0].publicKey).toBe(credential.coseKey.toString('base64url'));
      expect(stored[0].counter).toBe(3);
    });

    it('refuses a registration id the server never issued', async () => {
      const credential = makeCredential();
      const challenge = randomBytes(32).toString('base64url');
      const res = await post(
        '/api/auth/passkey/register/verify',
        { registrationId: 'not-a-real-ceremony', credential: registrationCredential(credential, challenge) },
        authed()
      );

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Passkey registration could not be verified.' });
      expect(identity.listUserPasskeys(adminSubject)).toHaveLength(0);
    });

    it('refuses a replayed registration id', async () => {
      const credential = makeCredential();
      const { registrationId, challenge } = await beginRegistration();
      const payload = {
        registrationId,
        credential: registrationCredential(credential, challenge),
      };

      const first = await post('/api/auth/passkey/register/verify', payload, authed());
      expect(first.status).toBe(201);

      const replay = await post('/api/auth/passkey/register/verify', payload, authed());
      expect(replay.status).toBe(401);
    });

    it('refuses an expired registration challenge', async () => {
      const credential = makeCredential();
      vi.useFakeTimers({ toFake: ['Date'] });
      const { registrationId, challenge } = await beginRegistration();

      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      const res = await post(
        '/api/auth/passkey/register/verify',
        { registrationId, credential: registrationCredential(credential, challenge) },
        authed()
      );

      expect(res.status).toBe(401);
      expect(identity.listUserPasskeys(adminSubject)).toHaveLength(0);
    });
  });

  describe('passkey login', () => {
    it('scopes the allow-list to the user credentials', async () => {
      const credential = await registerPasskey(2);
      const options = await beginLogin('admin@helios.aic');

      expect(options.allowCredentials.map((entry) => entry.id)).toEqual([credential.id]);
    });

    it('logs in with a real assertion and issues a usable session token', async () => {
      const credential = await registerPasskey(2);
      const options = await beginLogin('admin@helios.aic');

      const res = await post('/api/auth/passkey/login/verify', {
        loginId: options.loginId,
        credential: assertionCredential(credential, options.challenge, 3, adminSubject),
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        token: string;
        session: { sub: string; method: string; role: string };
        method: string;
      };
      expect(body.method).toBe('webauthn_passkey');
      expect(body.session.sub).toBe(adminSubject);
      expect(body.session.method).toBe('webauthn_passkey');
      expect(res.headers.get('X-CSRF-Token')).toBeTruthy();

      const me = await app.request('/api/auth/me', {
        headers: { Authorization: `Bearer ${body.token}` },
      });
      expect(me.status).toBe(200);
      expect(((await me.json()) as { session: { sub: string } }).session.sub).toBe(adminSubject);
    });

    it('refuses an unknown credential', async () => {
      await registerPasskey(2);
      const options = await beginLogin('admin@helios.aic');
      const stranger = makeCredential();

      const res = await post('/api/auth/passkey/login/verify', {
        loginId: options.loginId,
        credential: assertionCredential(stranger, options.challenge, 3),
      });

      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ error: 'Passkey login failed.' });
      expect(body).not.toHaveProperty('token');
    });

    it('refuses an assertion whose counter does not advance', async () => {
      const credential = await registerPasskey(5);
      const options = await beginLogin('admin@helios.aic');

      const res = await post('/api/auth/passkey/login/verify', {
        loginId: options.loginId,
        credential: assertionCredential(credential, options.challenge, 5),
      });

      expect(res.status).toBe(401);
    });

    it('refuses a replayed login challenge', async () => {
      const credential = await registerPasskey(2);
      const options = await beginLogin('admin@helios.aic');
      const payload = {
        loginId: options.loginId,
        credential: assertionCredential(credential, options.challenge, 3),
      };

      const first = await post('/api/auth/passkey/login/verify', payload);
      expect(first.status).toBe(200);

      const replay = await post('/api/auth/passkey/login/verify', payload);
      expect(replay.status).toBe(401);
    });

    it('refuses a login with no challenge id', async () => {
      const credential = await registerPasskey(2);
      const res = await post('/api/auth/passkey/login/verify', {
        credential: assertionCredential(credential, randomBytes(32).toString('base64url'), 3),
      });

      expect(res.status).toBe(401);
    });
  });

  describe('OIDC callback', () => {
    let provider: OidcHarness;

    beforeEach(async () => {
      provider = await startOidcProvider();
      identity.registerOIDCProvider(provider.provider);
    });

    afterEach(async () => {
      await provider.stop();
    });

    async function callback(query: string) {
      return app.request(`/api/auth/oidc/callback?${query}`);
    }

    it('provisions a user from a verified ID token and issues a session', async () => {
      const { state, nonce } = await identity.getOIDCAuthorizationUrl({
        provider: provider.issuer,
        redirectTo: '/dashboard',
      });

      provider.serveIdToken(await provider.signIdToken({ nonce, sub: 'idp-user-7' }));
      const res = await callback(`code=auth-code&state=${state}`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        token: string;
        session: { sub: string; email?: string; method: string };
        provisioned: boolean;
      };
      expect(body.provisioned).toBe(true);
      expect(body.session.sub).toBe('oidc:idp-user-7');
      expect(body.session.method).toBe('oidc_sso');

      const me = await app.request('/api/auth/me', {
        headers: { Authorization: `Bearer ${body.token}` },
      });
      expect(me.status).toBe(200);
    });

    it('matches an already provisioned subject on the next login', async () => {
      const first = await identity.getOIDCAuthorizationUrl({
        provider: provider.issuer,
        redirectTo: '/dashboard',
      });
      provider.serveIdToken(await provider.signIdToken({ nonce: first.nonce }));
      const firstRes = await callback(`code=code-1&state=${first.state}`);
      expect(firstRes.status).toBe(200);
      expect(((await firstRes.json()) as { provisioned: boolean }).provisioned).toBe(true);

      const second = await identity.getOIDCAuthorizationUrl({
        provider: provider.issuer,
        redirectTo: '/dashboard',
      });
      provider.serveIdToken(await provider.signIdToken({ nonce: second.nonce }));
      const secondRes = await callback(`code=code-2&state=${second.state}`);
      expect(secondRes.status).toBe(200);

      const body = (await secondRes.json()) as {
        provisioned: boolean;
        session: { sub: string };
      };
      expect(body.provisioned).toBe(false);
      expect(body.session.sub).toBe('oidc:idp-user-1');
    });

    it('refuses a state it never issued', async () => {
      provider.serveIdToken(await provider.signIdToken({ nonce: 'nonce' }));
      const res = await callback('code=auth-code&state=forged-state');

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'OIDC login failed.' });
    });

    it('refuses a token carrying the wrong nonce', async () => {
      const { state } = await identity.getOIDCAuthorizationUrl({
        provider: provider.issuer,
        redirectTo: '/dashboard',
      });
      provider.serveIdToken(await provider.signIdToken({ nonce: 'attacker-nonce' }));

      const res = await callback(`code=auth-code&state=${state}`);
      expect(res.status).toBe(401);
    });

    it('refuses an expired ID token', async () => {
      const { state, nonce } = await identity.getOIDCAuthorizationUrl({
        provider: provider.issuer,
        redirectTo: '/dashboard',
      });
      provider.serveIdToken(
        await provider.signIdToken({
          nonce,
          expiresAt: Math.floor(Date.now() / 1000) - 120,
        })
      );

      const res = await callback(`code=auth-code&state=${state}`);
      expect(res.status).toBe(401);
    });

    it('refuses when the provider JWKS is unreachable', async () => {
      const deadPort = await closedPort();
      const offline = await startOidcProvider({ jwksUri: `http://127.0.0.1:${deadPort}/jwks` });
      identity.registerOIDCProvider(offline.provider);

      try {
        const { state, nonce } = await identity.getOIDCAuthorizationUrl({
          provider: offline.issuer,
          redirectTo: '/dashboard',
        });
        offline.serveIdToken(await offline.signIdToken({ nonce }));

        const res = await callback(`code=auth-code&state=${state}`);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: 'OIDC login failed.' });
      } finally {
        await offline.stop();
      }
    });

    it('refuses when the token endpoint is unreachable', async () => {
      const deadPort = await closedPort();
      const offline = await startOidcProvider();
      identity.registerOIDCProvider({
        ...offline.provider,
        issuer: offline.issuer,
        tokenEndpoint: `http://127.0.0.1:${deadPort}/token`,
      });

      try {
        const { state } = await identity.getOIDCAuthorizationUrl({
          provider: offline.issuer,
          redirectTo: '/dashboard',
        });
        const res = await callback(`code=auth-code&state=${state}`);
        expect(res.status).toBe(401);
      } finally {
        await offline.stop();
      }
    });
  });
});
