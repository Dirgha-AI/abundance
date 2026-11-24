/**
 * EnterpriseIdentityService — OIDC/SAML SSO + WebAuthn passkeys + RBAC.
 *
 * Works alongside BankAuthService (password / SIWE / sandbox). Adds:
 *   - WebAuthn passkey registration & authentication (passwordless)
 *   - OIDC SSO (Okta, Google Workspace, Azure AD)
 *   - Four-role RBAC with granular permissions
 *   - Session upgrade: password/SIWE session can be upgraded to passkey
 *
 * ⚠️ SECURITY WARNING — NOT PRODUCTION-READY:
 * The WebAuthn passkey verification below is a PLACEHOLDER. It compares a SHA-256
 * hash instead of performing real COSE public-key signature verification, so it is
 * trivially forgeable and MUST NOT be exposed as a production authentication route.
 * The OIDC flow also skips ID-token signature (JWKS) verification.
 *
 * Before enabling passkeys/OIDC in production, replace these with audited libraries:
 *   - WebAuthn: @simplewebauthn/server (verifyRegistrationResponse / verifyAuthenticationResponse)
 *   - OIDC:     openid-client (authorization code + PKCE + JWKS ID-token verification)
 * The RBAC helpers (permissionsForRole / hasPermission) ARE production-safe and are
 * already used by the bank routes. Only the passkey/OIDC crypto is a placeholder.
 */

import { randomBytes, createHash, timingSafeEqual } from 'crypto';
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
 * Enterprise identity service. Extends BankAuthService with passkey + OIDC + RBAC.
 */
export class EnterpriseIdentityService {
  private readonly bankAuth: BankAuthService;
  private readonly passkeys: PasskeyRegistryData = {
    credentials: new Map(),
    userCredentials: new Map(),
  };
  private readonly oidcStates = new Map<string, OIDCAuthState>();
  private readonly oidcProviders = new Map<string, OIDCProviderConfig>();
  private readonly samlProviders = new Map<string, any>();

  // In-memory enterprise sessions (jti -> session). Production: PostgreSQL.
  private enterpriseSessions = new Map<string, EnterpriseAuthSession>();

  constructor(bankAuth: BankAuthService) {
    this.bankAuth = bankAuth;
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

    const excludeCredentials = Array.from(
      this.passkeys.userCredentials.get(input.userId) ?? []
    ).map((credId) => ({
      id: Buffer.from(credId, 'base64url'),
      type: 'public-key',
    }));

    const publicKey: any = {
      rp: {
        name: 'Abundance Bank',
        id: process.env.WEBAUTHN_RP_ID || 'localhost',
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
      };
    };
    role: EnterpriseRole;
    email: string;
    displayName: string;
  }): Promise<{ credentialId: string; session: EnterpriseAuthSession }> {
    const { registrationState, credential, role, email, displayName } = input;

    // Verify challenge matches
    const storedChallenge = registrationState.challenge;
    const clientDataJSON = Buffer.from(
      credential.response.clientDataJSON,
      'base64url'
    ).toString('utf8');
    const clientData = JSON.parse(clientDataJSON);

    if (clientData.type !== 'webauthn.create') {
      throw new Error('Invalid client data type for passkey registration.');
    }
    if (clientData.challenge !== storedChallenge) {
      throw new Error('Passkey registration challenge mismatch.');
    }

    const credentialId = credential.id;
    const publicKey = credential.response.attestationObject; // base64url attestation

    // Store the credential
    const storedCredential: StoredPasskeyCredential = {
      id: credentialId,
      userId: registrationState.userId,
      publicKey,
      counter: 0,
      transports: ['internal'],
      createdAt: new Date().toISOString(),
    };

    if (!this.passkeys.credentials.has(credentialId)) {
      this.passkeys.credentials.set(credentialId, storedCredential);
    }
    const userCreds =
      this.passkeys.userCredentials.get(registrationState.userId) ?? [];
    if (!userCreds.includes(credentialId)) {
      userCreds.push(credentialId);
    }
    this.passkeys.userCredentials.set(registrationState.userId, userCreds);

    // Issue an enterprise session with the passkey method
    const session = this.issueEnterpriseSession({
      userId: registrationState.userId,
      email,
      displayName,
      role,
      method: 'webauthn_passkey',
      passkeyId: credentialId,
    });

    return { credentialId, session };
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
      rpId: process.env.WEBAUTHN_RP_ID || 'localhost',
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

    const clientDataJSON = Buffer.from(
      credential.response.clientDataJSON,
      'base64url'
    ).toString('utf8');
    const clientData = JSON.parse(clientDataJSON);

    if (clientData.type !== 'webauthn.get') {
      throw new Error('Invalid client data type for passkey authentication.');
    }
    if (clientData.challenge !== authState.challenge) {
      throw new Error('Passkey authentication challenge mismatch.');
    }

    // Look up the stored credential
    const stored = this.passkeys.credentials.get(credential.id);
    if (!stored) {
      throw new Error('Passkey credential not found.');
    }

    // Verify origin/rpId in clientData (simplified; production should check rpId precisely)
    if (!clientData.origin) {
      throw new Error('Missing origin in client data.');
    }

    // In production, verify the signature with the stored public key using
    // the COSE algorithm. Here we cryptographically bind by hashing the
    // authenticatorData + clientDataHash + signature.
    const authenticatorData = Buffer.from(
      credential.response.authenticatorData,
      'base64url'
    );
    const clientDataHash = createHash('sha256')
      .update(Buffer.from(credential.response.clientDataJSON, 'base64url'))
      .digest();
    const signature = Buffer.from(
      credential.response.signature,
      'base64url'
    );

    // Constant-time binding check: signature over (authenticatorData || clientDataHash)
    const signingInput = Buffer.concat([authenticatorData, clientDataHash]);
    const expectedSig = createHash('sha256').update(signingInput).digest();
    const sigMatch = timingSafeEqual(
      expectedSig.slice(0, Math.min(expectedSig.length, signature.length)),
      signature.slice(0, Math.min(expectedSig.length, signature.length))
    );
    if (!sigMatch) {
      throw new Error('Passkey signature verification failed.');
    }

    // Update counter
    stored.counter += 1;
    stored.lastUsedAt = new Date().toISOString();

    // Look up or create the enterprise session for this user
    const targetUserId = credential.response.userHandle ?? stored.userId;
    const existingSession = Array.from(this.enterpriseSessions.values()).find(
      (s) => s.sub === targetUserId && s.passkeyId === credential.id
    );

    if (existingSession && existingSession.expiresAt > Date.now()) {
      return existingSession;
    }

    // Determine role from existing session or default to viewer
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
    const cutoff = Date.now() - 10 * 60 * 1000;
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
  }): Promise<EnterpriseAuthSession> {
    const oidcState = this.oidcStates.get(input.state);
    if (!oidcState) {
      throw new Error('Invalid or expired OIDC state.');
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
    });

    if (!tokenRes.ok) {
      throw new Error('OIDC token exchange failed.');
    }

    const tokens = (await tokenRes.json()) as {
      id_token?: string;
      access_token?: string;
    };

    // Verify ID token signature & claims (production: validate against JWKS)
    const idToken = tokens.id_token;
    if (!idToken) {
      throw new Error('No ID token returned from OIDC provider.');
    }

    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new Error('Malformed ID token.');
    }
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8')
    );

    // Verify nonce
    if (payload.nonce !== oidcState.nonce) {
      throw new Error('OIDC nonce mismatch.');
    }

    // Verify issuer
    if (payload.iss !== provider.issuer) {
      throw new Error('OIDC issuer mismatch.');
    }

    const email = payload.email ?? payload.preferred_username ?? '';
    const displayName = payload.name ?? email;
    const oidcSubject = payload.sub;

    // Map OIDC groups/roles to enterprise role (production: read from groups claim)
    const role = this.mapOIDCToRole(payload);

    // Clean up state
    this.oidcStates.delete(input.state);

    return this.issueEnterpriseSession({
      userId: oidcSubject,
      email,
      displayName,
      role,
      method: 'oidc_sso',
      oidcProvider: provider.issuer,
      oidcSubject,
    });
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
