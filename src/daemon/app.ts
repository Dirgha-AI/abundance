import fs from 'fs';
import path from 'path';
import { Hono } from 'hono';
import type { CoreServices } from '../services/core.js';
import type { HardwareCapabilities } from './hardware.js';
import { registerDaemonRoutes } from './handlers.js';
import { AbundanceBankEngine } from '../bank/engine.js';
import { createBankRouter } from '../routes/bank.js';
import { createOrdersRouter } from '../routes/orders.js';
import { createBankOrderService } from '../orders/service.js';
import { OrderStore } from '../orders/store.js';
import { BankAuthService } from '../bank/auth.js';
import { info, error } from '../utils/logger.js';
import { metricsMiddleware, metricsEndpoint } from '../middleware/metrics.js';
import { tracingMiddleware } from '../middleware/tracing.js';

export interface DaemonMeta {
  nodeId: string;
  stakeAmount: number;
  httpPort: number;
  meshPort: number;
  hardware: HardwareCapabilities;
  /** Populate the demo fixtures at boot (`--seed-demo`); refused when NODE_ENV=production. */
  seedDemo?: boolean;
  getMeshStatus: () => 'running' | 'starting' | 'offline';
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function resolveDistWebDir(): string {
  return path.resolve(process.cwd(), 'dist-web');
}

function serveDistFile(relPath: string, cacheControl: string): Response | null {
  const distRoot = resolveDistWebDir();
  const normalized = relPath.replace(/^\/+/, '');
  const fullPath = path.resolve(distRoot, normalized);
  if (!fullPath.startsWith(distRoot + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) return null;
  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const body = fs.readFileSync(fullPath);
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function readSpaIndexHtml(): string | null {
  const indexPath = path.join(resolveDistWebDir(), 'index.html');
  if (!fs.existsSync(indexPath)) return null;
  try {
    return fs.readFileSync(indexPath, 'utf-8');
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createDaemonApp(services: CoreServices, meta: DaemonMeta): Hono {
  const app = new Hono();

  // Baseline security headers
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('X-Frame-Options', 'DENY');
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  });

  // Request size limit: reject bodies larger than 1MB to prevent DoS
  app.use('*', async (c, next) => {
    const contentLength = c.req.header('content-length');
    if (contentLength) {
      const size = parseInt(contentLength, 10);
      const maxSize = 1024 * 1024; // 1 MB
      if (size > maxSize) {
        return c.json({ error: 'Request body too large' }, 413);
      }
    }
    await next();
  });

  // Request timeout: abort requests taking longer than 30 seconds
  app.use('*', async (c, next) => {
    const timeout = setTimeout(() => {
      c.res = c.body('Request timeout', 504);
    }, 30000);
    try {
      await next();
    } finally {
      clearTimeout(timeout);
    }
  });

  // Prometheus metrics middleware — records every HTTP request
  app.use('*', metricsMiddleware());

  // OpenTelemetry span per request — no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set
  app.use('*', tracingMiddleware(() => app.routes));

  // Prometheus metrics endpoint
  app.get('/metrics', metricsEndpoint());

  // Mount Abundance Bank autonomous treasury, auth, x402 gateway, marketplace, escrow, payroll & Delaware AIC routes
  const bank = new AbundanceBankEngine(services.taskManager, services.consensus, undefined, undefined, {
    seedDemo: meta.seedDemo ?? false,
  });
  // One auth service per daemon; its revocations live in the shared database.
  const auth = new BankAuthService();
  void auth.initialize().catch(() => undefined);

  app.route(
    '/',
    createBankRouter(
      bank,
      auth,
      undefined,
      undefined,
      // A dev box has no funded facilitator; the ledger sandbox is how a payer
      // example settles locally. Production keeps the secure defaults.
      { allowClientSandbox: process.env.NODE_ENV !== 'production' }
    )
  );

  // Mount the order-and-payment system of record (/api/v1/jobs, /api/v1/public/jobs).
  // The order store is in-memory per daemon; money movements go through the same
  // bank engine and ledger as the rest of Abundance.
  const orderService = createBankOrderService(bank, { store: new OrderStore() });
  app.route(
    '/',
    createOrdersRouter({
      service: orderService,
      authenticate: (c) => {
        const session = auth.verifyBearerToken(c.req.header('authorization'));
        return session ? { principalId: session.sub } : null;
      },
    })
  );

  // Mount existing daemon routes (/health, /peers, /tasks, /balance, /stake, /v1/chat/completions, /vm/*, /code/*, /governance/*)
  registerDaemonRoutes(app, services, {
    nodeId: meta.nodeId,
    stakeAmount: meta.stakeAmount,
  });

  // Compatibility API routes matching src/server/routes.ts & README
  app.get('/api/health', (c) =>
    c.json({
      status: 'healthy',
      nodeId: meta.nodeId,
      peerId: services.node.getNodeId(),
      meshStatus: meta.getMeshStatus(),
      peers: services.node.getPeers().length,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/status', (c) =>
    c.json({
      status: 'healthy',
      service: 'abundance-protocol',
      nodeId: meta.nodeId,
      peerId: services.node.getNodeId(),
      meshStatus: meta.getMeshStatus(),
      meshPort: meta.meshPort,
      peers: services.node.getPeers(),
      hardware: meta.hardware,
      activeTasks: services.taskManager.getActiveTasks().length,
      codeBlocks: services.codeRegistry.getAllBlocks().length,
      proposals: services.governance.getActiveProposals().length + services.governance.getProposalHistory().length,
      uptime: Math.floor(process.uptime()),
    })
  );

  app.get('/api/mesh/status', (c) => {
    const peers = services.node.getPeers();
    return c.json({
      status: meta.getMeshStatus(),
      nodeId: meta.nodeId,
      peerId: services.node.getNodeId(),
      peers: peers.length,
      peerIds: peers,
    });
  });

  app.get('/api/tasks', (c) => c.json(services.taskManager.getActiveTasks()));

  app.post('/api/tasks', async (c) => {
    try {
      const data = await c.req.json();
      const taskId = services.taskManager.createTask(data);
      return c.json({ taskId, status: 'posted' }, 201);
    } catch {
      return c.json({ error: 'Failed to create task' }, 400);
    }
  });

  // Serve built Vite SPA static assets safely from dist-web/assets/*
  app.get('/assets/*', (c) => {
    const res = serveDistFile(c.req.path, 'public, max-age=31536000, immutable');
    return res ?? c.text('Not Found', 404);
  });

  // Serve PWA manifest, service worker, workbox chunks, and PNG/SVG app icons safely from dist-web/
  app.get('/:asset', (c, next) => {
    const asset = c.req.param('asset');
    const isPwaAsset =
      asset === 'manifest.webmanifest' ||
      asset === 'sw.js' ||
      asset === 'registerSW.js' ||
      asset === 'icon.svg' ||
      asset === 'apple-touch-icon.png' ||
      /^pwa-[a-z0-9-]+\.png$/i.test(asset) ||
      /^workbox-[a-z0-9.-]+\.js$/i.test(asset);
    if (!isPwaAsset) {
      return next();
    }
    const cache =
      asset === 'sw.js' || asset === 'manifest.webmanifest'
        ? 'no-cache'
        : 'public, max-age=86400';
    const res = serveDistFile(asset, cache);
    return res ?? c.text('Not Found', 404);
  });

  // Root overview route (SPA for browser previews, JSON for API clients)
  app.get('/', (c) => {
    const peers = services.node.getPeers();
    const activeTasks = services.taskManager.getActiveTasks();
    const codeBlocks = services.codeRegistry.getAllBlocks();
    const proposals = [
      ...services.governance.getActiveProposals(),
      ...services.governance.getProposalHistory(),
    ];
    const summary = {
      name: 'Abundance Protocol',
      service: 'BuckyDaemon HTTP API',
      status: 'healthy',
      nodeId: meta.nodeId,
      peerId: services.node.getNodeId(),
      meshStatus: meta.getMeshStatus(),
      httpPort: meta.httpPort,
      meshPort: meta.meshPort,
      hardware: meta.hardware,
      counts: {
        peers: peers.length,
        activeTasks: activeTasks.length,
        codeBlocks: codeBlocks.length,
        proposals: proposals.length,
      },
      endpoints: [
        { method: 'GET', path: '/api/bank/state', description: 'Abundance Bank zero-human treasury snapshot' },
        { method: 'GET', path: '/api/x402/resource/:id', description: 'HTTP 402 machine-to-machine payment gateway' },
        { method: 'GET', path: '/health', description: 'Node health check' },
        { method: 'GET', path: '/status', description: 'Detailed daemon, mesh, and hardware status' },
        { method: 'GET', path: '/peers', description: 'Connected libp2p mesh peers' },
        { method: 'GET', path: '/api/mesh/status', description: 'Mesh network status and peer IDs' },
        { method: 'GET', path: '/tasks', description: 'List active compute tasks' },
        { method: 'POST', path: '/api/tasks', description: 'Create a new compute task' },
        { method: 'GET', path: '/code', description: 'List registered deduplicated code blocks' },
        { method: 'POST', path: '/code/register', description: 'Register and chunk a code block' },
        { method: 'GET', path: '/governance/proposals', description: 'List DAO governance proposals' },
        { method: 'POST', path: '/governance/propose', description: 'Create a governance proposal' },
        { method: 'GET', path: '/vm', description: 'Firecracker microVM manager status' },
        { method: 'GET', path: '/stake', description: 'Node stake summary' },
        { method: 'POST', path: '/v1/chat/completions', description: 'Distributed Mesh-LLM inference endpoint' },
      ],
    };

    const accept = c.req.header('accept') || '';
    if (!accept.includes('text/html')) {
      return c.json(summary);
    }

    const spaHtml = readSpaIndexHtml();
    if (spaHtml) {
      return c.html(spaHtml);
    }

    const gpuLabel = meta.hardware.gpuVRAM ? `${meta.hardware.gpuVRAM} GB VRAM` : 'CPU only';
    const endpointRows = summary.endpoints
      .map(
        (ep) => `
          <tr>
            <td><code>${escapeHtml(ep.method)}</code></td>
            <td>${
              ep.method === 'GET'
                ? `<a href="${escapeHtml(ep.path)}"><code>${escapeHtml(ep.path)}</code></a>`
                : `<code>${escapeHtml(ep.path)}</code>`
            }</td>
            <td>${escapeHtml(ep.description)}</td>
          </tr>`
      )
      .join('');

    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Abundance Protocol — BuckyDaemon</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #f8fafc;
      color: #0f172a;
      line-height: 1.5;
    }
    main {
      max-width: 960px;
      margin: 0 auto;
      padding: 32px 20px 48px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 12px;
      border-bottom: 1px solid #e2e8f0;
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    h1 { margin: 0; font-size: 1.75rem; font-weight: 700; letter-spacing: -0.02em; }
    .subtitle { margin: 4px 0 0; color: #475569; font-size: 0.95rem; }
    .status {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85rem;
      color: #166534;
      background: #dcfce7;
      border: 1px solid #bbf7d0;
      padding: 4px 10px;
      border-radius: 4px;
    }
    .status.degraded {
      color: #92400e;
      background: #fef3c7;
      border-color: #fde68a;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 28px;
    }
    .card {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 14px 16px;
    }
    .label {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #64748b;
      margin: 0 0 4px;
    }
    .value {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.95rem;
      font-weight: 600;
      color: #0f172a;
      overflow-wrap: break-word;
      margin: 0;
    }
    h2 {
      font-size: 1.1rem;
      margin: 0 0 12px;
      color: #0f172a;
    }
    .table-wrap {
      background: #ffffff;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }
    th, td {
      text-align: left;
      padding: 10px 14px;
      border-bottom: 1px solid #f1f5f9;
    }
    th {
      background: #f8fafc;
      color: #475569;
      font-weight: 600;
      font-size: 0.8rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    tr:last-child td { border-bottom: none; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85rem;
      background: #f1f5f9;
      padding: 2px 6px;
      border-radius: 3px;
    }
    a { color: #0369a1; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>Abundance Protocol</h1>
        <p class="subtitle">BuckyDaemon — Decentralized compute mesh, consensus, governance, and payments API</p>
      </div>
      <span class="status${meta.getMeshStatus() === 'running' ? '' : ' degraded'}">HTTP :${meta.httpPort} · Mesh ${escapeHtml(meta.getMeshStatus())}</span>
    </header>

    <section aria-label="Node summary" class="grid">
      <div class="card">
        <p class="label">Node ID</p>
        <p class="value">${escapeHtml(meta.nodeId)}</p>
      </div>
      <div class="card">
        <p class="label">Hardware</p>
        <p class="value">${meta.hardware.cpuCores} cores · ${meta.hardware.ramGB} GB RAM · ${escapeHtml(gpuLabel)}</p>
      </div>
      <div class="card">
        <p class="label">Mesh Peers</p>
        <p class="value">${peers.length} connected (port ${meta.meshPort})</p>
      </div>
      <div class="card">
        <p class="label">Active State</p>
        <p class="value">${activeTasks.length} tasks · ${codeBlocks.length} blocks · ${proposals.length} proposals</p>
      </div>
    </section>

    <section aria-label="HTTP API endpoints">
      <h2>HTTP API Endpoints</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Method</th>
              <th>Endpoint</th>
              <th>Description</th>
            </tr>
          </thead>
          <tbody>${endpointRows}</tbody>
        </table>
      </div>
    </section>
  </main>
</body>
</html>`;

    return c.html(html);
  });

  return app;
}
