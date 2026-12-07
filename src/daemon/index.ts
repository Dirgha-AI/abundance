/**
 * index.ts - Bucky daemon entry with HTTP API server (port 3000), hardware detection, and libp2p mesh
 */
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { loadConfig } from '../config/index.js';
import { initializeCoreServices } from '../services/core.js';
import { detectHardware } from './hardware.js';
import { setupEventHandlers } from './handlers.js';
import { createDaemonApp } from './app.js';
import { info, error, logError } from '../utils/logger.js';
import { secretsVault } from '../security/secrets.js';
import { startTracing, stopTracing } from '../observability/otel.js';
import { checkDatabase, checkSettlementChain } from './startup-guard.js';
import { isMeshEnabled } from './mesh-gate.js';

// `Promise.withResolvers` is Node 22+. The runtime image is node:20-alpine, and
// libp2p's it-queue dependency calls it while building the peer store, so the
// mesh died with "Promise.withResolvers is not a function" and the daemon
// carried on without a mesh. Define it before anything starts the node;
// tests/setup.ts carries the same polyfill for the same reason.
type WithResolvers = <T>() => {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};
if (typeof (Promise as unknown as { withResolvers?: unknown }).withResolvers !== 'function') {
  (Promise as unknown as { withResolvers: WithResolvers }).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

function log(msg: string, fields: Record<string, unknown> = {}): void {
  info(msg, fields);
}

/**
 * Resolves once the HTTP server is actually bound and listening.
 * The CLI `serve` command awaits this before printing its banner, so
 * the printed URL never precedes the bind. If startup fails, `main()`
 * rejects and the process exits — this promise simply never resolves.
 */
let resolveListening: () => void = () => undefined;
export const daemonListening = new Promise<void>((resolve) => {
  resolveListening = resolve;
});

async function main(): Promise<void> {
  const httpPort = parseInt(process.env.PORT || '3000', 10);

  if (startTracing()) {
    log('OpenTelemetry traces exported to OTLP collector', {
      endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      service: process.env.OTEL_SERVICE_NAME || 'abundance-daemon',
    });
  }
  const meshPort = parseInt(process.env.BUCKY_PORT || '3002', 10);

  log('Detecting hardware...');
  const caps = detectHardware();
  log('Hardware detected', {
    cpuCores: caps.cpuCores,
    ramGB: caps.ramGB,
    gpuVRAM: caps.gpuVRAM,
    tier: caps.tier,
    avx2: caps.avx2,
  });

  const baseConfig = loadConfig();
  const envBootstrap = (process.env.BOOTSTRAP_PEERS || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  const config = {
    ...baseConfig,
    nodeId: process.env.BUCKY_NODE_ID || baseConfig.nodeId,
    listenPort: meshPort - 1, // initializeCoreServices adds +1 for libp2p listenPort
    bootstrapPeers: [...new Set([...baseConfig.bootstrapPeers, ...envBootstrap])],
    stakeAmount: parseInt(process.env.BUCKY_STAKE_AMOUNT || String(baseConfig.stakeAmount), 10),
    capabilities: {
      ...baseConfig.capabilities,
      cpu: { cores: caps.cpuCores, model: caps.avx2 ? 'AVX2' : 'baseline' },
      memory: caps.ramGB * 1024,
      ...(caps.gpuVRAM && {
        gpu: { model: caps.tier === 'high-gpu' ? 'high-end' : 'mid-tier', vram: caps.gpuVRAM },
      }),
    },
  };

  const services = initializeCoreServices(config);
  setupEventHandlers(services);

  checkSettlementChain();
  await checkDatabase();

  // Load secrets from environment variables into the vault
  secretsVault.loadFromEnv('ABUNDANCE_');
  const secretNames = secretsVault.listSecrets();
  log('Secrets vault loaded', { secretCount: secretNames.length, secrets: secretNames });

  // Check for secrets needing rotation at startup
  const needsRotation = secretsVault.getSecretsNeedingRotation();
  if (needsRotation.length > 0) {
    log('Secrets need rotation', { secrets: needsRotation, action: 'rotate_secret_required' });
  }

  // Periodic secrets rotation check (every hour)
  let rotationInterval: NodeJS.Timeout | undefined;
  rotationInterval = setInterval(() => {
    const expired = secretsVault.getExpiredSecrets();
    const needsRot = secretsVault.getSecretsNeedingRotation();
    if (needsRot.length > 0) {
      log('Secrets rotation check', {
        expired: expired.length,
        needingRotation: needsRot.length,
        secrets: needsRot,
        action: 'rotate_secret_required',
      });
    }
  }, 60 * 60 * 1000);

  let meshStatus: 'running' | 'starting' | 'offline' = 'starting';
  const app = createDaemonApp(services, {
    nodeId: config.nodeId,
    stakeAmount: config.stakeAmount,
    httpPort,
    meshPort,
    hardware: caps,
    seedDemo: process.argv.includes('--seed-demo'),
    getMeshStatus: () => meshStatus,
  });

  const server = serve({
    fetch: app.fetch,
    port: httpPort,
    hostname: '0.0.0.0',
  });
  // Resolve only once the socket is bound (serve() returns before the
  // bind completes); a bind error rejects main() and exits the process.
  await new Promise<void>((resolve, reject) => {
    if ((server as { listening?: boolean }).listening) {
      resolve();
      return;
    }
    server.once('listening', resolve);
    server.once('error', reject);
  });
  log(`HTTP API listening`, { port: httpPort, hostname: '0.0.0.0' });
  resolveListening();

  let capsInterval: NodeJS.Timeout | undefined;
  let peersInterval: NodeJS.Timeout | undefined;

  if (!isMeshEnabled()) {
    meshStatus = 'offline';
    log('Mesh disabled (set BUCKY_MESH_ENABLED=true to join the libp2p mesh)');
  } else {
    try {
      services.node.onPeerDiscovered((peer) => {
        log('Peer discovered', { peerId: peer.peerId?.slice(0, 16) || 'unknown' });
      });

      await services.node.start();
      meshStatus = 'running';
      log('Mesh node started', { peerId: services.node.getNodeId() });

      const publishCaps = async () => {
        try {
          await services.node.announceCaps([]);
        } catch (e) {
          log('Failed to publish caps', { error: e instanceof Error ? e.message : String(e) });
        }
      };

      await publishCaps();
      capsInterval = setInterval(publishCaps, 30_000);
      peersInterval = setInterval(() => {
        const peers = services.node.getPeers();
        if (peers.length > 0) {
          log('Connected peers', { count: peers.length });
        }
      }, 60_000);
    } catch (err) {
      meshStatus = 'offline';
      log('Mesh node could not bind (HTTP API remains active)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const shutdown = async (signal: string) => {
    log('Received signal', { signal });
    if (capsInterval) clearInterval(capsInterval);
    if (peersInterval) clearInterval(peersInterval);
    if (rotationInterval) clearInterval(rotationInterval);
    server.close();
    await stopTracing().catch(() => {});
    await services.node.stop().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  logError(e as Error, { phase: 'startup' });
  process.exit(1);
});
