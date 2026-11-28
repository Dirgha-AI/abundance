/**
 * A4.4 — access tokens are JWS with a `kid`, keys rotate without logging anyone
 * out, and nothing that could forge a token appears in an error.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { BankAuthService } from '../../src/bank/auth.js';

const firstKeyMaterial = 'first-signing-material-0123456789abcdef';
const secondKeyMaterial = 'second-signing-material-0123456789abcdef';
const claims = {
  sub: 'operator:jws@helios.aic',
  email: 'jws@helios.aic',
  role: 'sponsoring_admin' as const,
  method: 'password' as const,
};

function withKeys(value: string | undefined): void {
  if (value === undefined) delete process.env.AUTH_SIGNING_KEYS;
  else process.env.AUTH_SIGNING_KEYS = value;
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

afterEach(() => withKeys(undefined));

describe('A4.4 — JWS access tokens and key rotation', () => {
  it('names the signing key in the header as a kid', () => {
    withKeys(`kid-1:${firstKeyMaterial}`);
    const auth = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const { token } = auth.issueJWTAccessToken(claims);
    const [header, payload, sig] = token.split('.');
    expect(decode(header)).toMatchObject({ alg: 'HS256', typ: 'JWT', kid: 'kid-1' });
    expect(decode(payload)).not.toHaveProperty('kid');
    expect(sig.length).toBeGreaterThan(20);
  });

  it('still accepts a token signed with the previous key after rotation', () => {
    withKeys(`kid-1:${firstKeyMaterial}`);
    const before = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const { token: oldToken } = before.issueJWTAccessToken(claims);
    expect(before.verifyJWTAccessToken(oldToken)).not.toBeNull();

    withKeys(`kid-1:${firstKeyMaterial},kid-2:${secondKeyMaterial}`);
    const after = new BankAuthService('unused-fallback-0123456789abcdefghij');
    expect(after.verifyJWTAccessToken(oldToken)).not.toBeNull();

    const { token: newToken } = after.issueJWTAccessToken(claims);
    expect(decode(newToken.split('.')[0]).kid).toBe('kid-2');
    expect(after.verifyJWTAccessToken(newToken)).not.toBeNull();
  });

  it('refuses a token whose kid it does not hold', () => {
    withKeys(`kid-1:${firstKeyMaterial}`);
    const signer = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const [header, payload, sig] = signer.issueJWTAccessToken(claims).token.split('.');
    const forgedHeader = encode({ ...decode(header), kid: 'kid-unknown' });
    expect(signer.verifyJWTAccessToken(`${forgedHeader}.${payload}.${sig}`)).toBeNull();
  });

  it('refuses alg "none" even with a matching payload', () => {
    withKeys(`kid-1:${firstKeyMaterial}`);
    const auth = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const [, payload] = auth.issueJWTAccessToken(claims).token.split('.');
    const noneHeader = encode({ alg: 'none', typ: 'JWT', kid: 'kid-1' });
    expect(auth.verifyJWTAccessToken(`${noneHeader}.${payload}.`)).toBeNull();
  });

  it('refuses a token whose payload was edited', () => {
    withKeys(`kid-1:${firstKeyMaterial}`);
    const auth = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const [header, payload, sig] = auth.issueJWTAccessToken(claims).token.split('.');
    const edited = encode({ ...decode(payload), role: 'wallet_operator_impersonator' });
    expect(auth.verifyJWTAccessToken(`${header}.${edited}.${sig}`)).toBeNull();
    expect(auth.verifyJWTAccessToken(`${header}.${payload}.${sig}`)).not.toBeNull();
  });

  it('verifies a token signed by hand with an older, still-listed key', () => {
    withKeys(`kid-1:${firstKeyMaterial},kid-2:${secondKeyMaterial}`);
    const auth = new BankAuthService('unused-fallback-0123456789abcdefghij');
    const header = encode({ alg: 'HS256', typ: 'JWT', kid: 'kid-1' });
    const now = Math.floor(Date.now() / 1000);
    const payload = encode({
      ...claims,
      jti: 'hand-signed-jti',
      iat: now,
      exp: now + 600,
      iss: 'abundance-bank',
      aud: 'abundance-bank-api',
      type: 'access',
    });
    const sig = createHmac('sha256', firstKeyMaterial)
      .update(`${header}.${payload}`)
      .digest('base64url');
    expect(auth.verifyJWTAccessToken(`${header}.${payload}.${sig}`)).not.toBeNull();
  });

  it('keeps key material and bad input out of error messages', () => {
    withKeys('bad-entry-without-colon');
    let message = '';
    try {
      new BankAuthService('unused-fallback-0123456789abcdefghij');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('AUTH_SIGNING_KEYS');
    expect(message).not.toContain(firstKeyMaterial);
    expect(message).not.toContain('bad-entry-without-colon');
  });

  it('never echoes the submitted password or a token in a failed login error', async () => {
    withKeys(undefined);
    const auth = new BankAuthService('unused-fallback-0123456789abcdefghij');
    auth.claimFirstRunAdmin({ email: 'jws@helios.aic', password: 'CorrectPassword123!' });
    let message = '';
    try {
      await auth.loginWithPassword({ email: 'jws@helios.aic', password: 'WrongGuess-9f2b' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/invalid/i);
    expect(message).not.toContain('WrongGuess-9f2b');
    expect(message.split('.').length).toBeLessThan(3);
  });
});
