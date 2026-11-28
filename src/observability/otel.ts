/**
 * observability/otel.ts — OpenTelemetry bootstrap for the daemon.
 *
 * Spans are emitted only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Without it
 * the global tracer is a no-op, so a laptop run pays nothing and the middleware
 * in `middleware/tracing.ts` still records its attributes for tests.
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://signoz:4318   # SigNoz / any OTLP collector
 *   OTEL_SERVICE_NAME=abundance-daemon               # optional, defaults below
 *   OTEL_TRACES_SAMPLER=parentbased_always_on        # optional
 */

import { trace, type Tracer } from '@opentelemetry/api';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';

export const TRACER_NAME = '@dirgha/abundance-protocol';
export const TRACER_VERSION = '0.1.0';

let provider: BasicTracerProvider | null = null;

/** True once an OTLP exporter has been attached to the global tracer. */
export function isTracingEnabled(): boolean {
  return provider !== null;
}

/**
 * Start the OTLP trace pipeline. Idempotent; returns whether it is now running.
 */
export function startTracing(): boolean {
  if (provider) return true;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return false;

  const serviceName = process.env.OTEL_SERVICE_NAME || 'abundance-daemon';
  const created = new BasicTracerProvider({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'service.version': TRACER_VERSION,
    }),
    spanProcessors: [
      new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` })),
    ],
  });
  trace.setGlobalTracerProvider(created);
  provider = created;
  return true;
}

/** Flush and stop the exporter (called on daemon shutdown). */
export async function stopTracing(): Promise<void> {
  if (!provider) return;
  const active = provider;
  provider = null;
  await active.shutdown();
}

/** The tracer the middleware uses; a no-op until `startTracing` succeeds. */
export function getTracer(): Tracer {
  return trace.getTracer(TRACER_NAME, TRACER_VERSION);
}
