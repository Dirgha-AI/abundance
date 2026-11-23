import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { verifyMessage, getAddress, isAddress } from 'viem';

export type AuthMethod = 'password' | 'siwe_wallet' | 'sandbox';
export type OperatorRole = 'sponsoring_admin' | 'wallet_operator' | 'sandbox_operator';

export interface AuthSession {
  jti: string;
  sub: string;
  displayName: string;
  email?: string;
  walletAddress?: `0x${string}`;
  role: OperatorRole;
  method: AuthMethod;
  issuedAt: number;
  expiresAt: number;
  /** Optional entity scope: when set, the session may only act on this entity. */
  entityId?: string;
}

interface StoredCredential {
  email: string;
  displayName: string;
  saltHex: string;
  hashHex: string;
  claimedAt: string;
}

interface WalletChallenge {
  address: `0x${string}`;
  nonce: string;
  message: string;
  expiresAt: number;
}

/** Refresh token record stored server-side */
interface RefreshTokenRecord {
  jti: string;
  userId: string;
  familyId: string;
  expiresAt: number;
  revoked: boolean;
}

/** Refresh token family for theft detection */
interface RefreshTokenFamily {
  familyId: string;
  revoked: boolean;
  createdAt: number;
}

/** JWT access token claims */
export type JWTPayload = {
  sub: string;
  email?: string;
  role: OperatorRole;
  method: AuthMethod;
  walletAddress?: `0x${string}`;
  jti: string;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
  type: 'access' | 'refresh';
  familyId?: string; // For refresh tokens: family grouping for theft detection
};

const SESSION_TTL_MS = 1000 * 60 * 60 * 8; // 8 hours
const NONCE_TTL_MS = 1000 * 60 * 5; // 5 minutes

export class BankAuthService {
  private readonly signingSecret: Buffer;
  private claimedAdmin: StoredCredential | null = null;
  private walletChallenges = new Map<string, WalletChallenge>();
  private revokedJtis = new Set<string>();

  constructor(secretOverride?: string) {
    const rawSecret = secretOverride || process.env.ABUNDANCE_SESSION_SECRET;
    this.signingSecret = rawSecret ? Buffer.from(rawSecret, 'utf8') : randomBytes(32);
  }

  private getEnvAdminPassword(): string {
    return (process.env.ABUNDANCE_ADMIN_PASSWORD || '').trim();
  }

  private getEnvAdminEmail(): string {
    return (process.env.ABUNDANCE_ADMIN_EMAIL || 'treasury@dirgha.ai').trim().toLowerCase();
  }

  getAuthStatus(): {
    requiresSetup: boolean;
    envConfigured: boolean;
    adminEmailHint: string | null;
  } {
    const envConfigured = this.getEnvAdminPassword().length > 0;
    if (envConfigured) {
      return {
        requiresSetup: false,
        envConfigured: true,
        adminEmailHint: this.getEnvAdminEmail(),
      };
    }
    if (this.claimedAdmin) {
      return {
        requiresSetup: false,
        envConfigured: false,
        adminEmailHint: this.claimedAdmin.email,
      };
    }
    return {
      requiresSetup: true,
      envConfigured: false,
      adminEmailHint: null,
    };
  }

  private hashPassword(password: string, saltHex: string): string {
    return scryptSync(password, saltHex, 64).toString('hex');
  }

  private constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }

  /** One-time first-run operator account setup when ABUNDANCE_ADMIN_PASSWORD is not configured in env */
  claimFirstRunAdmin(input: {
    email: string;
    password: string;
    displayName?: string;
  }): { token: string; session: AuthSession } {
    if (this.getEnvAdminPassword().length > 0 || this.claimedAdmin !== null) {
      throw new Error('Operator account is already configured. Please sign in.');
    }
    const email = input.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Enter a valid operator email address.');
    }
    if (!input.password || input.password.length < 8) {
      throw new Error('Password must be at least 8 characters.');
    }

    const saltHex = randomBytes(16).toString('hex');
    const hashHex = this.hashPassword(input.password, saltHex);
    const displayName = input.displayName?.trim() || 'Sponsoring Member';

    this.claimedAdmin = {
      email,
      displayName,
      saltHex,
      hashHex,
      claimedAt: new Date().toISOString(),
    };

    return this.issueToken({
      sub: `operator:${email}`,
      displayName,
      email,
      role: 'sponsoring_admin',
      method: 'password',
    });
  }

  /** Verify operator email & password against env override (priority) or claimed scrypt credential */
  loginWithPassword(input: {
    email: string;
    password: string;
    entityId?: string;
  }): { token: string; session: AuthSession } {
    const email = input.email.trim().toLowerCase();
    const password = input.password || '';

    const envPassword = this.getEnvAdminPassword();
    if (envPassword.length > 0) {
      const expectedEmail = this.getEnvAdminEmail();
      const emailMatches = this.constantTimeEquals(email, expectedEmail);
      const passMatches = this.constantTimeEquals(password, envPassword);
      if (!emailMatches || !passMatches) {
        throw new Error('Invalid operator email or password.');
      }
      return this.issueToken({
        sub: `operator:${expectedEmail}`,
        displayName: 'Sponsoring Member',
        email: expectedEmail,
        role: 'sponsoring_admin',
        method: 'password',
        entityId: input.entityId,
      });
    }

    if (!this.claimedAdmin) {
      throw new Error('No operator account configured yet. Complete first-run setup.');
    }

    const candidateHash = this.hashPassword(password, this.claimedAdmin.saltHex);
    const emailMatches = this.constantTimeEquals(email, this.claimedAdmin.email);
    const hashMatches = this.constantTimeEquals(candidateHash, this.claimedAdmin.hashHex);
    if (!emailMatches || !hashMatches) {
      throw new Error('Invalid operator email or password.');
    }

    return this.issueToken({
      sub: `operator:${this.claimedAdmin.email}`,
      displayName: this.claimedAdmin.displayName,
      email: this.claimedAdmin.email,
      role: 'sponsoring_admin',
      method: 'password',
      entityId: input.entityId,
    });
  }

  /** Step 1 of EIP-191 SIWE wallet login: issue a single-use expiring nonce challenge */
  createWalletChallenge(rawAddress: string): WalletChallenge {
    if (!rawAddress || !isAddress(rawAddress)) {
      throw new Error('Provide a valid EVM wallet address.');
    }
    const address = getAddress(rawAddress);
    const nonce = randomBytes(16).toString('hex');
    const issuedAt = new Date().toISOString();
    const expiresAt = Date.now() + NONCE_TTL_MS;
    const message = [
      'Abundance Bank — Zero-Human Treasury Sign-In',
      '',
      `Wallet: ${address}`,
      'Network: QDay Aevum (Chain ID 44005)',
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
      '',
      'Signing proves wallet ownership and authorizes treasury access without triggering an on-chain transaction.',
    ].join('\n');

    const challenge: WalletChallenge = { address, nonce, message, expiresAt };
    this.walletChallenges.set(address.toLowerCase(), challenge);
    return challenge;
  }

  /** Step 2 of EIP-191 SIWE wallet login: cryptographically verify signature and consume nonce */
  async verifyWalletLogin(input: {
    address: string;
    signature: `0x${string}`;
  }): Promise<{ token: string; session: AuthSession }> {
    if (!input.address || !isAddress(input.address)) {
      throw new Error('Invalid wallet address.');
    }
    const address = getAddress(input.address);
    const key = address.toLowerCase();
    const challenge = this.walletChallenges.get(key);
    if (!challenge || challenge.expiresAt < Date.now()) {
      this.walletChallenges.delete(key);
      throw new Error('Sign-in challenge expired. Request a new wallet signature.');
    }

    // Consume nonce immediately to prevent replay attacks
    this.walletChallenges.delete(key);

    const valid = await verifyMessage({
      address,
      message: challenge.message,
      signature: input.signature,
    });
    if (!valid) {
      throw new Error('Cryptographic wallet signature verification failed.');
    }

    return this.issueToken({
      sub: `wallet:${address}`,
      displayName: `${address.slice(0, 6)}…${address.slice(-4)}`,
      walletAddress: address,
      role: 'wallet_operator',
      method: 'siwe_wallet',
    });
  }

  /** Scoped sandbox evaluation login for immediate demo exploration */
  loginSandbox(): { token: string; session: AuthSession } {
    return this.issueToken({
      sub: 'sandbox:evaluator',
      displayName: 'Sandbox Evaluator',
      email: 'sandbox@abundance.bank',
      role: 'sandbox_operator',
      method: 'sandbox',
    });
  }

  private signPayload(encodedPayload: string): string {
    return createHmac('sha256', this.signingSecret)
      .update(encodedPayload)
      .digest('base64url');
  }

  private issueToken(
    claims: Omit<AuthSession, 'jti' | 'issuedAt' | 'expiresAt'>
  ): { token: string; session: AuthSession } {
    const now = Date.now();
    const session: AuthSession = {
      ...claims,
      jti: randomBytes(16).toString('hex'),
      issuedAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
    const sig = this.signPayload(encoded);
    return { token: `${encoded}.${sig}`, session };
  }

  verifyBearerToken(authHeader: string | undefined): AuthSession | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice('Bearer '.length).trim();
    const dotIndex = token.indexOf('.');
    if (dotIndex <= 0) return null;

    const encoded = token.slice(0, dotIndex);
    const providedSig = token.slice(dotIndex + 1);
    const expectedSig = this.signPayload(encoded);

    if (!this.constantTimeEquals(providedSig, expectedSig)) {
      return null;
    }

    try {
      const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as AuthSession;
      if (!decoded.jti || !decoded.expiresAt || decoded.expiresAt < Date.now()) {
        return null;
      }
      if (this.revokedJtis.has(decoded.jti)) {
        return null;
      }
      return decoded;
    } catch {
      return null;
    }
  }

  revokeToken(authHeader: string | undefined): boolean {
    const session = this.verifyBearerToken(authHeader);
    if (!session) return false;
    this.revokedJtis.add(session.jti);
    return true;
  }

  // ========================================================================
  // JWT with Refresh Token Rotation (Gap 2)
  // ========================================================================

  /** Short-lived access token TTL: 15 minutes */
  private readonly ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

  /** Long-lived refresh token TTL: 7 days */
  private readonly REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  private readonly JWT_ISSUER = 'abundance-bank';
  private readonly JWT_AUDIENCE = 'abundance-bank-api';

  /** JWT access token claims (defined at top level) */

  private refreshTokens = new Map<string, RefreshTokenRecord>();
  private refreshTokenFamilies = new Map<string, RefreshTokenFamily>();

  /** Base64URL encode without padding */
  private base64UrlEncode(data: string): string {
    return Buffer.from(data, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /** Base64URL decode */
  private base64UrlDecode(data: string): string {
    const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    return Buffer.from(padded, 'base64').toString('utf8');
  }

  /** Sign a JWT with HMAC-SHA256 */
  private signJWT(header: Record<string, unknown>, payload: Record<string, unknown>): string {
    const encodedHeader = this.base64UrlEncode(JSON.stringify(header));
    const encodedPayload = this.base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const sig = this.signPayload(signingInput);
    return `${signingInput}.${sig}`;
  }

  /** Verify and decode a JWT */
  private verifyJWT<T extends JWTPayload>(token: string): T | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, sig] = parts;
    const expectedSig = this.signPayload(`${encodedHeader}.${encodedPayload}`);

    if (!this.constantTimeEquals(sig, expectedSig)) return null;

    try {
      const payload = JSON.parse(this.base64UrlDecode(encodedPayload)) as T;
      if (!payload.jti || !payload.exp || payload.exp * 1000 < Date.now()) return null;
      if (payload.iss !== this.JWT_ISSUER || payload.aud !== this.JWT_AUDIENCE) return null;
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * Issue a short-lived JWT access token (15 min TTL).
   * Used for API authorization on every request.
   */
  issueJWTAccessToken(claims: {
    sub: string;
    email?: string;
    role: OperatorRole;
    method: AuthMethod;
    walletAddress?: `0x${string}`;
  }): { token: string; jti: string; expiresAt: number } {
    const jti = randomBytes(16).toString('hex');
    const now = Math.floor(Date.now() / 1000);
    const exp = now + Math.floor(this.ACCESS_TOKEN_TTL_MS / 1000);

    const payload: JWTPayload = {
      sub: claims.sub,
      email: claims.email,
      role: claims.role,
      method: claims.method,
      walletAddress: claims.walletAddress,
      jti,
      iat: now,
      exp,
      iss: this.JWT_ISSUER,
      aud: this.JWT_AUDIENCE,
      type: 'access',
    };

    const token = this.signJWT(
      { alg: 'HS256', typ: 'JWT' },
      payload
    );

    return { token, jti, expiresAt: exp * 1000 };
  }

  /**
   * Issue a long-lived JWT refresh token (7 days TTL) with family tracking.
   * Refresh tokens are used to obtain new access tokens without re-authenticating.
   */
  issueJWTRefreshToken(claims: {
    sub: string;
    email?: string;
    role: OperatorRole;
    method: AuthMethod;
    walletAddress?: `0x${string}`;
    familyId?: string;
  }): { token: string; refreshToken: string; jti: string; familyId: string; expiresAt: number } {
    const jti = randomBytes(16).toString('hex');
    const familyId = claims.familyId ?? randomBytes(16).toString('hex');
    const now = Math.floor(Date.now() / 1000);
    const exp = now + Math.floor(this.REFRESH_TOKEN_TTL_MS / 1000);

    const payload: JWTPayload = {
      sub: claims.sub,
      email: claims.email,
      role: claims.role,
      method: claims.method,
      walletAddress: claims.walletAddress,
      jti,
      iat: now,
      exp,
      iss: this.JWT_ISSUER,
      aud: this.JWT_AUDIENCE,
      type: 'refresh',
      familyId,
    };

    const token = this.signJWT(
      { alg: 'HS256', typ: 'JWT' },
      payload
    );

    // Store refresh token record server-side for revocation checks
    this.refreshTokens.set(jti, {
      jti,
      userId: claims.sub,
      familyId,
      expiresAt: exp * 1000,
      revoked: false,
    });

    // Track family for theft detection
    if (!this.refreshTokenFamilies.has(familyId)) {
      this.refreshTokenFamilies.set(familyId, {
        familyId,
        revoked: false,
        createdAt: now * 1000,
      });
    }

    return { token, refreshToken: token, jti, familyId, expiresAt: exp * 1000 };
  }

  /**
   * Verify a JWT access token. Returns the payload if valid.
   */
  verifyJWTAccessToken(token: string): JWTPayload | null {
    const payload = this.verifyJWT<JWTPayload>(token);
    if (!payload || payload.type !== 'access') return null;
    return payload;
  }

  /**
   * Verify a JWT refresh token. Returns the payload if valid and not revoked.
   */
  verifyJWTRefreshToken(token: string): JWTPayload | null {
    const payload = this.verifyJWT<JWTPayload>(token);
    if (!payload || payload.type !== 'refresh') return null;

    const record = this.refreshTokens.get(payload.jti);
    if (!record || record.revoked) return null;

    const family = this.refreshTokenFamilies.get(record.familyId);
    if (!family || family.revoked) return null;

    return payload;
  }

  /**
   * Refresh an access token using a valid refresh token.
   * Implements refresh token rotation: the old refresh token is revoked and
   * a new one is issued with the same familyId. If the same refresh token is
   * presented twice (token theft), the entire family is revoked.
   */
  refreshAccessToken(
    refreshToken: string
  ): {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
  } | null {
    // Decode the JWT to get the jti without checking revocation
    const payload = this.verifyJWT<JWTPayload>(refreshToken);
    if (!payload || payload.type !== 'refresh') return null;

    const record = this.refreshTokens.get(payload.jti);
    if (!record) return null;

    const family = this.refreshTokenFamilies.get(record.familyId);
    if (!family) return null;

    if (family.revoked) return null;

    // If token is already revoked, this is theft - revoke entire family
    if (record.revoked) {
      family.revoked = true;
      return null;
    }

    // Revoke the old refresh token (rotation)
    record.revoked = true;

    // Issue new access token
    const access = this.issueJWTAccessToken({
      sub: payload.sub,
      email: payload.email,
      role: payload.role,
      method: payload.method,
      walletAddress: payload.walletAddress,
    });

    // Issue new refresh token with same family
    const refresh = this.issueJWTRefreshToken({
      sub: payload.sub,
      email: payload.email,
      role: payload.role,
      method: payload.method,
      walletAddress: payload.walletAddress,
      familyId: record.familyId,
    });

    return {
      accessToken: access.token,
      refreshToken: refresh.token,
      expiresAt: access.expiresAt,
    };
  }

  /**
   * Revoke a refresh token and its entire family (theft detection).
   * If a refresh token is presented after revocation, all tokens in its
   * family are considered compromised.
   */
  revokeRefreshToken(token: string): boolean {
    const payload = this.verifyJWT<JWTPayload>(token);
    if (!payload || payload.type !== 'refresh') return false;

    const record = this.refreshTokens.get(payload.jti);
    if (!record) return false;

    // Mark the family as revoked (theft detection)
    const family = this.refreshTokenFamilies.get(record.familyId);
    if (family) {
      family.revoked = true;
    }

    // Revoke all tokens in the family
    for (const [jti, rec] of this.refreshTokens) {
      if (rec.familyId === record.familyId) {
        rec.revoked = true;
      }
    }

    record.revoked = true;
    return true;
  }

  /** Get all active refresh token families for audit. */
  getRefreshTokenFamilies(): RefreshTokenFamily[] {
    return Array.from(this.refreshTokenFamilies.values());
  }

  /** Clean up expired refresh tokens (call via cron worker). */
  expireExpiredRefreshTokens(): number {
    let count = 0;
    const now = Date.now();
    for (const [jti, record] of this.refreshTokens) {
      if (now > record.expiresAt) {
        this.refreshTokens.delete(jti);
        count += 1;
      }
    }
    return count;
  }
}
