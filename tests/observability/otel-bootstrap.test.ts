/**
 * T-184 - the OpenTelemetry bootstrap itself.
 *
 * `tests/observability/tracing.test.ts` covers what a span *contains*, and
 * `otlp-export.test.ts` proves one span reaches a collector. This file covers
 * the initialisation path those depend on:
 *
 *   - nothing is started, and nothing is paid for, without an endpoint;
 *   - starting is idempotent, and stopping is safe to repeat;
 *   - the endpoint is normalised to `.../v1/traces`;
 *   - `OTEL_SERVICE_NAME` reaches the exported resource;
 *   - the pipeline can be stopped when it was never started.
 *
 * It also gives the OTLP exporter real coverage, which is the package that
 * carries the protobufjs dependency: T-182 overrides that dependency, and the
 * export assertion here is what proves the override did not break serialisation.
 *
 * One lifecycle per file on purpose. The OpenTelemetry API accepts a global
 * tracer provider only once per process, so a second `startTracing()` in the
 * same file would build a provider that no tracer reads from and would export
 * nothing - a test that passes while checking nothing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { getTracer, isTracingEnabled, startTracing, stopTracing, TRACER_NAME, TRACER_VERSION } from '../../src/observability/otel.js';

interface Collector {
  url: string;
  bodies: string[];
  paths: string[];
  close: () => Promise<void>;
}

/** A minimal OTLP/HTTP collector: records what it receives and answers 200. */
async function startCollector(): Promise<Collector> {
  const bodies: string[] = [];
  const paths: string[] = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      paths.push(req.url ?? '');
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    paths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Poll until `predicate` holds, so the test does not depend on a fixed sleep. */
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for export');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

afterEach(() => {
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_SERVICE_NAME;
});

describe('T-184 - OpenTelemetry bootstrap', () => {
  it('starts nothing without an endpoint, and pays nothing for it', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    expect(isTracingEnabled()).toBe(false);
    expect(startTracing()).toBe(false);
    expect(isTracingEnabled()).toBe(false);

    // A no-op tracer must still be usable: callers do not branch on tracing.
    const tracer = getTracer();
    expect(typeof tracer.startSpan).toBe('function');
    const span = tracer.startSpan('before-bootstrap');
    span.end();
    expect(span.isRecording()).toBe(false);
  });

  it('starts once, exports a real span with the configured service name, and stops', async () => {
    const collector = await startCollector();
    // A trailing slash on purpose: the exporter must not build `//v1/traces`.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `${collector.url}/`;
    process.env.OTEL_SERVICE_NAME = 'abundance-bootstrap-test';

    try {
      expect(startTracing()).toBe(true);
      expect(isTracingEnabled()).toBe(true);
      // A second call must not build a second pipeline.
      expect(startTracing()).toBe(true);

      const tracer = getTracer();
      const span = tracer.startSpan('bootstrap-check');
      expect(span.isRecording()).toBe(true);
      span.end();

      await stopTracing();
      await waitFor(() => collector.bodies.length > 0);

      // The endpoint was normalised, not just accepted.
      expect(collector.paths.length).toBeGreaterThan(0);
      expect(collector.paths.every((path) => path === '/v1/traces')).toBe(true);

      const payload = collector.bodies.join('\n');
      expect(payload).toContain('bootstrap-check');
      expect(payload).toContain('abundance-bootstrap-test');
      expect(payload).toContain(TRACER_NAME);
      expect(TRACER_VERSION).toMatch(/^\d+\.\d+\.\d+/);

      expect(isTracingEnabled()).toBe(false);
      // Shutdown is called from a signal handler, so it can run more than once.
      await expect(stopTracing()).resolves.toBeUndefined();
    } finally {
      await collector.close();
    }
  });

  it('stops cleanly when it was never started', async () => {
    expect(isTracingEnabled()).toBe(false);
    await expect(stopTracing()).resolves.toBeUndefined();
    expect(isTracingEnabled()).toBe(false);
  });
});
