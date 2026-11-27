/**
 * WebAuthn relying-party verification (registration + assertion).
 *
 * All signature, origin, RP ID, challenge and counter checks go through
 * @simplewebauthn/server, which parses the COSE public key and verifies the
 * assertion signature over authenticatorData || SHA-256(clientDataJSON).
 */

import {
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { PasskeyTransport } from './types.js';

export interface RelyingParty {
  rpId: string;
  rpName: string;
  origin: string;
}

const KNOWN_TRANSPORTS: PasskeyTransport[] = [
  'usb',
  'nfc',
  'ble',
  'internal',
  'hybrid',
  'smart-card',
];

export function relyingPartyFromEnv(): RelyingParty {
  return {
    rpId: process.env.WEBAUTHN_RP_ID ?? 'localhost',
    rpName: process.env.WEBAUTHN_RP_NAME ?? 'Abundance Bank',
    origin: process.env.WEBAUTHN_ORIGIN ?? 'http://localhost:3000',
  };
}

export function normalizeTransports(
  transports: readonly string[] | undefined
): PasskeyTransport[] {
  if (!transports) return [];
  return transports.filter((t): t is PasskeyTransport =>
    (KNOWN_TRANSPORTS as string[]).includes(t)
  );
}

export interface RegistrationInput {
  id: string;
  rawId?: string;
  response: {
    attestationObject: string;
    clientDataJSON: string;
    transports?: string[];
  };
}

export interface AssertionInput {
  id: string;
  rawId?: string;
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string;
  };
}

export interface VerifiedRegistration {
  credentialId: string;
  /** base64url-encoded COSE public key */
  publicKey: string;
  counter: number;
  transports: PasskeyTransport[];
}

export interface StoredCredentialInput {
  id: string;
  /** base64url-encoded COSE public key */
  publicKey: string;
  counter: number;
  transports?: readonly string[];
}

export interface VerifiedAssertion {
  counter: number;
  userHandle?: string;
}

function toRegistrationJSON(input: RegistrationInput): RegistrationResponseJSON {
  return {
    id: input.id,
    rawId: input.rawId ?? input.id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      attestationObject: input.response.attestationObject,
      clientDataJSON: input.response.clientDataJSON,
      transports: normalizeTransports(input.response.transports),
    },
  } as RegistrationResponseJSON;
}

function toAssertionJSON(input: AssertionInput): AuthenticationResponseJSON {
  const response: AuthenticationResponseJSON = {
    id: input.id,
    rawId: input.rawId ?? input.id,
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      authenticatorData: input.response.authenticatorData,
      clientDataJSON: input.response.clientDataJSON,
      signature: input.response.signature,
    },
  };
  if (input.response.userHandle) {
    response.response.userHandle = input.response.userHandle;
  }
  return response;
}

/**
 * Verify an attestation response for a registration ceremony and return the
 * credential to store. Throws if the attestation, challenge, origin or RP ID
 * does not verify.
 */
export async function verifyRegistration(input: {
  response: RegistrationInput;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRPID: string;
}): Promise<VerifiedRegistration> {
  const { verified, registrationInfo } = await verifyRegistrationResponse({
    response: toRegistrationJSON(input.response),
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: input.expectedOrigin,
    expectedRPID: input.expectedRPID,
    requireUserVerification: true,
    supportedAlgorithmIDs: [-7, -257],
  });

  if (!verified || !registrationInfo) {
    throw new Error('Passkey registration attestation verification failed.');
  }

  const credential = registrationInfo.credential;
  return {
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: normalizeTransports(
      credential.transports ?? input.response.response.transports
    ),
  };
}

/**
 * Verify an assertion signature against a stored credential. Enforces the
 * signature counter strictly advancing: a counter that fails to advance is the
 * signature of a cloned authenticator and is refused.
 */
export async function verifyAssertion(input: {
  response: AssertionInput;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRPID: string;
  credential: StoredCredentialInput;
}): Promise<VerifiedAssertion> {
  const storedTransports = normalizeTransports(input.credential.transports);

  const { verified, authenticationInfo } = await verifyAuthenticationResponse({
    response: toAssertionJSON(input.response),
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: input.expectedOrigin,
    expectedRPID: input.expectedRPID,
    requireUserVerification: true,
    credential: {
      id: input.credential.id,
      publicKey: Buffer.from(input.credential.publicKey, 'base64url'),
      counter: input.credential.counter,
      transports: storedTransports,
    },
  });

  if (!verified) {
    throw new Error('Passkey assertion signature verification failed.');
  }

  const newCounter = authenticationInfo.newCounter;
  const countersSupported = newCounter > 0 || input.credential.counter > 0;
  if (countersSupported && newCounter <= input.credential.counter) {
    throw new Error(
      'Passkey signature counter did not advance: possible cloned authenticator.'
    );
  }

  const result: VerifiedAssertion = { counter: newCounter };
  if (input.response.response.userHandle) {
    result.userHandle = input.response.response.userHandle;
  }
  return result;
}
