import { it, expect } from 'vitest';
import http from 'node:http';
import { Hono } from 'hono';
import { tracingMiddleware } from '../../src/middleware/tracing.js';
import { startTracing, stopTracing } from '../../src/observability/otel.js';

it('exports a real span to an OTLP/HTTP collector', async () => {
  const bodies: string[] = [];
  const collector = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((r) => collector.listen(0, '127.0.0.1', () => r()));
  const port = (collector.address() as any).port;

  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${port}`;
  expect(startTracing()).toBe(true);

  const app = new Hono();
  app.use('*', tracingMiddleware(() => app.routes));
  app.post('/api/bank/pay', (c) => c.json({ ok: true }));

  await app.request('/api/bank/pay', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 200));
  await stopTracing();
  await new Promise((r) => setTimeout(r, 800));
  collector.close();

  expect(bodies.length).toBeGreaterThan(0);
  expect(bodies[0]).toContain('POST /api/bank/pay');
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
}, 20000);
