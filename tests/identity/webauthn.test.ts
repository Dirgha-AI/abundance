/**
 * WebAuthn verification tests.
 *
 * The fixtures are real: a P-256 keypair is generated per test, the COSE public
 * key, authenticatorData and clientDataJSON are built from bytes, and the
 * assertion is signed with node:crypto. Nothing here mocks the verifier — each
 * refusal case is a genuine cryptographic failure.
 */

import { describe, it, expect } from 'vitest';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signWithKey,
  type KeyObject,
} from 'node:crypto';
import { verifyAssertion, verifyRegistration } from '../../src/identity/webauthn.js';
import { EnterpriseIdentityService } from '../../src/identity/service.js';
import type { BankAuthService } from '../../src/bank/auth.js';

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
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ])
  );

  const credentialId = randomBytes(32);
  return {
    id: credentialId.toString('base64url'),
    credentialId,
    coseKey,
    privateKey,
  };
}

function authenticatorData(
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
    Buffer.alloc(16), // AAGUID
    length,
    attested.credentialId,
    attested.coseKey,
  ]);
}

function clientDataJSON(type: string, challenge: string, origin: string): Buffer {
  return Buffer.from(
    JSON.stringify({ type, challenge, origin, crossOrigin: false }),
    'utf8'
  );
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

function signAssertion(
  privateKey: KeyObject,
  authData: Buffer,
  clientData: Buffer
): Buffer {
  const clientDataHash = createHash('sha256').update(clientData).digest();
  return signWithKey('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
}

interface RegistrationFixture {
  challenge: string;
  credential: {
    id: string;
    rawId: string;
    response: { attestationObject: string; clientDataJSON: string; transports: string[] };
  };
}

function makeRegistration(
  credential: CredentialFixture,
  overrides: {
    challenge?: string;
    origin?: string;
    rpId?: string;
    counter?: number;
  } = {}
): RegistrationFixture {
  const challenge = overrides.challenge ?? randomBytes(32).toString('base64url');
  const authData = authenticatorData(overrides.rpId ?? RP_ID, overrides.counter ?? 0, {
    credentialId: credential.credentialId,
    coseKey: credential.coseKey,
  });
  const clientData = clientDataJSON(
    'webauthn.create',
    challenge,
    overrides.origin ?? ORIGIN
  );

  return {
    challenge,
    credential: {
      id: credential.id,
      rawId: credential.id,
      response: {
        attestationObject: attestationObject(authData).toString('base64url'),
        clientDataJSON: clientData.toString('base64url'),
        transports: ['internal'],
      },
    },
  };
}

interface AssertionFixture {
  challenge: string;
  credential: {
    id: string;
    rawId: string;
    response: {
      authenticatorData: string;
      clientDataJSON: string;
      signature: string;
    };
  };
}

function makeAssertion(
  credential: CredentialFixture,
  overrides: {
    challenge?: string;
    origin?: string;
    rpId?: string;
    counter?: number;
    privateKey?: KeyObject;
    signature?: Buffer;
  } = {}
): AssertionFixture {
  const challenge = overrides.challenge ?? randomBytes(32).toString('base64url');
  const authData = authenticatorData(overrides.rpId ?? RP_ID, overrides.counter ?? 1);
  const clientData = clientDataJSON('webauthn.get', challenge, overrides.origin ?? ORIGIN);
  const signature =
    overrides.signature ??
    signAssertion(overrides.privateKey ?? credential.privateKey, authData, clientData);

  return {
    challenge,
    credential: {
      id: credential.id,
      rawId: credential.id,
      response: {
        authenticatorData: authData.toString('base64url'),
        clientDataJSON: clientData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    },
  };
}

function storedCredential(credential: CredentialFixture, counter = 0) {
  return {
    id: credential.id,
    publicKey: credential.coseKey.toString('base64url'),
    counter,
    transports: ['internal'],
  };
}

// --- registration ---------------------------------------------------------

describe('verifyRegistration', () => {
  it('verifies a valid attestation and returns the credential to store', async () => {
    const credential = makeCredential();
    const fixture = makeRegistration(credential, { counter: 7 });

    const verified = await verifyRegistration({
      response: fixture.credential,
      expectedChallenge: fixture.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
    });

    expect(verified.credentialId).toBe(credential.id);
    expect(verified.publicKey).toBe(credential.coseKey.toString('base64url'));
    expect(verified.counter).toBe(7);
    expect(verified.transports).toEqual(['internal']);
  });

  it('refuses an attestation built for a different challenge', async () => {
    const credential = makeCredential();
    const fixture = makeRegistration(credential);
    const wrongChallenge = randomBytes(32).toString('base64url');

    await expect(
      verifyRegistration({
        response: fixture.credential,
        expectedChallenge: wrongChallenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
      })
    ).rejects.toThrow(/challenge/i);
  });

  it('refuses an attestation whose client data came from another origin', async () => {
    const credential = makeCredential();
    const fixture = makeRegistration(credential, { origin: 'https://phishing.example' });

    await expect(
      verifyRegistration({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
      })
    ).rejects.toThrow(/origin/i);
  });

  it('refuses an attestation bound to a different RP ID', async () => {
    const credential = makeCredential();
    const fixture = makeRegistration(credential, { rpId: 'evil.example' });

    await expect(
      verifyRegistration({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
      })
    ).rejects.toThrow(/RP ID|rpId/i);
  });
});

// --- assertion ------------------------------------------------------------

describe('verifyAssertion', () => {
  it('verifies a correctly signed assertion', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential, { counter: 12 });

    const verified = await verifyAssertion({
      response: fixture.credential,
      expectedChallenge: fixture.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: storedCredential(credential, 11),
    });

    expect(verified.counter).toBe(12);
  });

  it('refuses an assertion with a single flipped signature byte', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential);
    const signature = Buffer.from(fixture.credential.response.signature, 'base64url');
    signature[signature.length - 1] ^= 0x01;

    await expect(
      verifyAssertion({
        response: {
          ...fixture.credential,
          response: { ...fixture.credential.response, signature: signature.toString('base64url') },
        },
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential),
      })
    ).rejects.toThrow(/signature/i);
  });

  it('refuses an assertion signed by a different private key', async () => {
    const credential = makeCredential();
    const attacker = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const fixture = makeAssertion(credential, { privateKey: attacker.privateKey });

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential),
      })
    ).rejects.toThrow(/signature/i);
  });

  it('refuses an assertion that answers a different challenge', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential);

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: randomBytes(32).toString('base64url'),
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential),
      })
    ).rejects.toThrow(/challenge/i);
  });

  it('refuses an assertion performed on a different origin', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential, { origin: 'https://phishing.example' });

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential),
      })
    ).rejects.toThrow(/origin/i);
  });

  it('refuses an assertion whose authenticator data is bound to another RP ID', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential, { rpId: 'evil.example' });

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential),
      })
    ).rejects.toThrow(/RP ID|rpId/i);
  });

  it('refuses an assertion whose counter did not advance (cloned authenticator)', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential, { counter: 41 });

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential, 41),
      })
    ).rejects.toThrow(/counter/i);
  });

  it('refuses an assertion whose counter went backwards', async () => {
    const credential = makeCredential();
    const fixture = makeAssertion(credential, { counter: 3 });

    await expect(
      verifyAssertion({
        response: fixture.credential,
        expectedChallenge: fixture.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: storedCredential(credential, 9),
      })
    ).rejects.toThrow(/counter/i);
  });
});

// --- service wiring -------------------------------------------------------

describe('EnterpriseIdentityService passkey flow', () => {
  it('registers a real credential, authenticates with it, and advances the counter', async () => {
    const previousOrigin = process.env.WEBAUTHN_ORIGIN;
    const previousRpId = process.env.WEBAUTHN_RP_ID;
    process.env.WEBAUTHN_ORIGIN = ORIGIN;
    process.env.WEBAUTHN_RP_ID = RP_ID;

    try {
      const service = new EnterpriseIdentityService(undefined as unknown as BankAuthService);
      const credential = makeCredential();
      const registration = makeRegistration(credential);

      const registered = await service.completePasskeyRegistration({
        registrationState: { userId: 'user-1', challenge: registration.challenge },
        credential: registration.credential,
        role: 'treasury_approver',
        email: 'approver@abundance.example',
        displayName: 'Approver',
      });

      expect(registered.credentialId).toBe(credential.id);
      const [stored] = service.listUserPasskeys('user-1');
      expect(stored.publicKey).toBe(credential.coseKey.toString('base64url'));

      const assertion = makeAssertion(credential, { counter: 4 });
      const session = await service.completePasskeyAuthentication({
        authState: { challenge: assertion.challenge, userId: 'user-1' },
        credential: assertion.credential,
      });

      expect(session.method).toBe('webauthn_passkey');
      expect(session.sub).toBe('user-1');
      expect(service.listUserPasskeys('user-1')[0].counter).toBe(4);

      const replay = makeAssertion(credential, { counter: 4 });
      await expect(
        service.completePasskeyAuthentication({
          authState: { challenge: replay.challenge, userId: 'user-1' },
          credential: replay.credential,
        })
      ).rejects.toThrow(/counter/i);
    } finally {
      if (previousOrigin === undefined) delete process.env.WEBAUTHN_ORIGIN;
      else process.env.WEBAUTHN_ORIGIN = previousOrigin;
      if (previousRpId === undefined) delete process.env.WEBAUTHN_RP_ID;
      else process.env.WEBAUTHN_RP_ID = previousRpId;
    }
  });
});
