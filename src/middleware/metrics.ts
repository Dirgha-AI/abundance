/**
 * middleware/metrics.ts — Hono middleware for Prometheus metrics collection
 *
 * Wraps every request to record:
 *   - Request count (by method, route, status code)
 *   - Request duration (by method, route)
 *
 * Also registers the /metrics endpoint that exposes the Prometheus text
 * exposition format for scraping by Prometheus, VictoriaMetrics, etc.
 */

import { Hono } from 'hono';
import { registry, recordHttpRequest, updateOperationalGauges } from '../metrics/registry.js';
import { complianceService } from '../compliance/service.js';
import { secretsVault } from '../security/secrets.js';

/**
 * Create a Hono middleware that collects HTTP metrics for every request.
 *
 * Usage:
 *   const app = new Hono();
 *   app.use('*', metricsMiddleware());
 *   app.get('/metrics', metricsEndpoint());
 */
export function metricsMiddleware() {
  return async (c: any, next: any) => {
    const start = process.hrtime.bigint();
    const method = c.req.method;
    const path = c.req.path;

    // Normalize route for labels (avoid high-cardinality IDs)
    const route = normalizeRoute(path);

    await next();

    const end = process.hrtime.bigint();
    const durationSeconds = Number(end - start) / 1e9;
    const statusCode = c.res.status;

    recordHttpRequest(method, route, statusCode, durationSeconds);
  };
}

/** Expose the Prometheus metrics endpoint. */
export function metricsEndpoint() {
  return async (c: any) => {
    // Update operational gauges before scrape
    updateOperationalGauges({
      blockedIdentifiers: await complianceService.getBlockedIdentifierCount(),
      secretsNeedsRotation: secretsVault.needsRotation(),
    });
    const metrics = await registry.metrics();
    c.header('Content-Type', registry.contentType);
    return c.body(metrics);
  };
}

/**
 * Normalize a request path into a route label to avoid high cardinality.
 *
 * e.g. /api/x402/resource/abc-123 -> /api/x402/resource/:id
 *      /api/bank/session-keys/def-456 -> /api/bank/session-keys/:id
 */
export function normalizeRoute(path: string): string {
  // Replace UUIDs / hex hashes with :id
  let route = path
    .replace(
      /\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
      '/:id'
    )
    .replace(/\/[0-9a-fA-F]{32,}\b/g, '/:id')
    .replace(/\/[0-9a-fA-F]{40}\b/g, '/:id')
    .replace(/\/0x[0-9a-fA-F]{40}\b/g, '/:address')
    .replace(/\/\d+\b/g, '/:id'); // numeric IDs

  return route;
}
