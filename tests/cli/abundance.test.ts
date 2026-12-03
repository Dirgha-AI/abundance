import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCli, packageVersion, probe } from '../../src/cli/abundance.js';

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

describe('abundance bin', () => {
  it('exposes the composable commands', () => {
    expect(createCli().commands.map((command) => command.name()).sort()).toEqual([
      'health',
      'mcp',
      'serve',
      'status',
    ]);
  });

  it('reports the version from package.json', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(packageVersion()).toBe(pkg.version);
  });

  it('probes /health and parses the JSON body', async () => {
    const result = await probe(base, '/health');
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: 'healthy' });
  });

  it('returns ok=false for a non-2xx response instead of throwing', async () => {
    const result = await probe(base, '/missing');
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
    expect(result.body).toBe('not found');
  });

  it('honours a base URL with a trailing slash', async () => {
    const result = await probe(`${base}/`, '/health');
    expect(result.ok).toBe(true);
    expect(result.body).toEqual({ status: 'healthy' });
  });
});
