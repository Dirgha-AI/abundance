/**
 * OIDC ID-token verification tests.
 *
 * A real node:http server on 127.0.0.1 serves a JWKS, tokens are signed with
 * locally generated RSA / EC keys via jose, and every refusal case is a real
 * cryptographic or claim mismatch. No network access beyond localhost.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { JwksCache, verifyIdToken } from '../../src/identity/oidc-token.js';

const ISSUER = 'https://idp.abundance.example';
const AUDIENCE = 'abundance-bank';
const NONCE = 'nonce-0af1c2';

interface KeyMaterial {
  kid: string;
  alg: 'RS256' | 'ES256';
  privateKey: CryptoKey;
  jwk: JWK;
}

async function makeKey(kid: string, alg: 'RS256' | 'ES256'): Promise<KeyMaterial> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(publicKey);
  return { kid, alg, privateKey, jwk: { ...jwk, kid, alg, use: 'sig' } };
}

interface TokenOptions {
  key?: KeyMaterial;
  issuer?: string | null;
  audience?: string | null;
  subject?: string | null;
  nonce?: string | null;
  expiresInSeconds?: number;
  issuedAtOffsetSeconds?: number;
  kid?: string;
  algorithm?: string;
}

async function signToken(key: KeyMaterial, options: TokenOptions = {}): Promise<string> {
  const payload: Record<string, unknown> = {
    email: 'approver@abundance.example',
    name: 'Approver',
  };
  if (options.nonce !== null) {
    payload.nonce = options.nonce ?? NONCE;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: options.algorithm ?? key.alg, kid: options.kid ?? key.kid })
    .setIssuedAt(nowSeconds + (options.issuedAtOffsetSeconds ?? 0))
    .setExpirationTime(nowSeconds + (options.expiresInSeconds ?? 300));

  if (options.issuer !== null) jwt.setIssuer(options.issuer ?? ISSUER);
  if (options.audience !== null) jwt.setAudience(options.audience ?? AUDIENCE);
  if (options.subject !== null) jwt.setSubject(options.subject ?? 'subject-42');

  return jwt.sign(key.privateKey);
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function unsignedToken(algorithm: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = { alg: algorithm, typ: 'JWT', kid: 'rsa-key-1' };
  const payload = {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'subject-42',
    nonce: NONCE,
    iat: nowSeconds,
    exp: nowSeconds + 300,
  };
  return `${encodeSegment(header)}.${encodeSegment(payload)}.`;
}

function flipSignature(token: string): string {
  const [header, payload, signature] = token.split('.');
  const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  return `${header}.${payload}.${flipped}`;
}

describe('verifyIdToken', () => {
  let server: Server;
  let jwksUri: string;
  let published: JWK[];
  let hits: number;
  let rsaKey: KeyMaterial;
  let ecKey: KeyMaterial;

  beforeEach(async () => {
    rsaKey = await makeKey('rsa-key-1', 'RS256');
    ecKey = await makeKey('ec-key-1', 'ES256');
    published = [rsaKey.jwk];
    hits = 0;

    server = createServer((_req, res) => {
      hits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: published }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    jwksUri = `http://127.0.0.1:${address.port}/jwks.json`;
  });

  afterEach(async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  function config(cache: JwksCache = new JwksCache()) {
    return { issuer: ISSUER, audience: AUDIENCE, jwksUri, jwksCache: cache };
  }

  it('verifies a valid RS256 token and exposes the trusted claims', async () => {
    const token = await signToken(rsaKey);
    const verified = await verifyIdToken({ idToken: token, nonce: NONCE, config: config() });

    expect(verified.sub).toBe('subject-42');
    expect(verified.issuer).toBe(ISSUER);
    expect(verified.audience).toEqual([AUDIENCE]);
    expect(verified.email).toBe('approver@abundance.example');
    expect(verified.algorithm).toBe('RS256');
    expect(verified.keyId).toBe('rsa-key-1');
  });

  it('verifies a valid ES256 token', async () => {
    published = [ecKey.jwk];
    const token = await signToken(ecKey);
    const verified = await verifyIdToken({ idToken: token, nonce: NONCE, config: config() });

    expect(verified.sub).toBe('subject-42');
    expect(verified.algorithm).toBe('ES256');
  });

  it('refuses a token with a tampered signature', async () => {
    const token = await signToken(rsaKey);
    await expect(
      verifyIdToken({ idToken: flipSignature(token), nonce: NONCE, config: config() })
    ).rejects.toThrow();
  });

  it('refuses a token from the wrong issuer', async () => {
    const token = await signToken(rsaKey, { issuer: 'https://evil.example' });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/iss|issuer/i);
  });

  it('refuses a token minted for a different audience', async () => {
    const token = await signToken(rsaKey, { audience: 'some-other-client' });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/aud|audience/i);
  });

  it('refuses an expired token', async () => {
    const token = await signToken(rsaKey, { expiresInSeconds: -60 });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/exp/i);
  });

  it('refuses a token that answers a different nonce', async () => {
    const token = await signToken(rsaKey, { nonce: 'nonce-someone-else' });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/nonce/i);
  });

  it('refuses a token with no nonce claim', async () => {
    const token = await signToken(rsaKey, { nonce: null });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/nonce/i);
  });

  it('refuses a token with no subject', async () => {
    const token = await signToken(rsaKey, { subject: null });
    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/sub|subject/i);
  });

  it('refuses an unsigned (alg: none) token', async () => {
    await expect(
      verifyIdToken({ idToken: unsignedToken('none'), nonce: NONCE, config: config() })
    ).rejects.toThrow(/algorithm/i);
  });

  it('refuses a token signed with an algorithm outside the allowlist', async () => {
    await expect(
      verifyIdToken({ idToken: unsignedToken('HS256'), nonce: NONCE, config: config() })
    ).rejects.toThrow(/algorithm/i);
  });

  it('fails closed when the JWKS endpoint is unreachable', async () => {
    const token = await signToken(rsaKey);
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(
      verifyIdToken({
        idToken: token,
        nonce: NONCE,
        config: { issuer: ISSUER, audience: AUDIENCE, jwksUri, jwksCache: new JwksCache() },
      })
    ).rejects.toThrow();
  });

  it('serves repeated verifications from the JWKS cache', async () => {
    const cache = new JwksCache();
    await verifyIdToken({ idToken: await signToken(rsaKey), nonce: NONCE, config: config(cache) });
    await verifyIdToken({ idToken: await signToken(rsaKey), nonce: NONCE, config: config(cache) });

    expect(hits).toBe(1);
  });

  it('refetches the JWKS when a token names an unknown key id', async () => {
    const cache = new JwksCache();
    await verifyIdToken({ idToken: await signToken(rsaKey), nonce: NONCE, config: config(cache) });
    expect(hits).toBe(1);

    const rotatedKey = await makeKey('rsa-key-2', 'RS256');
    published = [rotatedKey.jwk];

    const verified = await verifyIdToken({
      idToken: await signToken(rotatedKey),
      nonce: NONCE,
      config: config(cache),
    });

    expect(verified.keyId).toBe('rsa-key-2');
    expect(hits).toBe(2);
  });

  it('refuses a token whose key id never appears in the JWKS', async () => {
    const rogue = await makeKey('rogue-key', 'RS256');
    const token = await signToken(rogue);

    await expect(
      verifyIdToken({ idToken: token, nonce: NONCE, config: config() })
    ).rejects.toThrow(/unknown key id/i);
  });

  it('refuses a malformed token', async () => {
    await expect(
      verifyIdToken({ idToken: 'not-a-jwt', nonce: NONCE, config: config() })
    ).rejects.toThrow();
  });
});
