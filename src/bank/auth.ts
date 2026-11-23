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
}
