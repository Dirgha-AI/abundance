/**
 * CORS Security Configuration for Abundance Protocol 2.0
 *
 * Implements strict Cross-Origin Resource Sharing policy. Only explicitly
 * allowed origins can make credentialed requests. No wildcard origins.
 *
 * Threat model:
 *   - Prevents unauthorized cross-origin access to the Abundance Bank API
 *   - Blocks credentialed requests from untrusted origins
 *   - Prevents origin reflection attacks (echoing arbitrary Origin headers)
 */

import { createHash, timingSafeEqual } from 'crypto';

/** CORS configuration */
export interface CORSConfig {
  /** Explicitly allowed origins (no wildcards). */
  allowedOrigins: string[];
  /** Allowed methods. */
  allowedMethods: string[];
  /** Allowed headers. */
  allowedHeaders: string[];
  /** Exposed headers. */
  exposedHeaders: string[];
  /** Whether credentials are allowed. */
  allowCredentials: boolean;
  /** Max age for preflight cache (seconds). */
  maxAge: number;
  /** Whether to log blocked origins (for security monitoring). */
  logBlockedOrigins: boolean;
}

/** Default CORS configuration — restrictive by default. */
export const DEFAULT_CORS_CONFIG: CORSConfig = {
  allowedOrigins: [
    'https://abundance.bank',
    'https://www.abundance.bank',
    'https://app.abundance.bank',
    'https://localhost:5173', // local development only — remove in production
  ],
  allowedMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Authorization',
    'Content-Type',
    'X-CSRF-Token',
    'X-XSRF-TOKEN',
    'X-API-Key',
    'X-Play-Integrity',
    'X-Payment',
    'X-Payment-Protocol',
    'PAYMENT-SIGNATURE',
    'X-AP2-Mandate',
    'Accept',
    'Origin',
    'Referer',
    'User-Agent',
  ],
  exposedHeaders: [
    'X-CSRF-Required',
    'Retry-After',
    'X-RateLimit-Limit',
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
    'X-Payment-Required',
    'X-Payment-Protocol',
    'X-Payment-Receipt',
    'PAYMENT-REQUIRED',
    'PAYMENT-RESPONSE',
    'PAYMENT-SIGNATURE',
    'EXTENSION-RESPONSES',
    'WWW-Authenticate',
    'Payment-Receipt',
  ],
  allowCredentials: true,
  maxAge: 86400, // 24 hours
  logBlockedOrigins: true,
};

/**
 * CORS Security class. Validates origins against an allowlist.
 * Never reflects the Origin header back — only allows known origins.
 */
export class CORSSecurity {
  private readonly config: CORSConfig;
  private readonly allowedOriginsSet: Set<string>;

  constructor(config: CORSConfig) {
    this.config = config;
    this.allowedOriginsSet = new Set(config.allowedOrigins);
  }

  /** Check if an origin is allowed. */
  isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return false;
    return this.allowedOriginsSet.has(origin);
  }

  /** Get the appropriate Access-Control-Allow-Origin header value. */
  getAllowOriginHeader(origin: string | undefined): string | null {
    if (!origin) return null;
    if (this.isOriginAllowed(origin)) return origin;
    return null; // Do NOT echo arbitrary origins
  }

  /** Log a blocked origin for security monitoring. */
  logBlockedOrigin(origin: string | undefined, ip?: string): void {
    if (!this.config.logBlockedOrigins) return;
    console.warn(
      JSON.stringify({
        event: 'cors_blocked_origin',
        origin,
        ip,
        timestamp: new Date().toISOString(),
      })
    );
  }
}

/** Singleton CORS security instance. */
export const corsSecurity = new CORSSecurity(DEFAULT_CORS_CONFIG);

/**
 * CORS Middleware for Hono.
 *
 * Implements strict origin allowlisting. Preflight (OPTIONS) requests are
 * answered directly with appropriate CORS headers. Actual requests have
 * Access-Control-Allow-Origin set only for allowed origins.
 *
 * Does NOT use echo-reflection (which would allow any origin).
 * Does NOT use wildcard (*) with credentials (which is insecure).
 */
export function corsMiddleware(options?: {
  config?: CORSConfig;
  /** Paths exempt from CORS (e.g., public health checks). */
  exemptPaths?: string[];
}) {
  const cors = options?.config ?? DEFAULT_CORS_CONFIG;
  const security = new CORSSecurity(cors);
  const exemptPaths = options?.exemptPaths ?? ['/health', '/status', '/'];

  return async (c: any, next: any) => {
    const path = c.req.path;
    const origin = c.req.header('origin');
    const method = c.req.method;

    // Exempt public paths from CORS checks
    if (exemptPaths.some((p) => path === p || path.startsWith(p))) {
      await next();
      return;
    }

    // CORS is a browser response policy, not an API authentication mechanism.
    // Allow origin-less requests (e.g. CLI and server-to-server clients) without
    // emitting any Access-Control-Allow-* headers.
    if (!origin) {
      await next();
      return;
    }

    // Handle preflight requests
    if (method === 'OPTIONS') {
      const allowOrigin = security.getAllowOriginHeader(origin);
      if (!allowOrigin) {
        security.logBlockedOrigin(origin, c.req.header('x-forwarded-for'));
        return c.json({ error: 'CORS origin not allowed' }, 403);
      }

      c.header('Access-Control-Allow-Origin', allowOrigin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', cors.allowedMethods.join(', '));
      c.header(
        'Access-Control-Allow-Headers',
        cors.allowedHeaders.join(', ')
      );
      c.header('Access-Control-Allow-Credentials', String(cors.allowCredentials));
      c.header('Access-Control-Max-Age', String(cors.maxAge));
      return c.body(null, 204);
    }

    // For actual requests, set CORS headers if origin is allowed
    const allowOrigin = security.getAllowOriginHeader(origin);
    if (!allowOrigin) {
      security.logBlockedOrigin(origin, c.req.header('x-forwarded-for'));
      return c.json({ error: 'CORS origin not allowed' }, 403);
    }

    c.header('Access-Control-Allow-Origin', allowOrigin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Credentials', String(cors.allowCredentials));
    c.header(
      'Access-Control-Expose-Headers',
      cors.exposedHeaders.join(', ')
    );

    await next();
  };
}
