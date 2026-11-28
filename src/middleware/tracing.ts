/**
 * middleware/tracing.ts — one OpenTelemetry span per HTTP request.
 *
 * The span carries the method, the matched route, the status code and, on
 * failure, the exception. Child spans created inside a handler (payment
 * settlement, database work) attach to it because the handler runs inside the
 * span's context. With no provider registered the API returns a no-op span, so
 * this costs a few microseconds when tracing is off.
 *
 * Path identifiers are never exported. Hono only fills `c.req.routePath` for the
 * handler that matched, not for a middleware registered ahead of the routes, so
 * the span name comes from the app's own route table (`/api/bank/accounts/:id`),
 * then from `normalizeRoute`. A trace backend therefore cannot be used to
 * enumerate account or payment identifiers.
 */

import { SpanStatusCode } from '@opentelemetry/api';
import { getTracer } from '../observability/otel.js';
import { normalizeRoute } from './metrics.js';

export interface RouteEntry {
  method: string;
  path: string;
}

const IDENTIFIER_SEGMENTS = new Set(['*', '/*', '/']);

function segmentCount(path: string): number {
  return path.split('/').filter(Boolean).length;
}

function literalChars(path: string): number {
  return path.replace(/[:*]/g, '').replace(/\//g, '').length;
}

/** Compile a Hono route pattern (`/api/bank/accounts/:id`) into a matcher. */
export function templateMatches(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  const parts = pattern.split('/').map((seg) => {
    if (seg === '') return '';
    if (seg.startsWith(':')) return '[^/]+';
    if (seg === '*') return '.*';
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('/')}$`).test(path);
}

/**
 * The route template for a request, chosen from the app's route table.
 * Returns `null` when no registered route matches.
 */
export function matchTemplate(routes: readonly RouteEntry[], method: string, path: string): string | null {
  const candidates = routes
    .filter((r) => r.method === method || r.method === 'ALL')
    .filter((r) => !(r.method === 'ALL' && IDENTIFIER_SEGMENTS.has(r.path)))
    .filter((r) => templateMatches(r.path, path))
    .sort((a, b) => segmentCount(b.path) - segmentCount(a.path) || literalChars(b.path) - literalChars(a.path));
  return candidates.length > 0 ? candidates[0].path : null;
}

/** The route template for this request, never the caller's raw identifiers. */
export function routeTemplate(c: any, routes?: readonly RouteEntry[]): string {
  const matched = c.req?.routePath;
  if (typeof matched === 'string' && matched && !IDENTIFIER_SEGMENTS.has(matched)) {
    return matched;
  }
  const path = c.req.path as string;
  const fromTable = routes ? matchTemplate(routes, c.req.method as string, path) : null;
  return fromTable ?? normalizeRoute(path);
}

/**
 * @param routes the app's route table, read lazily so routes registered after
 *   this middleware are included.
 */
export function tracingMiddleware(routes?: () => readonly RouteEntry[]) {
  return async (c: any, next: any) => {
    const method = c.req.method as string;
    const route = routeTemplate(c, routes ? routes() : undefined);
    const tracer = getTracer();

    return tracer.startActiveSpan(`${method} ${route}`, async (span) => {
      span.setAttribute('http.request.method', method);
      span.setAttribute('url.path', route);
      span.setAttribute('http.route', route);

      try {
        await next();
      } catch (err) {
        span.recordException(err instanceof Error ? err : String(err));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        span.end();
        throw err;
      }

      const status = c.res?.status ?? 500;
      span.setAttribute('http.response.status_code', status);
      if (status >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: `HTTP ${status}` });
      }
      span.end();
    });
  };
}
