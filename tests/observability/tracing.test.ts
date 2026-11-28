import { describe, it, expect, beforeAll } from 'vitest';
import { Hono } from 'hono';
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { tracingMiddleware, routeTemplate } from '../../src/middleware/tracing.js';
import { startTracing, isTracingEnabled } from '../../src/observability/otel.js';
import { normalizeRoute } from '../../src/middleware/metrics.js';

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
});

function bankApp() {
  const app = new Hono();
  app.use('*', tracingMiddleware(() => app.routes));
  app.get('/api/bank/state', (c) => c.json({ ok: true }));
  app.get('/api/bank/accounts/:id', (c) => c.json({ id: c.req.param('id') }));
  app.post('/api/bank/pay', (c) => c.json({ error: 'nope' }, 503));
  return app;
}

describe('OpenTelemetry tracing middleware', () => {
  it('exports one span per /api/bank request with method, route and status', async () => {
    exporter.reset();
    const app = bankApp();

    await app.request('/api/bank/state');
    await app.request('/api/bank/accounts/acc_123');

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);

    const [state, account] = spans;
    expect(state.name).toBe('GET /api/bank/state');
    expect(state.attributes['http.request.method']).toBe('GET');
    expect(state.attributes['http.route']).toBe('/api/bank/state');
    expect(state.attributes['http.response.status_code']).toBe(200);

    // The account id is a path parameter: the span carries the pattern, not the id.
    expect(account.name).toBe('GET /api/bank/accounts/:id');
    expect(account.attributes['url.path']).toBe('/api/bank/accounts/:id');
    for (const span of spans) {
      expect(JSON.stringify(span.attributes)).not.toContain('acc_123');
    }
  });

  it('marks a 5xx response as an error span', async () => {
    exporter.reset();
    const app = bankApp();

    const res = await app.request('/api/bank/pay', { method: 'POST' });

    expect(res.status).toBe(503);
    const [span] = exporter.getFinishedSpans();
    expect(span.attributes['http.response.status_code']).toBe(503);
    expect(span.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(span.status.message).toBe('HTTP 503');
  });

  it('records the exception and rethrows when a handler throws', async () => {
    exporter.reset();
    const boom = new Error('settlement exploded');
    const middleware = tracingMiddleware();
    const ctx = { req: { method: 'POST', path: '/api/bank/pay' }, res: undefined };

    await expect(
      middleware(ctx, async () => {
        throw boom;
      }),
    ).rejects.toThrow('settlement exploded');

    const [span] = exporter.getFinishedSpans();
    expect(span.status.code).toBe(2);
    expect(span.status.message).toBe('settlement exploded');
    expect(span.events.some((e) => e.name === 'exception')).toBe(true);
    expect(span.name).toBe('POST /api/bank/pay');
  });

  it('does not enable the OTLP exporter without an endpoint', () => {
    const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      expect(isTracingEnabled()).toBe(false);
      expect(startTracing()).toBe(false);
    } finally {
      if (previous !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    }
  });

  it('falls back to the metrics normalizer when no route matched', () => {
    const routes = [
      { method: 'GET', path: '/api/bank/accounts/:id' },
      { method: 'ALL', path: '/*' },
    ];
    // The router pattern wins when one exists…
    expect(
      routeTemplate({ req: { method: 'GET', path: '/api/bank/accounts/acc_123' } }, routes),
    ).toBe('/api/bank/accounts/:id');
    // …and a UUID that matched no pattern is still normalized, per `normalizeRoute`.
    const uuid = '3f9a1c2e-4b5d-4e6f-8a9b-0c1d2e3f4a5b';
    expect(normalizeRoute(`/api/x402/resource/${uuid}`)).toBe('/api/x402/resource/:id');
    expect(
      routeTemplate({ req: { method: 'GET', path: `/api/x402/resource/${uuid}` } }, routes),
    ).toBe('/api/x402/resource/:id');
  });
});
