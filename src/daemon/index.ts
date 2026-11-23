/**
 * index.ts - Bucky daemon entry with HTTP API server (port 3000), hardware detection, and libp2p mesh
 */
import 'dotenv/config';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { loadConfig } from '../config/index.js';
import { initializeCoreServices } from '../services/core.js';
import { detectHardware } from './hardware.js';
import { setupEventHandlers } from './handlers.js';
import { createDaemonApp } from './app.js';

function log(...args: unknown[]): void {
  console.log('[BuckyDaemon]', ...args);
}

/**
 * Verify PostgreSQL connectivity at startup and report loudly.
 * The ledger falls back to in-memory when DATABASE_URL is unset; this makes the
 * active mode explicit so operators know whether durable ledger/audit is live.
 */
async function checkDatabase(): Promise<void> {
  const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
  if (!url) {
    log('DATABASE_URL not set — ledger/audit running in IN-MEMORY fallback mode (not durable).');
    return;
  }
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const res = await pool.query('SELECT COUNT(*)::int AS n FROM ledger_entries');
    log(`PostgreSQL connected — durable double-entry ledger active (${res.rows[0].n} ledger entries).`);
  } catch (err) {
    log('WARNING: DATABASE_URL set but PostgreSQL unreachable — falling back to in-memory:', err instanceof Error ? err.message : err);
  } finally {
    await pool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const httpPort = parseInt(process.env.PORT || '3000', 10);
  const meshPort = parseInt(process.env.BUCKY_PORT || '3002', 10);

  log('Detecting hardware...');
  const caps = detectHardware();
  log(
    `Hardware: ${caps.cpuCores} cores, ${caps.ramGB}GB RAM, ${
      caps.gpuVRAM ? `${caps.gpuVRAM}GB VRAM` : 'no GPU'
    }, tier=${caps.tier}`
  );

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

  await checkDatabase();

  let meshStatus: 'running' | 'starting' | 'offline' = 'starting';
  const app = createDaemonApp(services, {
    nodeId: config.nodeId,
    stakeAmount: config.stakeAmount,
    httpPort,
    meshPort,
    hardware: caps,
    getMeshStatus: () => meshStatus,
  });

  const server = serve({
    fetch: app.fetch,
    port: httpPort,
    hostname: '0.0.0.0',
  });
  log(`HTTP API listening on http://0.0.0.0:${httpPort}`);

  let capsInterval: NodeJS.Timeout | undefined;
  let peersInterval: NodeJS.Timeout | undefined;

  try {
    services.node.onPeerDiscovered((peer) => {
      log('Peer discovered:', peer.peerId?.slice(0, 16) || 'unknown');
    });

    await services.node.start();
    meshStatus = 'running';
    log('Mesh node started. Peer ID:', services.node.getNodeId());

    const publishCaps = async () => {
      try {
        await services.node.announceCaps([]);
      } catch (e) {
        log('Failed to publish caps:', e);
      }
    };

    await publishCaps();
    capsInterval = setInterval(publishCaps, 30_000);
    peersInterval = setInterval(() => {
      const peers = services.node.getPeers();
      if (peers.length > 0) {
        log('Connected peers:', peers.length);
      }
    }, 60_000);
  } catch (err) {
    meshStatus = 'offline';
    log('Mesh node could not bind (HTTP API remains active):', err instanceof Error ? err.message : err);
  }

  const shutdown = async (signal: string) => {
    log('Received', signal);
    if (capsInterval) clearInterval(capsInterval);
    if (peersInterval) clearInterval(peersInterval);
    server.close();
    await services.node.stop().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((e) => {
  log('Fatal:', e);
  process.exit(1);
});
