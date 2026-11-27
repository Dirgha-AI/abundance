/**
 * EnterpriseIdentityService — OIDC/SAML SSO + WebAuthn passkeys + RBAC.
 *
 * Works alongside BankAuthService (password / SIWE / sandbox). Adds:
 *   - WebAuthn passkey registration & authentication (passwordless)
 *   - OIDC SSO (Okta, Google Workspace, Azure AD)
 *   - Four-role RBAC with granular permissions
 *   - Session upgrade: password/SIWE session can be upgraded to passkey
 *
 * Verification:
 *   - WebAuthn passkey registration and assertion are verified by
 *     @simplewebauthn/server: COSE public-key signature over
 *     authenticatorData || SHA-256(clientDataJSON), challenge, origin, RP ID
 *     and a strictly advancing signature counter (see ./webauthn.ts).
 *   - OIDC ID tokens are verified against the provider JWKS with RS256/ES256
 *     signature, issuer, audience, exp, iat and nonce checks (see ./oidc-token.ts).
 *
 * Relying-party configuration comes from WEBAUTHN_RP_ID, WEBAUTHN_RP_NAME and
 * WEBAUTHN_ORIGIN (defaults: localhost / Abundance Bank / http://localhost:3000).
 * The RBAC helpers (permissionsForRole / hasPermission) remain unchanged.
 */

import { randomBytes, createHash } from 'node:crypto';
import type { BankAuthService, AuthSession } from '../bank/auth.js';
import type {
  EnterpriseAuthSession,
  EnterpriseRole,
  IdentityMethod,
  Permission,
  StoredPasskeyCredential,
  OIDCProviderConfig,
} from './types.js';
import { permissionsForRole, hasPermission } from './types.js';
import {
  relyingPartyFromEnv,
  verifyAssertion,
  verifyRegistration,
  type RelyingParty,
} from './webauthn.js';
import { verifyIdToken } from './oidc-token.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 8; // 8 hours

/**
 * In-memory passkey store. Backed by PostgreSQL in production.
 */
interface PasskeyRegistryData {
  credentials: Map<string, StoredPasskeyCredential>; // credentialId -> credential
  userCredentials: Map<string, string[]>; // userId -> credentialId[]
}

/**
 * OIDC authorization state (PKCE + nonce) held in memory during the flow.
 * In production this should be in PostgreSQL or Redis with TTL.
 */
interface OIDCAuthState {
  nonce: string;
  codeVerifier: string;
  state: string;
  redirectTo: string;
  provider: string;
  createdAt: number;
}

/**
 * WebAuthn ceremonies complete within a single browser interaction, so a
 * challenge lives for minutes, not hours, and is consumed on first use.
 */
const PASSKEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * A challenge bound server-side to one ceremony attempt. The client never sees
 * the record, only the opaque id it must present back with the credential.
 */
interface PendingPasskeyCeremony {
  kind: 'registration' | 'login';
  challenge: string;
  /** Registration: the session it was issued to. Login: the user, when known. */
  userId?: string;
  /** Registration only: who the credential will be enrolled for. */
  profile?: PasskeyUserProfile;
  expiresAt: number;
}

interface PasskeyUserProfile {
  userId: string;
  email: string;
  displayName: string;
  role: EnterpriseRole;
}

/** Locally provisioned OIDC subject, matched by (issuer, sub) on later logins. */
interface OIDCUserRecord {
  userId: string;
  email?: string;
  displayName: string;
  role: EnterpriseRole;
  provider: string;
  subject: string;
  createdAt: number;
}

/**
 * Enterprise identity service. Extends BankAuthService with passkey + OIDC + RBAC.
 */
export class EnterpriseIdentityService {
  private readonly bankAuth: BankAuthService;
  private readonly passkeys: PasskeyRegistryData = {
    credentials: new Map(),
    userCredentials: new Map(),
  };
  private readonly oidcStates = new Map<string, OIDCAuthState>();
  private readonly passkeyCeremonies = new Map<string, PendingPasskeyCeremony>();
  private readonly passkeyProfiles = new Map<string, PasskeyUserProfile>();
  private readonly oidcUsers = new Map<string, OIDCUserRecord>();
  private readonly oidcProviders = new Map<string, OIDCProviderConfig>();
  private readonly samlProviders = new Map<string, any>();

  // In-memory enterprise sessions (jti -> session). Production: PostgreSQL.
  private enterpriseSessions = new Map<string, EnterpriseAuthSession>();

  constructor(bankAuth: BankAuthService) {
    this.bankAuth = bankAuth;
  }

  private get relyingParty(): RelyingParty {
    return relyingPartyFromEnv();
  }

  // ------------------------------------------------------------------
  // Role / Permission helpers
  // ------------------------------------------------------------------

  getRolePermissions(role: EnterpriseRole): Permission[] {
    return permissionsForRole(role);
  }

  checkPermission(session: EnterpriseAuthSession, permission: Permission): boolean {
    return hasPermission(session, permission);
  }

  // ------------------------------------------------------------------
  // WebAuthn Passkey Registration
  // ------------------------------------------------------------------

  /**
   * Begin passkey registration: returns the PublicKeyCredentialCreationOptions
     * for the client navigator.credentials.create() call.
   */
  beginPasskeyRegistration(input: {
    userId: string;
    email: string;
    displayName: string;
    role: EnterpriseRole;
  }): {
    publicKey: {
      rp: { name: string; id: string };
      user: { id: Uint8Array; name: string; displayName: string };
      challenge: Uint8Array;
      pubKeyCredParams: Array<{ type: string; alg: number }>;
      authenticatorSelection: {
        residentKey: 'required';
        userVerification: 'required';
      };
      timeout: number;
      excludeCredentials: Array<{ id: Uint8Array; type: string }>;
    };
    registrationState: { userId: string; challenge: string };
  } {
    const challenge = randomBytes(32);
    const challengeB64 = Buffer.from(challenge).toString('base64url');
    const rp = this.relyingParty;

    const excludeCredentials = Array.from(
      this.passkeys.userCredentials.get(input.userId) ?? []
    ).map((credId) => ({
      id: Buffer.from(credId, 'base64url'),
      type: 'public-key',
    }));

    const publicKey: any = {
      rp: {
        name: rp.rpName,
        id: rp.rpId,
      },
      user: {
        id: Buffer.from(input.userId),
        name: input.email,
        displayName: input.displayName,
      },
      challenge,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256
        { type: 'public-key', alg: -257 }, // RS256
      ],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      timeout: 60000,
      excludeCredentials,
    };

    const registrationState = {
      userId: input.userId,
      challenge: challengeB64,
    };

    return { publicKey, registrationState };
  }

  /**
   * Complete passkey registration: verify the client's attestation response
   * and store the credential.
   */
  async completePasskeyRegistration(input: {
    registrationState: { userId: string; challenge: string };
    credential: {
      id: string;
      rawId: string;
      response: {
        attestationObject: string;
        clientDataJSON: string;
        transports?: string[];
      };
    };
    role: EnterpriseRole;
    email: string;
    displayName: string;
  }): Promise<{ credentialId: string; session: EnterpriseAuthSession }> {
    const { registrationState, credential, role, email, displayName } = input;
    const rp = this.relyingParty;

    const verified = await verifyRegistration({
      response: {
        id: credential.id,
        rawId: credential.rawId,
        response: credential.response,
      },
      expectedChallenge: registrationState.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
    });

    const existing = this.passkeys.credentials.get(verified.credentialId);
    if (existing && existing.userId !== registrationState.userId) {
      throw new Error('Passkey credential is already registered to another user.');
    }

    const storedCredential: StoredPasskeyCredential = {
      id: verified.credentialId,
      userId: registrationState.userId,
      publicKey: verified.publicKey,
      counter: verified.counter,
      transports: verified.transports,
      createdAt: new Date().toISOString(),
    };
    this.passkeys.credentials.set(verified.credentialId, storedCredential);

    const userCreds = this.passkeys.userCredentials.get(registrationState.userId) ?? [];
    if (!userCreds.includes(verified.credentialId)) {
      userCreds.push(verified.credentialId);
    }
    this.passkeys.userCredentials.set(registrationState.userId, userCreds);
    this.passkeyProfiles.set(registrationState.userId, {
      userId: registrationState.userId,
      email,
      displayName,
      role,
    });

    const session = this.issueEnterpriseSession({
      userId: registrationState.userId,
      email,
      displayName,
      role,
      method: 'webauthn_passkey',
      passkeyId: verified.credentialId,
    });

    return { credentialId: verified.credentialId, session };
  }

  /**
   * Begin an enrolment ceremony for an already-authenticated session.
   *
   * The challenge is generated and stored here, bound to the session's user;
   * the caller only receives an opaque ceremony id. Rotation of the challenge
   * therefore cannot be driven from the client.
   */
  beginPasskeyRegistrationForSession(input: {
    userId: string;
    email: string;
    displayName: string;
    role: EnterpriseRole;
  }): {
    registrationId: string;
    publicKey: ReturnType<EnterpriseIdentityService['beginPasskeyRegistration']>['publicKey'];
  } {
    if (!input.userId) {
      throw new Error('Passkey registration requires an authenticated session.');
    }

    const { publicKey } = this.beginPasskeyRegistration({
      userId: input.userId,
      email: input.email,
      displayName: input.displayName,
      role: input.role,
    });

    const registrationId = this.storePasskeyCeremony({
      kind: 'registration',
      challenge: Buffer.from(publicKey.challenge).toString('base64url'),
      userId: input.userId,
      profile: {
        userId: input.userId,
        email: input.email,
        displayName: input.displayName,
        role: input.role,
      },
    });

    return { registrationId, publicKey };
  }

  /**
   * Complete an enrolment ceremony started by beginPasskeyRegistrationForSession.
   * The challenge is consumed before the attestation is verified, so a replayed
   * registration id is refused even when the first attempt failed.
   */
  async completePasskeyRegistrationForSession(input: {
    registrationId: string;
    userId: string;
    credential: {
      id: string;
      rawId: string;
      response: {
        attestationObject: string;
        clientDataJSON: string;
        transports?: string[];
      };
    };
  }): Promise<{ credentialId: string }> {
    const ceremony = this.consumePasskeyCeremony(input.registrationId, 'registration');
    if (!ceremony.userId || ceremony.userId !== input.userId) {
      throw new Error('Passkey registration challenge belongs to another session.');
    }
    const profile = ceremony.profile;
    if (!profile) {
      throw new Error('Passkey registration challenge has no enrolling user.');
    }

    const { credentialId } = await this.completePasskeyRegistration({
      registrationState: { userId: ceremony.userId, challenge: ceremony.challenge },
      credential: input.credential,
      role: profile.role,
      email: profile.email,
      displayName: profile.displayName,
    });

    return { credentialId };
  }

  /**
   * Begin a login ceremony. Pass the user's email to scope the allow-list to
   * that user's credentials; omit it for a discoverable-credential login.
   */
  beginPasskeyLoginForUser(input: { email?: string } = {}): {
    loginId: string;
    publicKey: ReturnType<EnterpriseIdentityService['beginPasskeyAuthentication']>['publicKey'];
  } {
    const email = input.email?.trim().toLowerCase();
    const userId = email ? this.userIdForEmail(email) : undefined;

    const { publicKey } = this.beginPasskeyAuthentication(userId ? { userId } : {});
    const loginId = this.storePasskeyCeremony({
      kind: 'login',
      challenge: Buffer.from(publicKey.challenge).toString('base64url'),
      userId,
    });

    return { loginId, publicKey };
  }

  /**
   * Complete a login ceremony: verify the assertion against the stored
   * credential, enforce the advancing counter, and consume the challenge.
   */
  async completePasskeyLogin(input: {
    loginId: string;
    credential: {
      id: string;
      rawId: string;
      response: {
        authenticatorData: string;
        clientDataJSON: string;
        signature: string;
        userHandle?: string;
      };
    };
  }): Promise<{
    userId: string;
    credentialId: string;
    role: EnterpriseRole;
    email?: string;
    displayName: string;
  }> {
    const ceremony = this.consumePasskeyCeremony(input.loginId, 'login');
    const authState: { challenge: string; userId?: string } = { challenge: ceremony.challenge };
    if (ceremony.userId) authState.userId = ceremony.userId;

    const session = await this.completePasskeyAuthentication({
      authState,
      credential: input.credential,
    });

    const profile = this.passkeyProfiles.get(session.sub);
    const result = {
      userId: session.sub,
      credentialId: input.credential.id,
      role: profile?.role ?? session.role,
      displayName: profile?.displayName ?? session.displayName,
    };
    const email = profile?.email ?? session.email;
    return email ? { ...result, email } : result;
  }

  private storePasskeyCeremony(record: Omit<PendingPasskeyCeremony, 'expiresAt'>): string {
    const now = Date.now();
    for (const [id, pending] of this.passkeyCeremonies) {
      if (pending.expiresAt <= now) this.passkeyCeremonies.delete(id);
    }
    const ceremonyId = randomBytes(24).toString('base64url');
    this.passkeyCeremonies.set(ceremonyId, {
      ...record,
      expiresAt: now + PASSKEY_CHALLENGE_TTL_MS,
    });
    return ceremonyId;
  }

  /**
   * Single-use consumption: the id is dropped whatever happens next, so a
   * challenge can never be answered twice. Missing, mismatched-kind, reused and
   * expired ids all throw.
   */
  private consumePasskeyCeremony(
    ceremonyId: string,
    kind: PendingPasskeyCeremony['kind']
  ): PendingPasskeyCeremony {
    const pending = this.passkeyCeremonies.get(ceremonyId);
    if (pending) this.passkeyCeremonies.delete(ceremonyId);
    if (!pending || pending.kind !== kind) {
      throw new Error('Unknown or already used passkey challenge.');
    }
    if (pending.expiresAt <= Date.now()) {
      throw new Error('Passkey challenge has expired.');
    }
    return pending;
  }

  private userIdForEmail(email: string): string | undefined {
    for (const [userId, profile] of this.passkeyProfiles) {
      if (profile.email.toLowerCase() === email) return userId;
    }
    return undefined;
  }

  /**
   * Begin passkey authentication: returns PublicKeyCredentialRequestOptions
   * for navigator.credentials.get().
   */
  beginPasskeyAuthentication(input: {
    userId?: string;
  }): {
    publicKey: any;
    authState: { challenge: string; userId?: string };
  } {
    const challenge = randomBytes(32);
    const challengeB64 = Buffer.from(challenge).toString('base64url');

    let allowCredentials: Array<{ id: Uint8Array; type: string }> = [];
    let targetUserId: string | undefined;

    if (input.userId) {
      const creds = this.passkeys.userCredentials.get(input.userId) ?? [];
      allowCredentials = creds.map((c) => ({
        id: Buffer.from(c, 'base64url'),
        type: 'public-key',
      }));
      targetUserId = input.userId;
    } else {
      // User-less authentication: allow any registered credential
      for (const credId of this.passkeys.credentials.keys()) {
        allowCredentials.push({
          id: Buffer.from(credId, 'base64url'),
          type: 'public-key',
        });
      }
    }

    const publicKey: any = {
      challenge,
      allowCredentials,
      userVerification: 'required',
      timeout: 60000,
      rpId: this.relyingParty.rpId,
    };

    const authState = { challenge: challengeB64, userId: targetUserId };

    return { publicKey, authState };
  }

  /**
   * Complete passkey authentication: verify the assertion and issue a session.
   */
  async completePasskeyAuthentication(input: {
    authState: { challenge: string; userId?: string };
    credential: {
      id: string;
      rawId: string;
      response: {
        authenticatorData: string;
        clientDataJSON: string;
        signature: string;
        userHandle?: string;
      };
    };
  }): Promise<EnterpriseAuthSession> {
    const { authState, credential } = input;
    const rp = this.relyingParty;

    const stored = this.passkeys.credentials.get(credential.id);
    if (!stored) {
      throw new Error('Passkey credential not found.');
    }
    if (authState.userId && authState.userId !== stored.userId) {
      throw new Error('Passkey credential does not belong to the authenticating user.');
    }

    const verified = await verifyAssertion({
      response: {
        id: credential.id,
        rawId: credential.rawId,
        response: credential.response,
      },
      expectedChallenge: authState.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: {
        id: stored.id,
        publicKey: stored.publicKey,
        counter: stored.counter,
        transports: stored.transports,
      },
    });

    if (verified.userHandle !== undefined) {
      const handleUserId = Buffer.from(verified.userHandle, 'base64url').toString('utf8');
      if (handleUserId !== stored.userId) {
        throw new Error('Passkey assertion user handle does not match the credential owner.');
      }
    }

    stored.counter = verified.counter;
    stored.lastUsedAt = new Date().toISOString();

    const targetUserId = stored.userId;
    const existingSession = Array.from(this.enterpriseSessions.values()).find(
      (s) => s.sub === targetUserId && s.passkeyId === credential.id
    );

    if (existingSession && existingSession.expiresAt > Date.now()) {
      return existingSession;
    }

    const role = existingSession?.role ?? ('viewer' as EnterpriseRole);

    return this.issueEnterpriseSession({
      userId: targetUserId,
      email: existingSession?.email ?? undefined,
      displayName: existingSession?.displayName ?? 'Passkey User',
      role,
      method: 'webauthn_passkey',
      passkeyId: credential.id,
    });
  }

  // ------------------------------------------------------------------
  // OIDC SSO
  // ------------------------------------------------------------------

  /** Register an OIDC provider (Okta, Google Workspace, Azure AD). */
  registerOIDCProvider(config: OIDCProviderConfig): void {
    this.oidcProviders.set(config.issuer, config);
  }

  /** Get OIDC authorization URL to redirect the user to the IdP. */
  getOIDCAuthorizationUrl(input: {
    provider: string; // issuer URL
    redirectTo: string; // where to return after auth
  }): { authorizationUrl: string; state: string; nonce: string } {
    const provider = this.oidcProviders.get(input.provider);
    if (!provider) {
      throw new Error(`OIDC provider not configured: ${input.provider}`);
    }

    const state = randomBytes(16).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const codeVerifier = randomBytes(32).toString('base64url');

    const oidcState: OIDCAuthState = {
      nonce,
      codeVerifier,
      state,
      redirectTo: input.redirectTo,
      provider: input.provider,
      createdAt: Date.now(),
    };
    this.oidcStates.set(state, oidcState);

    // Clean up old states (>10 min)
    const cutoff = Date.now() - OIDC_STATE_TTL_MS;
    for (const [s, st] of this.oidcStates) {
      if (st.createdAt < cutoff) this.oidcStates.delete(s);
    }

    const params = new URLSearchParams({
      client_id: provider.clientId,
      redirect_uri: provider.redirectUri,
      scope: provider.scopes.join(' '),
      response_type: 'code',
      state,
      nonce,
      code_challenge: createHash('sha256')
        .update(codeVerifier)
        .digest('base64url'),
      code_challenge_method: 'S256',
    });

    return {
      authorizationUrl: `${provider.authorizationEndpoint}?${params.toString()}`,
      state,
      nonce,
    };
  }

  /**
   * Complete OIDC callback: exchange authorization code for tokens,
   * verify ID token, and issue an enterprise session.
   */
  async completeOIDCCallback(input: {
    state: string;
    code: string;
  }): Promise<EnterpriseAuthSession & { provisioned: boolean }> {
    // Single use: the state is dropped as soon as the callback presents it, so a
    // replayed state (or a failed attempt) can never start a second exchange.
    const oidcState = this.oidcStates.get(input.state);
    this.oidcStates.delete(input.state);
    if (!oidcState) {
      throw new Error('Invalid or expired OIDC state.');
    }
    if (Date.now() - oidcState.createdAt > OIDC_STATE_TTL_MS) {
      throw new Error('OIDC state has expired.');
    }

    const provider = this.oidcProviders.get(oidcState.provider);
    if (!provider) {
      throw new Error('OIDC provider not found.');
    }

    // Exchange code for tokens (production: use http client with client_secret)
    const tokenRes = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: provider.clientId,
        client_secret: provider.clientSecret,
        code: input.code,
        grant_type: 'authorization_code',
        redirect_uri: provider.redirectUri,
        code_verifier: oidcState.codeVerifier,
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!tokenRes.ok) {
      throw new Error('OIDC token exchange failed.');
    }

    const tokens = (await tokenRes.json()) as {
      id_token?: string;
      access_token?: string;
    };

    // Verify ID token signature (JWKS) & claims before trusting anything in it
    const idToken = tokens.id_token;
    if (!idToken) {
      throw new Error('No ID token returned from OIDC provider.');
    }

    const verifiedToken = await verifyIdToken({
      idToken,
      nonce: oidcState.nonce,
      config: {
        issuer: provider.issuer,
        audience: provider.clientId,
        jwksUri: provider.jwksUri,
      },
    });

    const email =
      verifiedToken.email ??
      (typeof verifiedToken.claims.preferred_username === 'string'
        ? verifiedToken.claims.preferred_username
        : '');
    const displayName = verifiedToken.name ?? email;
    const oidcSubject = verifiedToken.sub;

    // Map OIDC groups/roles to enterprise role (production: read from groups claim)
    const role = this.mapOIDCToRole(verifiedToken.claims);

    // Match a previously provisioned subject, or provision this one. The local
    // user id is derived from the (issuer, subject) pair only — never from the
    // email — so an IdP that reassigns addresses cannot move a user's identity.
    const identityKey = `${provider.issuer}|${oidcSubject}`;
    const existing = this.oidcUsers.get(identityKey);
    const localUser: OIDCUserRecord = existing ?? {
      userId: `oidc:${oidcSubject}`,
      email,
      displayName,
      role,
      provider: provider.issuer,
      subject: oidcSubject,
      createdAt: Date.now(),
    };
    if (existing) {
      // Profiles change at the IdP; the locally assigned role does not.
      if (email) existing.email = email;
      if (displayName) existing.displayName = displayName;
    } else {
      this.oidcUsers.set(identityKey, localUser);
    }

    const session = this.issueEnterpriseSession({
      userId: localUser.userId,
      email: localUser.email,
      displayName: localUser.displayName,
      role: localUser.role,
      method: 'oidc_sso',
      oidcProvider: provider.issuer,
      oidcSubject,
    });

    return { ...session, provisioned: !existing };
  }

  /** Map OIDC token claims to an enterprise role (production: read from groups claim). */
  private mapOIDCToRole(payload: any): EnterpriseRole {
    const groups = payload.groups ?? payload['groups'] ?? [];
    const roles = payload.roles ?? payload['roles'] ?? [];
    const allGroups = [...groups, ...roles].map((g: any) =>
      typeof g === 'string' ? g : g.name ?? g.group ?? ''
    );

    // Sponsoring Member if they have admin/owner groups
    if (allGroups.some((g) => /admin|owner|sponsor/i.test(g))) {
      return 'sponsoring_member';
    }
    // Treasury Approver if they have finance/approver groups
    if (allGroups.some((g) => /finance|treasury|approver/i.test(g))) {
      return 'treasury_approver';
    }
    // Fleet Operator if they have fleet/operator/robot groups
    if (allGroups.some((g) => /fleet|operator|robot/i.test(g))) {
      return 'fleet_operator';
    }
    // Default to Viewer
    return 'viewer';
  }

  /** Register a SAML provider (placeholder for enterprise SAML). */
  registerSAMLProvider(config: any): void {
    this.samlProviders.set(config.entityId, config);
  }

  // ------------------------------------------------------------------
  // Session issuance & management
  // ------------------------------------------------------------------

  private issueEnterpriseSession(input: {
    userId: string;
    email?: string;
    entityId?: string;
    displayName: string;
    role: EnterpriseRole;
    method: IdentityMethod;
    passkeyId?: string;
    oidcProvider?: string;
    oidcSubject?: string;
  }): EnterpriseAuthSession {
    const jti = randomBytes(16).toString('hex');
    const now = Date.now();
    const permissions = permissionsForRole(input.role);

    const session: EnterpriseAuthSession = {
      jti,
      sub: input.userId,
      email: input.email,
      entityId: input.entityId,
      displayName: input.displayName,
      role: input.role,
      method: input.method,
      walletAddress: undefined,
      passkeyId: input.passkeyId,
      oidcProvider: input.oidcProvider,
      oidcSubject: input.oidcSubject,
      issuedAt: now,
      expiresAt: now + SESSION_TTL_MS,
      permissions,
    };

    this.enterpriseSessions.set(jti, session);
    return session;
  }

  /** Get an enterprise session by JTI. */
  getEnterpriseSession(jti: string): EnterpriseAuthSession | null {
    const s = this.enterpriseSessions.get(jti);
    if (!s) return null;
    if (s.expiresAt < Date.now()) {
      this.enterpriseSessions.delete(jti);
      return null;
    }
    return s;
  }

  /** Revoke an enterprise session. */
  revokeEnterpriseSession(jti: string): boolean {
    return this.enterpriseSessions.delete(jti);
  }

  /** Upgrade an existing BankAuthSession to an enterprise session (e.g., after MFA/passkey). */
  upgradeBankSession(
    bankSession: AuthSession,
    input: {
      role: EnterpriseRole;
      method: IdentityMethod;
      passkeyId?: string;
      oidcProvider?: string;
      oidcSubject?: string;
    }
  ): EnterpriseAuthSession {
    return this.issueEnterpriseSession({
      userId: bankSession.sub,
      email: bankSession.email,
      entityId: bankSession.entityId,
      displayName: bankSession.displayName,
      role: input.role,
      method: input.method,
      passkeyId: input.passkeyId,
      oidcProvider: input.oidcProvider,
      oidcSubject: input.oidcSubject,
    });
  }

  /** List all OIDC providers configured. */
  listOIDCProviders(): string[] {
    return Array.from(this.oidcProviders.keys());
  }

  /** List all passkey credentials for a user. */
  listUserPasskeys(userId: string): StoredPasskeyCredential[] {
    const credIds = this.passkeys.userCredentials.get(userId) ?? [];
    return credIds
      .map((id) => this.passkeys.credentials.get(id))
      .filter((c): c is StoredPasskeyCredential => !!c);
  }

  /** Revoke a passkey credential. */
  revokePasskey(credentialId: string, userId: string): boolean {
    const cred = this.passkeys.credentials.get(credentialId);
    if (!cred || cred.userId !== userId) return false;
    this.passkeys.credentials.delete(credentialId);
    const userCreds = this.passkeys.userCredentials.get(userId) ?? [];
    const idx = userCreds.indexOf(credentialId);
    if (idx >= 0) userCreds.splice(idx, 1);
    this.passkeys.userCredentials.set(userId, userCreds);
    return true;
  }

  /** Get all active enterprise sessions (admin/audit). */
  getActiveSessions(): EnterpriseAuthSession[] {
    const now = Date.now();
    return Array.from(this.enterpriseSessions.values()).filter((s) => s.expiresAt > now);
  }
}
