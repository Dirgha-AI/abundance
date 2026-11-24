/**
 * metrics/registry.ts — Prometheus metrics registry for Abundance Protocol 2.0
 *
 * Central registry of all Prometheus metrics. Exposes a `registry` object and
 * convenience helper functions for recording HTTP request metrics, x402 payment
 * metrics, custody operation metrics, and general daemon health.
 *
 * The /metrics endpoint (registered in src/daemon/app.ts) calls
 * `registry.metrics()` to produce the Prometheus text exposition format.
 */

import { Registry, Counter, Histogram, Gauge } from 'prom-client';

/** Singleton Prometheus registry. */
export const registry = new Registry();

// ---------------------------------------------------------------------------
// Process metrics (auto-collected by prom-client)
// ---------------------------------------------------------------------------

// Default metrics are auto-registered:
//   - process_cpu_seconds_total
//   - process_resident_memory_bytes
//   - process_open_fds
//   - process_max_fds
//   - nodejs_* (event loop lag, heap, active handles, etc.)

// ---------------------------------------------------------------------------
// HTTP server metrics
// ---------------------------------------------------------------------------

/** Total HTTP requests by method, route, and status code. */
export const httpRequestsTotal = new Counter({
  name: 'abundance_http_requests_total',
  help: 'Total number of HTTP requests handled by the daemon.',
  labelNames: ['method', 'route', 'status_code'],
  registers: [registry],
});

/** HTTP request duration histogram (seconds) by method and route. */
export const httpRequestDurationSeconds = new Histogram({
  name: 'abundance_http_request_duration_seconds',
  help: 'Duration of HTTP requests handled by the daemon.',
  labelNames: ['method', 'route'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

// ---------------------------------------------------------------------------
// x402 payment metrics
// ---------------------------------------------------------------------------

/** Total x402 settlement attempts by outcome (success/blocked/error). */
export const x402SettlementsTotal = new Counter({
  name: 'abundance_x402_settlements_total',
  help: 'Total x402 payment settlement attempts by outcome.',
  labelNames: ['outcome', 'entity_id'],
  registers: [registry],
});

/** Total x402 resources requested. */
export const x402RequestsTotal = new Counter({
  name: 'abundance_x402_requests_total',
  help: 'Total x402 resource requests received.',
  labelNames: ['resource_id', 'entity_id'],
  registers: [registry],
});

// ---------------------------------------------------------------------------
// Custody / MPC metrics
// ---------------------------------------------------------------------------

/** Total custody proposals by type and outcome. */
export const custodyProposalsTotal = new Counter({
  name: 'abundance_custody_proposals_total',
  help: 'Total custody proposals by type and outcome.',
  labelNames: ['type', 'outcome'],
  registers: [registry],
});

/** Total custody executions by outcome. */
export const custodyExecutionsTotal = new Counter({
  name: 'abundance_custody_executions_total',
  help: 'Total custody executions by outcome.',
  labelNames: ['outcome'],
  registers: [registry],
});

/** Gauge: active custody proposals pending signature. */
export const custodyProposalsPending = new Gauge({
  name: 'abundance_custody_proposals_pending',
  help: 'Number of custody proposals awaiting signature.',
  registers: [registry],
});

// ---------------------------------------------------------------------------
// Ledger / audit metrics
// ---------------------------------------------------------------------------

/** Total ledger entries written (debits + credits). */
export const ledgerEntriesTotal = new Counter({
  name: 'abundance_ledger_entries_total',
  help: 'Total ledger entries written.',
  labelNames: ['type'], // debit | credit
  registers: [registry],
});

/** Total audit events recorded. */
export const auditEventsTotal = new Counter({
  name: 'abundance_audit_events_total',
  help: 'Total audit events recorded.',
  labelNames: ['outcome', 'actor_type'],
  registers: [registry],
});

// ---------------------------------------------------------------------------
// KYB / compliance metrics
// ---------------------------------------------------------------------------

/** Total KYB submissions by review outcome. */
export const kybSubmissionsTotal = new Counter({
  name: 'abundance_kyb_submissions_total',
  help: 'Total KYB submissions by review outcome.',
  labelNames: ['outcome'], // approved | rejected | pending
  registers: [registry],
});

// ---------------------------------------------------------------------------
// Entity / kill-switch metrics
// ---------------------------------------------------------------------------

/** Gauge: active entities by kill-switch state. */
export const entitiesByKillSwitch = new Gauge({
  name: 'abundance_entities_by_kill_switch',
  help: 'Number of entities grouped by kill-switch state.',
  labelNames: ['active'], // "true" | "false"
  registers: [registry],
});

// ---------------------------------------------------------------------------
// Rate-limit alerting metrics
// ---------------------------------------------------------------------------

/** Total rate-limit violations by identifier. */
export const rateLimitViolationsTotal = new Counter({
  name: 'abundance_rate_limit_violations_total',
  help: 'Total rate-limit violations by identifier.',
  labelNames: ['identifier', 'entity_id'],
  registers: [registry],
});

/** Gauge: number of identifiers currently blocked by rate limiting. */
export const rateLimitBlockedIdentifiers = new Gauge({
  name: 'abundance_rate_limit_blocked_identifiers',
  help: 'Number of identifiers currently blocked by rate limiting.',
  registers: [registry],
});

/** Gauge: secrets needing rotation (1 if any expired, 0 otherwise). */
export const secretsNeedingRotation = new Gauge({
  name: 'abundance_secrets_needing_rotation',
  help: '1 if any secrets need rotation (expired or no active version), 0 otherwise.',
  registers: [registry],
});

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/** Record an HTTP request. */
export function recordHttpRequest(
  method: string,
  route: string,
  statusCode: number,
  durationSeconds: number
): void {
  httpRequestsTotal.inc({ method, route, status_code: String(statusCode) });
  httpRequestDurationSeconds.observe({ method, route }, durationSeconds);
}

/** Record an x402 settlement attempt. */
export function recordX402Settlement(outcome: string, entityId: string): void {
  x402SettlementsTotal.inc({ outcome, entity_id: entityId });
}

/** Record an x402 resource request. */
export function recordX402Request(resourceId: string, entityId: string): void {
  x402RequestsTotal.inc({ resource_id: resourceId, entity_id: entityId });
}

/** Record a custody proposal. */
export function recordCustodyProposal(type: string, outcome: string): void {
  custodyProposalsTotal.inc({ type, outcome });
}

/** Record a custody execution. */
export function recordCustodyExecution(outcome: string): void {
  custodyExecutionsTotal.inc({ outcome });
}

/** Set pending custody proposals gauge. */
export function setCustodyProposalsPending(count: number): void {
  custodyProposalsPending.set(count);
}

/** Record a ledger entry. */
export function recordLedgerEntry(type: 'debit' | 'credit'): void {
  ledgerEntriesTotal.inc({ type });
}

/** Record an audit event. */
export function recordAuditEvent(outcome: string, actorType: string): void {
  auditEventsTotal.inc({ outcome, actor_type: actorType });
}

/** Record a KYB submission. */
export function recordKybSubmission(outcome: string): void {
  kybSubmissionsTotal.inc({ outcome });
}

/** Set entities by kill-switch gauge. */
export function setEntitiesByKillSwitch(active: boolean, count: number): void {
  entitiesByKillSwitch.set({ active: String(active) }, count);
}

/** Record a rate-limit violation. */
export function recordRateLimitViolation(identifier: string, entityId?: string): void {
  rateLimitViolationsTotal.inc({ identifier, entity_id: entityId ?? 'unknown' });
}

/** Set the number of blocked rate-limit identifiers gauge. */
export function setRateLimitBlockedIdentifiers(count: number): void {
  rateLimitBlockedIdentifiers.set(count);
}

/** Update the secrets-needing-rotation gauge. */
export function updateSecretsRotationGauge(needsRotation: boolean): void {
  secretsNeedingRotation.set(needsRotation ? 1 : 0);
}

/**
 * Update all operational gauges before metrics scrape.
 * Call this from the /metrics endpoint handler or a periodic job.
 */
export function updateOperationalGauges({
  blockedIdentifiers,
  secretsNeedsRotation,
}: {
  blockedIdentifiers: number;
  secretsNeedsRotation: boolean;
}): void {
  rateLimitBlockedIdentifiers.set(blockedIdentifiers);
  secretsNeedingRotation.set(secretsNeedsRotation ? 1 : 0);
}
