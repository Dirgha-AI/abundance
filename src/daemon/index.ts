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
import { info, error, logError } from '../utils/logger.js';
import { secretsVault } from '../security/secrets.js';

function log(msg: string, fields: Record<string, unknown> = {}): void {
  info(msg, fields);
}

/**
 * Verify PostgreSQL connectivity at startup and report loudly.
 * The ledger falls back to in-memory when DATABASE_URL is unset; this makes the
 * active mode explicit so operators know whether durable ledger/audit is live.
 */
async function checkDatabase(): Promise<void> {
  const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
  // Production must never run on the in-memory ledger: it is not durable, so a
  // restart silently discards balances and the hash-chained audit trail.
  const requireDurable = process.env.NODE_ENV === 'production';
  if (!url) {
    if (requireDurable) {
      throw new Error(
        'DATABASE_URL is required when NODE_ENV=production (in-memory ledger is not durable)'
      );
    }
    log('DATABASE_URL not set — ledger/audit running in IN-MEMORY fallback mode (not durable).', {
      mode: 'in-memory',
    });
    return;
  }
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const res = await pool.query('SELECT COUNT(*)::int AS n FROM ledger_entries');
    log(`PostgreSQL connected — durable double-entry ledger active`, {
      ledgerEntries: res.rows[0].n,
      durable: true,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (requireDurable) {
      throw new Error(`DATABASE_URL is set but PostgreSQL is unreachable: ${detail}`);
    }
    log('WARNING: DATABASE_URL set but PostgreSQL unreachable — falling back to in-memory', {
      error: detail,
      fallback: 'in-memory',
    });
  } finally {
    await pool.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const httpPort = parseInt(process.env.PORT || '3000', 10);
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
    getMeshStatus: () => meshStatus,
  });

  const server = serve({
    fetch: app.fetch,
    port: httpPort,
    hostname: '0.0.0.0',
  });
  log(`HTTP API listening`, { port: httpPort, hostname: '0.0.0.0' });

  let capsInterval: NodeJS.Timeout | undefined;
  let peersInterval: NodeJS.Timeout | undefined;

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

  const shutdown = async (signal: string) => {
    log('Received signal', { signal });
    if (capsInterval) clearInterval(capsInterval);
    if (peersInterval) clearInterval(peersInterval);
    if (rotationInterval) clearInterval(rotationInterval);
    server.close();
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
