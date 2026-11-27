import { Pool } from 'pg';
import { info } from '../utils/logger.js';
import { assertProductionChain } from '../config/chains.js';

/**
 * Verify durable PostgreSQL storage at startup.
 *
 * The ledger and audit chain fall back to in-memory storage when DATABASE_URL is
 * unset. That is acceptable for local development and unacceptable in production:
 * a restart would silently discard balances and the hash-chained audit trail. So
 * under NODE_ENV=production this refuses to return (and the daemon refuses to
 * boot) when there is no database or it cannot be reached.
 */
/**
 * Refuse a production boot that would settle on a testnet (A2.1), and say which
 * chain the process will settle on either way.
 */
export function checkSettlementChain(): void {
  const chain = assertProductionChain();
  info('Settlement chain', { chain: chain.key, chainId: chain.chainId, testnet: chain.testnet });
}

export async function checkDatabase(): Promise<void> {
  const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
  const requireDurable = process.env.NODE_ENV === 'production';

  if (!url) {
    if (requireDurable) {
      throw new Error(
        'DATABASE_URL is required when NODE_ENV=production (in-memory ledger is not durable)'
      );
    }
    info('DATABASE_URL not set — ledger/audit running in IN-MEMORY fallback mode (not durable).', {
      mode: 'in-memory',
    });
    return;
  }

  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const res = await pool.query('SELECT COUNT(*)::int AS n FROM ledger_entries');
    info('PostgreSQL connected — durable double-entry ledger active', {
      ledgerEntries: res.rows[0].n,
      durable: true,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (requireDurable) {
      throw new Error(`DATABASE_URL is set but PostgreSQL is unreachable: ${detail}`);
    }
    info('WARNING: DATABASE_URL set but PostgreSQL unreachable — falling back to in-memory', {
      error: detail,
      fallback: 'in-memory',
    });
  } finally {
    await pool.end().catch(() => {});
  }
}
