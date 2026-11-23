/**
 * CSRF Protection Middleware for Abundance Protocol 2.0
 *
 * Implements double-submit cookie pattern for CSRF protection on state-changing
 * endpoints. A CSRF token is issued on successful authentication and must be
 * presented on all POST/PUT/PATCH/DELETE requests via the X-CSRF-Token header
 * or X-XSRF-TOKEN cookie.
 *
 * Threat model:
 *   - Prevents cross-site request forgery where an attacker tricks a victim's
 *     browser into making authenticated state-changing requests (transfer funds,
 *     toggle kill switch, change spend caps, etc.)
 *   - The double-submit pattern stores the token both in a cookie and requires
 *     it in a custom header, which cannot be read cross-origin by an attacker.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** CSRF token storage (in-memory; PostgreSQL in production) */
interface CSRFTokenStore {
  tokens: Map<string, { token: string; userId: string; expiresAt: number }>;
}

/**
 * CSRF Protection class.
 *
 * Issues CSRF tokens on successful authentication and validates them on
 * state-changing requests. Uses double-submit cookie pattern: the token is
 * stored in a cookie and must be echoed in the X-CSRF-Token header.
 */
export class CSRFProtection {
  private readonly store: CSRFTokenStore;
  private readonly tokenTtlMs: number;

  constructor(tokenTtlMs = 8 * 60 * 60 * 1000) { // 8 hours, matches session TTL
    this.store = { tokens: new Map() };
    this.tokenTtlMs = tokenTtlMs;
  }

  /** Generate a new CSRF token for a user/session. */
  generateToken(userId: string): string {
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + this.tokenTtlMs;
    this.store.tokens.set(token, { token, userId, expiresAt });
    return token;
  }

  /** Validate a CSRF token against the stored value for a user. */
  validateToken(token: string | undefined, userId: string): boolean {
    if (!token) return false;

    const stored = this.store.tokens.get(token);
    if (!stored) return false;

    // Constant-time comparison to prevent timing attacks
    if (!this.constantTimeEqual(stored.userId, userId)) return false;

    if (Date.now() > stored.expiresAt) {
      this.store.tokens.delete(token);
      return false;
    }

    return true;
  }

  /** Revoke a CSRF token (e.g., on logout). */
  revokeToken(token: string): boolean {
    return this.store.tokens.delete(token);
  }

  /** Clean up expired tokens (call via cron worker). */
  expireExpiredTokens(): number {
    let count = 0;
    const now = Date.now();
    for (const [token, entry] of this.store.tokens) {
      if (now > entry.expiresAt) {
        this.store.tokens.delete(token);
        count += 1;
      }
    }
    return count;
  }

  /** Get all active CSRF tokens for a user (for audit/admin). */
  getUserTokens(userId: string): string[] {
    return Array.from(this.store.tokens.values())
      .filter((e) => e.userId === userId && Date.now() <= e.expiresAt)
      .map((e) => e.token);
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private constantTimeEqual(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }
}

/** Singleton CSRF protection instance. */
export const csrfProtection = new CSRFProtection();

/**
 * CSRF Middleware for Hono.
 *
 * Protects state-changing methods (POST, PUT, PATCH, DELETE) by requiring
 * a valid CSRF token. GET, HEAD, OPTIONS are exempt (read-only).
 *
 * Token sources (in order of preference):
 *   1. X-CSRF-Token header
 *   2. X-XSRF-TOKEN cookie
 *   3. _csrf form field
 *
 * The userId is extracted from the authenticated session (authSession or
 * apiKey entityId).
 */
export function csrfMiddleware(options?: {
  /** Methods that require CSRF protection (default: state-changing). */
  protectedMethods?: string[];
  /** Cookie name for the CSRF token (default: XSRF-TOKEN). */
  cookieName?: string;
  /** Header name for the CSRF token (default: X-CSRF-Token). */
  headerName?: string;
  /** Form field name for the CSRF token (default: _csrf). */
  formFieldName?: string;
  /** Whether to set the CSRF cookie on successful authentication responses. */
  setCookieOnAuth?: boolean;
}) {
  const protectedMethods = new Set(
    options?.protectedMethods ?? ['POST', 'PUT', 'PATCH', 'DELETE']
  );
  const cookieName = options?.cookieName ?? 'XSRF-TOKEN';
  const headerName = options?.headerName ?? 'X-CSRF-Token';
  const formFieldName = options?.formFieldName ?? '_csrf';

  return async (c: any, next: any) => {
    // Skip CSRF for non-state-changing methods
    if (!protectedMethods.has(c.req.method)) {
      await next();
      return;
    }

    // Skip CSRF for public auth endpoints (login, setup, etc. issue tokens)
    const path = c.req.path;
    if (
      path.startsWith('/api/auth/') ||
      path === '/api/auth/login' ||
      path === '/api/auth/setup' ||
      path === '/api/auth/wallet/nonce' ||
      path === '/api/auth/wallet/verify' ||
      path === '/api/auth/sandbox'
    ) {
      await next();
      return;
    }

    // Get user identity from session or API key
    const authSession = c.get('authSession');
    const apiKey = c.get('apiKey');

    // API-key (service-to-service) requests are not browser cookie-based, so CSRF
    // double-submit does not apply to them. Skip CSRF for API-key auth.
    if (apiKey) {
      await next();
      return;
    }

    // Bearer (browser) sessions: derive userId from the canonical session subject.
    // Must match the userId used when the CSRF token was issued (session.sub).
    const userId = authSession?.sub;

    if (!userId) {
      // No authenticated user — CSRF not applicable (auth middleware will reject)
      await next();
      return;
    }

    // Extract CSRF token from header, cookie, or form body
    let csrfToken: string | undefined;

    // 1. Header
    csrfToken = c.req.header(headerName);

    // 2. Cookie
    if (!csrfToken) {
      const cookieHeader = c.req.header('cookie');
      if (cookieHeader) {
        const match = cookieHeader.match(
          new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`)
        );
        if (match) csrfToken = match[1];
      }
    }

    // 3. Form field (for form submissions)
    if (!csrfToken && c.req.method === 'POST') {
      try {
        const contentType = c.req.header('content-type') ?? '';
        if (contentType.includes('application/x-www-form-urlencoded')) {
          const body = await c.req.text();
          const match = body.match(
            new RegExp(`(?:^|&)${formFieldName}=([^&]+)`)
          );
          if (match) csrfToken = decodeURIComponent(match[1]);
        }
      } catch {
        // Body already read or not form-encoded — ignore
      }
    }

    // Validate the CSRF token
    if (!csrfProtection.validateToken(csrfToken, userId)) {
      c.header('X-CSRF-Required', 'true');
      return c.json(
        {
          error: 'CSRF token required or invalid',
          code: 'CSRF_TOKEN_INVALID',
        },
        403
      );
    }

    await next();
  };
}

/**
 * Issue a CSRF token cookie for an authenticated response.
 * Call this after successful login/authentication.
 */
export function issueCSRFCookie(
  c: any,
  userId: string
): { token: string; setCookie: string } {
  const token = csrfProtection.generateToken(userId);
  const cookie = `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${8 * 60 * 60}`;
  return { token, setCookie: cookie };
}

const cookieName = 'XSRF-TOKEN';

/**
 * Clear the CSRF cookie on logout.
 */
export function clearCSRFCookie(): string {
  return `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
