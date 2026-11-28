import { createHmac, createHash, randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { verifyMessage, getAddress, isAddress } from 'viem';
import { AuthSessionStore } from '../db/session-store.js';
import { LoginLockoutStore } from '../db/login-lockout-store.js';
import { MFAStore } from '../db/mfa-store.js';
import { WalletChallengeStore } from '../db/wallet-challenge-store.js';

/**
 * Parse `AUTH_SIGNING_KEYS="kid1:secret1,kid2:secret2"`. The last key signs and
 * every key verifies, so a rotation appends the new key, redeploys, and drops
 * the old one once its tokens have expired. Without the variable the caller's
 * single secret becomes key "default". Error messages name the kid, never a key.
 */
function parseSigningKeys(
  raw: string | undefined,
  fallback: Buffer
): Array<{ kid: string; key: Buffer }> {
  if (!raw || raw.trim().length === 0) {
    return [{ kid: 'default', key: fallback }];
  }
  const keys = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const separator = entry.indexOf(':');
      const kid = separator > 0 ? entry.slice(0, separator).trim() : '';
      const secret = separator > 0 ? entry.slice(separator + 1).trim() : '';
      if (!kid || !secret) {
        throw new Error('AUTH_SIGNING_KEYS must be a comma-separated list of kid:secret pairs.');
      }
      return { kid, key: Buffer.from(secret, 'utf8') };
    });
  if (keys.length === 0) {
    throw new Error('AUTH_SIGNING_KEYS was set but contains no kid:secret pair.');
  }
  const kids = new Set(keys.map((entry) => entry.kid));
  if (kids.size !== keys.length) {
    throw new Error('AUTH_SIGNING_KEYS contains the same kid twice.');
  }
  return keys;
}

export type AuthMethod =
  | 'password'
  | 'siwe_wallet'
  | 'sandbox'
  | 'webauthn_passkey'
  | 'oidc_sso';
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

/** MFA enrollment record per user */
interface MFAEnrollment {
  userId: string;
  secret: string; // RFC 4648 base32-encoded TOTP secret
  enrolledAt: string;
  recoveryCodes: string[]; // 8 single-use recovery codes
  lastAcceptedTimeStep?: number;
}

interface PendingMFAChallenge {
  userId: string;
  entityId?: string;
  expiresAt: number;
  attempts: number;
}

/** Failed login attempt tracking per email */
interface FailedLoginAttempt {
  email: string;
  count: number;
  lockedUntil: number;
}

/** Active sessions per user for session fixation protection */
interface UserSessions {
  userId: string;
  jtis: Set<string>;
}

export class BankAuthService {
  private readonly signingSecret: Buffer;
  /**
   * A4.4 — every key that may verify, the last one signs. `AUTH_SIGNING_KEYS`
   * is `kid1:secret1,kid2:secret2`; without it the single session secret is key
   * "default", so an existing deployment keeps working unchanged.
   */
  private readonly signingKeys: Array<{ kid: string; key: Buffer }>;
  private claimedAdmin: StoredCredential | null = null;
  private readonly walletChallengeStore = new WalletChallengeStore();
  private readonly mfaStore = new MFAStore();
  private revokedJtis = new Set<string>();
  /** Durable sessions and revocations shared by every daemon on this database. */
  private readonly sessionStore = new AuthSessionStore();

  /** Load the shared revocation set. Call once at boot; without a database it is a no-op. */
  async initialize(): Promise<void> {
    await this.sessionStore.init();
  }

  /** Pull revocations other daemons committed; the mirror also refreshes on its own. */
  async refreshSessions(): Promise<void> {
    await this.sessionStore.refresh();
  }

  /**
   * Await the durable side of this daemon's session writes (issue and revoke).
   * A logout answers only once the revocation is in the database every other
   * daemon reads, so "signed out" survives a restart.
   */
  async flushSessions(): Promise<void> {
    await this.sessionStore.flush();
    await this.sessionStore.refresh();
  }

  /** Release the database pool and refresh timer (tests and graceful shutdown). */
  async close(): Promise<void> {
    await this.sessionStore.close();
  }

  // MFA enrollments: userId -> MFAEnrollment
  private mfaEnrollments = new Map<string, MFAEnrollment>();

  // Account lockout config
  private readonly MAX_FAILED_ATTEMPTS = 5;
  private readonly LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

  // Failed login attempts live in PostgreSQL (A4.2b), so a lockout holds on
  // every daemon and survives a restart; the store keeps a local map fallback.
  private readonly lockoutStore = new LoginLockoutStore({
    maxAttempts: this.MAX_FAILED_ATTEMPTS,
    lockoutMs: this.LOCKOUT_DURATION_MS,
  });

  // Active sessions per userId for session fixation protection
  private userSessions = new Map<string, UserSessions>();

  constructor(secretOverride?: string) {
    const rawSecret = secretOverride || process.env.ABUNDANCE_SESSION_SECRET;
    if (process.env.NODE_ENV === 'production' && (!rawSecret || Buffer.byteLength(rawSecret, 'utf8') < 32)) {
      throw new Error('ABUNDANCE_SESSION_SECRET must be configured with at least 32 bytes in production.');
    }
    this.signingSecret = rawSecret ? Buffer.from(rawSecret, 'utf8') : randomBytes(32);
    this.signingKeys = parseSigningKeys(process.env.AUTH_SIGNING_KEYS, this.signingSecret);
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

  /** Compare against every entry without stopping at the first match. */
  private constantTimeEqualsList(candidate: string, list: string[]): boolean {
    let matched = false;
    for (const value of list) {
      if (this.constantTimeEquals(candidate, value)) matched = true;
    }
    return matched;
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
    const email = String(input.email ?? '').trim().toLowerCase();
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

  // ========================================================================
  // MFA (TOTP) Enrollment & Verification
  // ========================================================================

  /**
   * Enroll MFA (TOTP) for a user. Returns the secret URI for QR code scanning
   * and recovery codes. Call this once per user during setup.
   */
  async beginMFAEnrollment(userId: string): Promise<{
    secret: string;
    otpAuthUrl: string;
    recoveryCodes: string[];
  }> {
    if (!userId.trim()) throw new Error('User ID is required for MFA enrollment.');
    const pending = await this.mfaStore.getPending(userId);
    if (await this.mfaStore.getEnrollment(userId) || pending) {
      throw new Error('MFA is already enrolled for this user.');
    }
    const secret = this.encodeBase32(randomBytes(20));
    const recoveryCodes = Array.from({ length: 8 }, () => randomBytes(16).toString('hex'));

    const enrollment: MFAEnrollment = {
      userId,
      secret,
      enrolledAt: new Date().toISOString(),
      recoveryCodes,
    };

    await this.mfaStore.putPending({
      enrollment,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    const label = encodeURIComponent(`AbundanceBank:${userId}`);
    const otpAuthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=AbundanceBank&algorithm=SHA1&digits=6&period=30`;

    return { secret, otpAuthUrl, recoveryCodes };
  }

  async confirmMFAEnrollment(userId: string, code: string): Promise<boolean> {
    const pending = await this.mfaStore.getPending(userId);
    if (!pending) return false;
    const enrollment = pending.enrollment;
    const normalizedCode = typeof code === 'string' ? code.replace(/\s/g, '') : '';
    if (!/^\d{6}$/.test(normalizedCode)) return false;
    const step = Math.floor(Date.now() / 30000);
    const matchedStep = [step, step - 1, step + 1].find((candidate) =>
      this.constantTimeEquals(normalizedCode, this.generateTOTP(enrollment.secret, candidate))
    );
    if (matchedStep === undefined) return false;
    await this.mfaStore.deletePending(userId);
    await this.mfaStore.putEnrollment({ ...enrollment, lastAcceptedTimeStep: matchedStep });
    return true;
  }

  /**
   * Verify a TOTP code or recovery code for MFA.
   * Returns true if valid, false otherwise.
   * Recovery codes are single-use and consumed on success.
   */
  async verifyMFA(userId: string, code: string): Promise<boolean> {
    const enrollment = await this.mfaStore.getEnrollment(userId);
    if (!enrollment || typeof code !== 'string') return false;

    // Normalize code: remove spaces
    const normalizedCode = code.replace(/\s/g, '');

    // Check recovery codes first (single-use). The store removes the code in the
    // same statement that matches it, so a second daemon cannot reuse it.
    if (this.constantTimeEqualsList(normalizedCode, enrollment.recoveryCodes)) {
      return this.mfaStore.consumeRecoveryCode(userId, normalizedCode);
    }

    // Check TOTP code (6-digit, 30-second windows)
    if (/^\d{6}$/.test(normalizedCode)) {
      const timeStep = Math.floor(Date.now() / 30000);
      // Check current and previous window (clock skew tolerance)
      for (const w of [timeStep, timeStep - 1, timeStep + 1]) {
        const expected = this.generateTOTP(enrollment.secret, w);
        if (w > (enrollment.lastAcceptedTimeStep ?? -1) && this.constantTimeEquals(normalizedCode, expected)) {
          // Only the daemon that advances the recorded step accepts the code.
          return this.mfaStore.recordAcceptedStep(userId, w);
        }
      }
    }

    return false;
  }

  /**
   * Check if MFA is enrolled for a user.
   */
  async isMFAEnrolled(userId: string): Promise<boolean> {
    return (await this.mfaStore.getEnrollment(userId)) !== null;
  }

  async verifyPasswordForMFAEnrollment(emailInput: string, password: string): Promise<boolean> {
    const email = emailInput.trim().toLowerCase();
    if ((await this.isAccountLocked(email)).locked) return false;
    const envPassword = this.getEnvAdminPassword();
    if (envPassword) {
      const valid = this.constantTimeEquals(email, this.getEnvAdminEmail()) && this.constantTimeEquals(password, envPassword);
      if (!valid) await this.recordFailedLogin(email);
      else await this.clearFailedLogins(email);
      return valid;
    }
    if (!this.claimedAdmin) return false;
    const valid = this.constantTimeEquals(email, this.claimedAdmin.email) &&
      this.constantTimeEquals(this.hashPassword(password || '', this.claimedAdmin.saltHex), this.claimedAdmin.hashHex);
    if (!valid) await this.recordFailedLogin(email);
    else await this.clearFailedLogins(email);
    return valid;
  }

  /**
   * Generate a TOTP code for a given secret and time window.
   * Simplified implementation using HMAC-SHA256.
   */
  private generateTOTP(secret: string, timeWindow: number): string {
    const key = this.decodeBase32(secret);
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(timeWindow));

    const hmac = createHmac('sha1', key).update(counter).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff);

    const code = (binary % 1000000).toString().padStart(6, '0');
    return code;
  }

  private encodeBase32(bytes: Buffer): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let value = 0;
    let output = '';
    for (const byte of bytes) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        output += alphabet[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
    return output;
  }

  private decodeBase32(secret: string): Buffer {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let value = 0;
    const output: number[] = [];
    for (const character of secret.toUpperCase().replace(/=+$/, '')) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) throw new Error('Invalid Base32 TOTP secret.');
      value = (value << 5) | digit;
      bits += 5;
      if (bits >= 8) {
        output.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return Buffer.from(output);
  }

  // ========================================================================
  // Account Lockout (Failed Login Tracking)
  // ========================================================================

  /**
   * Record a failed login attempt for an email. Returns whether the account is
   * now locked. The count is shared by every daemon on this database.
   */
  async recordFailedLogin(email: string): Promise<{ locked: boolean; remainingAttempts: number; lockedUntil?: number }> {
    return this.lockoutStore.recordFailure(email);
  }

  /** Check if an email is currently locked out. */
  async isAccountLocked(email: string): Promise<{ locked: boolean; lockedUntil?: number }> {
    return this.lockoutStore.status(email);
  }

  /** Clear failed login attempts on successful login. */
  async clearFailedLogins(email: string): Promise<void> {
    return this.lockoutStore.clear(email);
  }

  // ========================================================================
  // Session Fixation Protection
  // ========================================================================

  /**
   * Register a session for a user. Used to detect and prevent session fixation.
   * Call this after issuing a token.
   */
  registerSession(userId: string, jti: string): void {
    let userSession = this.userSessions.get(userId);
    if (!userSession) {
      userSession = { userId, jtis: new Set() };
      this.userSessions.set(userId, userSession);
    }
    userSession.jtis.add(jti);
  }

  /**
   * Invalidate all prior sessions for a user (session fixation protection).
   * Call this on login so previous sessions cannot be used after authentication.
   */
  invalidatePriorSessions(userId: string): number {
    const userSession = this.userSessions.get(userId);
    if (!userSession) return 0;
    const count = userSession.jtis.size;
    const now = Date.now();
    userSession.jtis.forEach((jti) => {
      this.revokedJtis.add(jti);
      this.sessionStore.revoke(jti, now + SESSION_TTL_MS);
    });
    userSession.jtis.clear();
    return count;
  }

  /** Check if a session JTI is still valid (not revoked by fixation protection). */
  isSessionValid(jti: string): boolean {
    return !this.revokedJtis.has(jti) && !this.sessionStore.isRevoked(jti);
  }
  async loginWithPassword(input: {
    email: string;
    password: string;
    entityId?: string;
  }): Promise<{
    token: string;
    session: AuthSession;
    mfaRequired?: boolean;
    mfaChallengeId?: string;
  }> {
    const email = input.email.trim().toLowerCase();
    const password = typeof input.password === 'string' ? input.password : '';

    // Check account lockout before validating credentials
    const lockout = await this.isAccountLocked(email);
    if (lockout.locked) {
      throw new Error(
        `Account is locked due to multiple failed login attempts. Try again at ${new Date(lockout.lockedUntil!).toISOString()}.`
      );
    }

    const envPassword = this.getEnvAdminPassword();
    if (envPassword.length > 0) {
      const expectedEmail = this.getEnvAdminEmail();
      const emailMatches = this.constantTimeEquals(email, expectedEmail);
      const passMatches = this.constantTimeEquals(password, envPassword);
      if (!emailMatches || !passMatches) {
        const result = await this.recordFailedLogin(email);
        throw new Error(
          result.locked
            ? 'Invalid operator email or password. Account locked.'
            : 'Invalid operator email or password.'
        );
      }
      await this.clearFailedLogins(email);

      const userId = `operator:${expectedEmail}`;
      // Check MFA enrollment
      if (await this.isMFAEnrolled(userId)) {
        return {
          token: '',
          session: {
            jti: '',
            sub: userId,
            displayName: 'Sponsoring Member',
            email: expectedEmail,
            role: 'sponsoring_admin',
            method: 'password',
            issuedAt: 0,
            expiresAt: 0,
            entityId: input.entityId,
          },
          mfaRequired: true,
          mfaChallengeId: await this.createPendingMFAChallenge(userId, input.entityId),
        };
      }

      // Invalidate existing sessions only after all required factors are complete.
      this.invalidatePriorSessions(userId);
      const result = this.issueToken({
        sub: userId,
        displayName: 'Sponsoring Member',
        email: expectedEmail,
        role: 'sponsoring_admin',
        method: 'password',
        entityId: input.entityId,
      });
      this.registerSession(userId, result.session.jti);
      return result;
    }

    if (!this.claimedAdmin) {
      throw new Error('No operator account configured yet. Complete first-run setup.');
    }

    const candidateHash = this.hashPassword(password, this.claimedAdmin.saltHex);
    const emailMatches = this.constantTimeEquals(email, this.claimedAdmin.email);
    const hashMatches = this.constantTimeEquals(candidateHash, this.claimedAdmin.hashHex);
    if (!emailMatches || !hashMatches) {
      const result = await this.recordFailedLogin(email);
      throw new Error(
        result.locked
          ? 'Invalid operator email or password. Account locked.'
          : 'Invalid operator email or password.'
      );
    }
    await this.clearFailedLogins(email);

    const userId = `operator:${this.claimedAdmin.email}`;
    // Check MFA enrollment
    if (await this.isMFAEnrolled(userId)) {
      return {
        token: '',
        session: {
          jti: '',
          sub: userId,
          displayName: this.claimedAdmin.displayName,
          email: this.claimedAdmin.email,
          role: 'sponsoring_admin',
          method: 'password',
          issuedAt: 0,
          expiresAt: 0,
          entityId: input.entityId,
        },
        mfaRequired: true,
        mfaChallengeId: await this.createPendingMFAChallenge(userId, input.entityId),
      };
    }

    // Invalidate existing sessions only after all required factors are complete.
    this.invalidatePriorSessions(userId);
    const result = this.issueToken({
      sub: userId,
      displayName: this.claimedAdmin.displayName,
      email: this.claimedAdmin.email,
      role: 'sponsoring_admin',
      method: 'password',
      entityId: input.entityId,
    });
    this.registerSession(userId, result.session.jti);
    return result;
  }

  private async createPendingMFAChallenge(userId: string, entityId?: string): Promise<string> {
    const id = randomBytes(24).toString('base64url');
    await this.mfaStore.createChallenge({
      id,
      userId,
      entityId,
      expiresAt: Date.now() + 5 * 60 * 1000,
      attempts: 0,
    });
    return id;
  }

  /** Complete a one-time MFA challenge created by a successful password login. */
  async completeMFALogin(input: {
    challengeId: string;
    mfaCode: string;
  }): Promise<{ token: string; session: AuthSession }> {
    const pending = await this.mfaStore.getChallenge(input.challengeId);
    if (!pending) {
      throw new Error('MFA login challenge is invalid or expired.');
    }
    const enrollment = await this.mfaStore.getEnrollment(pending.userId);
    if (!enrollment) {
      await this.mfaStore.deleteChallenge(input.challengeId);
      throw new Error('MFA not enrolled for this user.');
    }

    if (!(await this.verifyMFA(pending.userId, input.mfaCode))) {
      const attempts = await this.mfaStore.recordFailedAttempt(input.challengeId);
      if (attempts >= 5) await this.mfaStore.deleteChallenge(input.challengeId);
      throw new Error('Invalid MFA code.');
    }
    await this.mfaStore.deleteChallenge(input.challengeId);

    // Determine user info from enrollment
    const isEnvAdmin = this.getEnvAdminPassword().length > 0;
    const email = isEnvAdmin ? this.getEnvAdminEmail() : this.claimedAdmin?.email;
    const displayName = isEnvAdmin ? 'Sponsoring Member' : this.claimedAdmin?.displayName;

    if (!email) {
      throw new Error('No operator account configured.');
    }

    const result = this.issueToken({
      sub: pending.userId,
      displayName: displayName ?? 'Sponsoring Member',
      email: email!,
      role: 'sponsoring_admin',
      method: 'password',
      entityId: pending.entityId,
    });
    this.invalidatePriorSessions(pending.userId);
    this.registerSession(pending.userId, result.session.jti);
    return result;
  }

  /** Step 1 of EIP-191 SIWE wallet login: issue a single-use expiring nonce challenge */
  async createWalletChallenge(rawAddress: string): Promise<WalletChallenge> {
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
    await this.walletChallengeStore.issue(challenge);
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
    // Take the nonce in the same statement that reads it: it can be redeemed
    // exactly once, even when two daemons race the same signature.
    const challenge = await this.walletChallengeStore.take(address);
    if (!challenge) {
      throw new Error('Sign-in challenge expired. Request a new wallet signature.');
    }

    // A malformed signature must read as a failed signature, not as the
    // library's own message ("Invalid yParityOrV value"), which would leak
    // internals to the caller.
    let valid = false;
    try {
      valid = await verifyMessage({
        address,
        message: challenge.message,
        signature: input.signature,
      });
    } catch {
      valid = false;
    }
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
    this.sessionStore.recordSession({
      userId: session.sub,
      jti: session.jti,
      issuedAt: session.issuedAt,
      expiresAt: session.expiresAt,
    });
    return { token: `${encoded}.${sig}`, session };
  }

  /**
   * Issue the same session token as password login for a subject whose identity
   * was already verified by another authenticator (WebAuthn assertion, verified
   * OIDC ID token). The caller owns verification — this method only signs.
   */
  issueVerifiedSession(
    claims: Omit<AuthSession, 'jti' | 'issuedAt' | 'expiresAt'>
  ): { token: string; session: AuthSession } {
    if (!claims.sub) {
      throw new Error('Verified session requires a subject.');
    }
    if (!['sponsoring_admin', 'wallet_operator', 'sandbox_operator'].includes(claims.role)) {
      throw new Error('Invalid authentication role.');
    }
    return this.issueToken(claims);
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
      if (!decoded.jti || !decoded.sub || !decoded.role || !decoded.method ||
          !Number.isFinite(decoded.expiresAt) || decoded.expiresAt <= Date.now()) {
        return null;
      }
      if (this.revokedJtis.has(decoded.jti) || this.sessionStore.isRevoked(decoded.jti)) {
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
    this.sessionStore.revoke(session.jti, session.expiresAt);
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

  /** Sign a JWT with HMAC-SHA256 under the current key, naming it in `kid`. */
  private signJWT(header: Record<string, unknown>, payload: Record<string, unknown>): string {
    const current = this.signingKeys[this.signingKeys.length - 1];
    const encodedHeader = this.base64UrlEncode(JSON.stringify({ ...header, kid: current.kid }));
    const encodedPayload = this.base64UrlEncode(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const sig = createHmac('sha256', current.key).update(signingInput).digest('base64url');
    return `${signingInput}.${sig}`;
  }

  /** Verify and decode a JWT. Unknown `kid`, a bad `alg` or a bad signature is refused. */
  private verifyJWT<T extends JWTPayload>(token: string): T | null {
    if (typeof token !== 'string' || token.length > 16_384) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, sig] = parts;

    let header: Record<string, unknown>;
    try {
      header = JSON.parse(this.base64UrlDecode(encodedHeader)) as Record<string, unknown>;
    } catch {
      return null;
    }
    // Only HS256. In particular `alg: "none"` and any asymmetric algorithm are refused.
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;

    const kid = typeof header.kid === 'string' ? header.kid : 'default';
    const signingKey = this.signingKeys.find((candidate) => candidate.kid === kid);
    if (!signingKey) return null;

    const expectedSig = createHmac('sha256', signingKey.key)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest('base64url');
    if (!this.constantTimeEquals(sig, expectedSig)) return null;

    try {
      const payload = JSON.parse(this.base64UrlDecode(encodedPayload)) as T;
      if (!payload.jti || !payload.sub || !payload.role || !payload.method ||
          !Number.isFinite(payload.iat) || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now()) return null;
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
    this.assertValidRoleAndMethod(claims.role, claims.method);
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
    this.assertValidRoleAndMethod(claims.role, claims.method);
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

  private assertValidRoleAndMethod(role: OperatorRole, method: AuthMethod): void {
    if (!['sponsoring_admin', 'wallet_operator', 'sandbox_operator'].includes(role)) {
      throw new Error('Invalid authentication role.');
    }
    if (!['password', 'siwe_wallet', 'sandbox', 'webauthn_passkey', 'oidc_sso'].includes(method)) {
      throw new Error('Invalid authentication method.');
    }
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
