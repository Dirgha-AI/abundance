/**
 * OIDC ID-token verification against a live JWKS.
 *
 * Signature (RS256 / ES256), issuer, audience, expiry, issued-at and nonce are
 * all verified before any claim is trusted. The JWKS is cached with a TTL and
 * refetched when a token names a key id the cache does not hold; a failed fetch
 * always fails the verification closed — an unverified token is never accepted.
 */

import {
  createLocalJWKSet,
  decodeProtectedHeader,
  jwtVerify,
  type JSONWebKeySet,
  type JWK,
  type JWTPayload,
} from 'jose';
import { timingSafeEqual } from 'node:crypto';

export const DEFAULT_JWKS_TTL_MS = 10 * 60 * 1000;
const DEFAULT_JWKS_TIMEOUT_MS = 5_000;
const DEFAULT_CLOCK_TOLERANCE_SECONDS = 5;
const DEFAULT_ALGORITHMS = ['RS256', 'ES256'];

export interface CachedJwkSet {
  keys: JWK[];
  fetchedAt: number;
}

export class JwksCache {
  private readonly entries = new Map<string, CachedJwkSet>();
  private readonly pending = new Map<string, Promise<JWK[]>>();

  constructor(
    private readonly ttlMs: number = DEFAULT_JWKS_TTL_MS,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs: number = DEFAULT_JWKS_TIMEOUT_MS
  ) {}

  async keys(jwksUri: string, forceRefresh = false): Promise<JWK[]> {
    const cached = this.entries.get(jwksUri);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < this.ttlMs) {
      return cached.keys;
    }

    const inFlight = this.pending.get(jwksUri);
    if (inFlight) return inFlight;

    const request = this.fetchKeys(jwksUri)
      .then((keys) => {
        this.entries.set(jwksUri, { keys, fetchedAt: Date.now() });
        return keys;
      })
      .finally(() => {
        this.pending.delete(jwksUri);
      });

    this.pending.set(jwksUri, request);
    return request;
  }

  hasKeyId(keys: JWK[], kid: string | undefined): boolean {
    if (!kid) return keys.length > 0;
    return keys.some((key) => key.kid === kid);
  }

  private async fetchKeys(jwksUri: string): Promise<JWK[]> {
    const response = await this.fetchImpl(jwksUri, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(
        `JWKS fetch failed for ${jwksUri}: HTTP ${response.status}`
      );
    }

    const body = (await response.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys) || body.keys.length === 0) {
      throw new Error(`JWKS response from ${jwksUri} contained no keys.`);
    }
    return body.keys as JWK[];
  }
}

export const defaultJwksCache = new JwksCache();

export interface IdTokenVerificationConfig {
  issuer: string;
  audience: string | string[];
  jwksUri: string;
  algorithms?: string[];
  clockToleranceSeconds?: number;
  jwksCache?: JwksCache;
}

export interface VerifiedIdToken {
  sub: string;
  issuer: string;
  audience: string[];
  email?: string;
  name?: string;
  nonce: string;
  algorithm: string;
  keyId?: string;
  claims: JWTPayload;
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verify an ID token end to end and return its trusted claims. Throws on any
 * signature, issuer, audience, lifetime, nonce or subject failure.
 */
export async function verifyIdToken(input: {
  idToken: string;
  nonce: string;
  config: IdTokenVerificationConfig;
}): Promise<VerifiedIdToken> {
  const { idToken, nonce, config } = input;
  const cache = config.jwksCache ?? defaultJwksCache;
  const algorithms = config.algorithms ?? DEFAULT_ALGORITHMS;

  const header = decodeProtectedHeader(idToken);
  const algorithm = header.alg;
  if (typeof algorithm !== 'string' || !algorithms.includes(algorithm)) {
    throw new Error(
      `OIDC ID token signed with a disallowed algorithm: ${String(algorithm)}`
    );
  }
  const keyId = typeof header.kid === 'string' ? header.kid : undefined;

  let keys = await cache.keys(config.jwksUri);
  if (!cache.hasKeyId(keys, keyId)) {
    keys = await cache.keys(config.jwksUri, true);
    if (!cache.hasKeyId(keys, keyId)) {
      throw new Error(
        `OIDC ID token references an unknown key id: ${String(keyId)}`
      );
    }
  }

  const jwks = createLocalJWKSet({ keys } as unknown as JSONWebKeySet);
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: config.issuer,
    audience: config.audience,
    algorithms,
    clockTolerance: config.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS,
    requiredClaims: ['sub', 'exp', 'iat'],
  });

  if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new Error('OIDC ID token has no subject.');
  }

  const nowSeconds = Date.now() / 1000;
  const skew = config.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS;
  if (typeof payload.iat !== 'number' || payload.iat > nowSeconds + skew) {
    throw new Error('OIDC ID token issued-at time is invalid or in the future.');
  }

  if (typeof payload.nonce !== 'string') {
    throw new Error('OIDC ID token is missing the nonce claim.');
  }
  if (!constantTimeEquals(payload.nonce, nonce)) {
    throw new Error('OIDC nonce mismatch.');
  }

  const audience = Array.isArray(payload.aud)
    ? payload.aud
    : payload.aud
      ? [payload.aud]
      : [];

  const email =
    typeof payload.email === 'string'
      ? payload.email
      : typeof payload.preferred_username === 'string'
        ? payload.preferred_username
        : undefined;
  const name = typeof payload.name === 'string' ? payload.name : undefined;

  const verified: VerifiedIdToken = {
    sub: payload.sub,
    issuer: config.issuer,
    audience,
    nonce: payload.nonce,
    algorithm,
    claims: payload,
  };
  if (email !== undefined) verified.email = email;
  if (name !== undefined) verified.name = name;
  if (keyId !== undefined) verified.keyId = keyId;
  return verified;
}
