import { Pool } from 'pg';

const pools = new Map<string, Pool>();

/**
 * One connection pool per database URL.
 *
 * Each durable store used to open its own default-10 pool. A daemon runs a dozen of
 * them, and the test suite builds dozens more, which reached PostgreSQL's
 * `max_connections` and failed with "sorry, too many clients already". None of these
 * stores close their pool — they live for the process — so they can share one.
 *
 * Stores that do call `end()` (the ledger, the session store, the DAO) keep their own
 * pool: closing a shared one would cut off every other store.
 */
export function getPool(connectionString: string): Pool {
  const existing = pools.get(connectionString);
  if (existing) return existing;

  const configured = Number(process.env.PG_POOL_MAX ?? 5);
  const max = Number.isFinite(configured) && configured > 0 ? configured : 5;
  const pool = new Pool({ connectionString, max });
  pool.on('error', (err) => console.error('PostgreSQL pool error:', err));
  pools.set(connectionString, pool);
  return pool;
}
