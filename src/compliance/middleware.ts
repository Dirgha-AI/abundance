/**
 * Compliance middleware for Hono — rate limiting, WAF protection,
 * and SOC 2 request logging.
 *
 * Usage:
 *   const app = new Hono();
 *   app.use('*', complianceMiddleware);
 *   app.use('/api/bank/*', rateLimitMiddleware);
 */

import { Hono } from 'hono';
import { ComplianceService } from '../compliance/service.js';
import type {
  ComplianceEventType,
  ComplianceOutcome,
  RateLimitConfig,
} from '../compliance/types.js';

/**
 * Create compliance middleware that logs all requests for SOC 2 Type II.
 */
export function complianceMiddleware(compliance: ComplianceService) {
  return async (c: any, next: any) => {
    const start = Date.now();
    const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
    const userAgent = c.req.header('user-agent') ?? 'unknown';
    const path = c.req.path;
    const method = c.req.method;

    try {
      await next();
    } finally {
      const duration = Date.now() - start;
      const status = c.res.status;

      // Determine outcome
      let outcome: ComplianceOutcome = 'allowed';
      if (status >= 400 && status < 500) outcome = 'blocked';
      if (status >= 500) outcome = 'flagged';

      // Determine event type based on path
      let eventType: ComplianceEventType = 'api_request';
      if (path.startsWith('/api/auth/')) eventType = 'auth_success';
      if (path.startsWith('/api/bank/')) eventType = 'treasury_write';
      if (path.startsWith('/api/x402/')) eventType = 'api_request';

      compliance.recordEvent({
        eventType,
        outcome,
        actorType: 'system',
        ipAddress: ip,
        userAgent,
        resource: path,
        action: method,
        detail: `${method} ${path} -> ${status} (${duration}ms)`,
        riskScore: status >= 500 ? 60 : status >= 400 ? 30 : 10,
        metadata: { statusCode: status, durationMs: duration },
      });
    }
  };
}

/**
 * Create rate limiting middleware for protected endpoints.
 * Applies per-identifier rate limits with configurable windows.
 */
export function rateLimitMiddleware(
  compliance: ComplianceService,
  options?: {
    identifierExtractor?: (c: any) => string;
    config?: RateLimitConfig;
    skipPaths?: string[];
  }
) {
  const extractId = options?.identifierExtractor ?? ((c: any) => {
    // Default: use API key from header, fallback to IP
    const apiKey = c.req.header('x-api-key');
    if (apiKey) return `api_key:${apiKey.slice(0, 8)}`;
    return `ip:${c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown'}`;
  });

  return async (c: any, next: any) => {
    const path = c.req.path;

    // Skip whitelisted paths
    if (options?.skipPaths?.some((p) => path.startsWith(p))) {
      await next();
      return;
    }

    const identifier = extractId(c);
    const result = await compliance.checkRateLimit({
      identifier,
      config: options?.config,
    });

    if (!result.allowed) {
      compliance.recordWAFBlock({
        identifier,
        reason: 'Rate limit exceeded',
        ipAddress: identifier.startsWith('ip:') ? identifier.slice(3) : undefined,
        riskScore: 60,
      });
      c.header('Retry-After', Math.ceil((result.retryAfterMs ?? 0) / 1000).toString());
      return c.json(
        {
          error: 'Rate limit exceeded',
          retryAfterMs: result.retryAfterMs,
          resetAt: result.resetAt,
        },
        429
      );
    }

    // Add rate limit headers
    c.header('X-RateLimit-Limit', String(options?.config?.maxRequests ?? 100));
    c.header('X-RateLimit-Remaining', String(result.remaining));
    c.header('X-RateLimit-Reset', String(Math.floor(result.resetAt / 1000)));

    await next();
  };
}

/**
 * Create WAF (Web Application Firewall) middleware that blocks suspicious
 * request patterns (SQL injection, path traversal, etc.).
 */
export function wafMiddleware(compliance: ComplianceService) {
  const suspiciousPatterns = [
    /(\bunion\b.*\bselect\b|\bselect\b.*\bfrom\b)/i, // SQL injection
    /(\.\.\/|\.\.\\|\.\.%2f|\.\.%5c)/i, // Path traversal
    /(<script|javascript:|onerror=|onload=)/i, // XSS
    /(\bexec\b|\bsp_\b|\bxp_\b)/i, // Stored procedure execution
  ];

  return async (c: any, next: any) => {
    const ip = c.req.header('x-forwarded-for') ?? c.req.header('x-real-ip') ?? 'unknown';
    const userAgent = c.req.header('user-agent') ?? 'unknown';
    const path = c.req.path;

    // Check path for suspicious patterns
    for (const pattern of suspiciousPatterns) {
      if (pattern.test(path)) {
        compliance.recordWAFBlock({
          identifier: `ip:${ip}`,
          reason: `Suspicious path pattern: ${path}`,
          ipAddress: ip,
          userAgent,
          riskScore: 85,
        });
        return c.json({ error: 'Request blocked by WAF' }, 403);
      }
    }

    // Check query string
    const query = c.req.url;
    for (const pattern of suspiciousPatterns) {
      if (pattern.test(query)) {
        compliance.recordWAFBlock({
          identifier: `ip:${ip}`,
          reason: `Suspicious query string: ${query.slice(0, 200)}`,
          ipAddress: ip,
          userAgent,
          riskScore: 80,
        });
        return c.json({ error: 'Request blocked by WAF' }, 403);
      }
    }

    // Check User-Agent for bot/scanner patterns
    const botPatterns = /(sqlmap|nikto|nmap|masscan|dirbuster|gobuster|burpsuite)/i;
    if (botPatterns.test(userAgent)) {
      compliance.recordWAFBlock({
        identifier: `ip:${ip}`,
        reason: `Scanner/ bot user agent: ${userAgent.slice(0, 100)}`,
        ipAddress: ip,
        userAgent,
        riskScore: 70,
      });
      return c.json({ error: 'Request blocked by WAF' }, 403);
    }

    await next();
  };
}
