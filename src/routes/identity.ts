/**
 * Identity routes — the HTTP surface for WebAuthn passkeys and OIDC SSO.
 *
 * Every route here delegates verification to EnterpriseIdentityService: the
 * challenge store, attestation/assertion verification, counter enforcement and
 * ID-token verification all live there. These handlers only move bytes and turn
 * a thrown verification error into a 401 with no session — never a token.
 *
 *   POST /api/auth/passkey/register/options   (bearer required)
 *   POST /api/auth/passkey/register/verify    (bearer required)
 *   POST /api/auth/passkey/login/options      (public)
 *   POST /api/auth/passkey/login/verify       (public)
 *   GET  /api/auth/oidc/start?provider=…      (public)
 *   GET  /api/auth/oidc/callback?code=&state= (public)
 *
 * Login and OIDC callback mint the same signed session token the password
 * endpoint returns, through BankAuthService.issueVerifiedSession, and issue the
 * same CSRF cookie.
 */

import { Hono } from 'hono';
import type { AuthSession, BankAuthService, OperatorRole } from '../bank/auth.js';
import type { EnterpriseIdentityService } from '../identity/service.js';
import type { EnterpriseRole } from '../identity/types.js';
import { issueCSRFCookie } from '../security/index.js';

interface RegistrationCredential {
  id: string;
  rawId: string;
  response: {
    attestationObject: string;
    clientDataJSON: string;
    transports?: string[];
  };
}

interface AssertionCredential {
  id: string;
  rawId: string;
  response: {
    authenticatorData: string;
    clientDataJSON: string;
    signature: string;
    userHandle?: string;
  };
}

/** Map a bank operator role onto the enterprise RBAC role used to enrol. */
function enterpriseRoleFor(role: OperatorRole): EnterpriseRole {
  switch (role) {
    case 'sponsoring_admin':
      return 'sponsoring_member';
    case 'wallet_operator':
      return 'fleet_operator';
    default:
      return 'viewer';
  }
}

/** Map an enterprise RBAC role back onto the operator role a session carries. */
function operatorRoleFor(role: EnterpriseRole): OperatorRole {
  switch (role) {
    case 'sponsoring_member':
      return 'sponsoring_admin';
    case 'treasury_approver':
    case 'fleet_operator':
      return 'wallet_operator';
    default:
      return 'sandbox_operator';
  }
}

/** WebAuthn options carry binary fields; JSON clients need base64url strings. */
function toJsonOptions(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64url');
  if (Array.isArray(value)) return value.map(toJsonOptions);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = toJsonOptions(entry);
    return out;
  }
  return value;
}

function readRegistrationCredential(body: unknown): RegistrationCredential | null {
  const credential = (body as { credential?: unknown })?.credential;
  if (!credential || typeof credential !== 'object') return null;
  const record = credential as Partial<RegistrationCredential>;
  if (typeof record.id !== 'string' || record.id.length === 0) return null;
  if (typeof record.rawId !== 'string' || record.rawId.length === 0) return null;
  const response = record.response;
  if (
    !response ||
    typeof response.attestationObject !== 'string' ||
    typeof response.clientDataJSON !== 'string'
  ) {
    return null;
  }
  return {
    id: record.id,
    rawId: record.rawId,
    response: {
      attestationObject: response.attestationObject,
      clientDataJSON: response.clientDataJSON,
      transports: Array.isArray(response.transports) ? response.transports : undefined,
    },
  };
}

function readAssertionCredential(body: unknown): AssertionCredential | null {
  const credential = (body as { credential?: unknown })?.credential;
  if (!credential || typeof credential !== 'object') return null;
  const record = credential as Partial<AssertionCredential>;
  if (typeof record.id !== 'string' || record.id.length === 0) return null;
  if (typeof record.rawId !== 'string' || record.rawId.length === 0) return null;
  const response = record.response;
  if (
    !response ||
    typeof response.authenticatorData !== 'string' ||
    typeof response.clientDataJSON !== 'string' ||
    typeof response.signature !== 'string'
  ) {
    return null;
  }
  return {
    id: record.id,
    rawId: record.rawId,
    response: {
      authenticatorData: response.authenticatorData,
      clientDataJSON: response.clientDataJSON,
      signature: response.signature,
      userHandle: typeof response.userHandle === 'string' ? response.userHandle : undefined,
    },
  };
}

export function createIdentityRouter(
  auth: BankAuthService,
  identity: EnterpriseIdentityService
): Hono {
  const router = new Hono();

  /** Attach the CSRF cookie the password login sets, and return the session pair. */
  function respondWithSession(
    c: { header: (name: string, value: string) => void },
    issued: { token: string; session: AuthSession },
    extra: Record<string, unknown> = {}
  ) {
    const { token: csrfToken, setCookie } = issueCSRFCookie(c, issued.session.sub);
    c.header('Set-Cookie', setCookie);
    c.header('X-CSRF-Token', csrfToken);
    return { token: issued.token, session: issued.session, ...extra };
  }

  // ------------------------------------------------------------------
  // Passkey enrolment (requires an existing session)
  // ------------------------------------------------------------------

  router.post('/api/auth/passkey/register/options', async (c) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    if (!session) {
      return c.json({ error: 'Authentication required to enrol a passkey.' }, 401);
    }

    const body = (await c.req.json().catch(() => ({}))) as { displayName?: unknown };
    try {
      const { registrationId, publicKey } = identity.beginPasskeyRegistrationForSession({
        userId: session.sub,
        email: session.email ?? session.sub,
        displayName:
          typeof body.displayName === 'string' && body.displayName.length > 0
            ? body.displayName
            : session.displayName,
        role: enterpriseRoleFor(session.role),
      });
      return c.json({ registrationId, publicKey: toJsonOptions(publicKey) }, 200);
    } catch {
      return c.json({ error: 'Unable to start passkey registration.' }, 401);
    }
  });

  router.post('/api/auth/passkey/register/verify', async (c) => {
    const session = auth.verifyBearerToken(c.req.header('authorization'));
    if (!session) {
      return c.json({ error: 'Authentication required to enrol a passkey.' }, 401);
    }

    const body = await c.req.json().catch(() => ({}));
    const registrationId = (body as { registrationId?: unknown }).registrationId;
    const credential = readRegistrationCredential(body);
    if (typeof registrationId !== 'string' || !registrationId || !credential) {
      return c.json({ error: 'Passkey registration could not be verified.' }, 401);
    }

    try {
      const { credentialId } = await identity.completePasskeyRegistrationForSession({
        registrationId,
        userId: session.sub,
        credential,
      });
      return c.json({ registered: true, credentialId, method: 'webauthn_passkey' }, 201);
    } catch {
      return c.json({ error: 'Passkey registration could not be verified.' }, 401);
    }
  });

  // ------------------------------------------------------------------
  // Passkey login
  // ------------------------------------------------------------------

  router.post('/api/auth/passkey/login/options', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { email?: unknown };
    try {
      const email = typeof body.email === 'string' ? body.email : undefined;
      const { loginId, publicKey } = identity.beginPasskeyLoginForUser(email ? { email } : {});
      return c.json({ loginId, publicKey: toJsonOptions(publicKey) }, 200);
    } catch {
      return c.json({ error: 'Unable to start passkey login.' }, 401);
    }
  });

  router.post('/api/auth/passkey/login/verify', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const loginId = (body as { loginId?: unknown }).loginId;
    const credential = readAssertionCredential(body);
    if (typeof loginId !== 'string' || !loginId || !credential) {
      return c.json({ error: 'Passkey login failed.' }, 401);
    }

    try {
      const verified = await identity.completePasskeyLogin({ loginId, credential });
      const issued = auth.issueVerifiedSession({
        sub: verified.userId,
        email: verified.email,
        displayName: verified.displayName,
        role: operatorRoleFor(verified.role),
        method: 'webauthn_passkey',
      });
      auth.registerSession(issued.session.sub, issued.session.jti);
      return c.json(
        respondWithSession(c, issued, {
          method: 'webauthn_passkey',
          credentialId: verified.credentialId,
        }),
        200
      );
    } catch {
      return c.json({ error: 'Passkey login failed.' }, 401);
    }
  });

  // ------------------------------------------------------------------
  // OIDC SSO
  // ------------------------------------------------------------------

  router.get('/api/auth/oidc/start', async (c) => {
    const provider = c.req.query('provider') ?? '';
    try {
      const { authorizationUrl } = await identity.getOIDCAuthorizationUrl({
        provider,
        redirectTo: c.req.query('redirectTo') ?? '/',
      });
      return c.json({ authorizationUrl }, 200);
    } catch {
      return c.json({ error: 'Unknown or unconfigured OIDC provider.' }, 404);
    }
  });

  router.get('/api/auth/oidc/callback', async (c) => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) {
      return c.json({ error: 'OIDC callback requires code and state.' }, 401);
    }

    try {
      const verified = await identity.completeOIDCCallback({ code, state });
      const issued = auth.issueVerifiedSession({
        sub: verified.sub,
        email: verified.email,
        displayName: verified.displayName,
        role: operatorRoleFor(verified.role),
        method: 'oidc_sso',
      });
      auth.registerSession(issued.session.sub, issued.session.jti);
      return c.json(
        respondWithSession(c, issued, {
          method: 'oidc_sso',
          provisioned: verified.provisioned,
        }),
        200
      );
    } catch {
      return c.json({ error: 'OIDC login failed.' }, 401);
    }
  });

  return router;
}
