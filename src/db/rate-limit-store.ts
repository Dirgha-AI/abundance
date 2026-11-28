import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.2 — one rate limit for every replica, and one that outlives the process.
 *
 * The counter and the temporary block live in `rate_limit_windows`, keyed by the
 * identifier the middleware derives (API key prefix or client IP). Each hit takes
 * the row `FOR UPDATE` inside a transaction, so two daemons counting at the same
 * time cannot both read the old count and both allow the request. A restart reads
 * the same rows back, so a block is still a block.
 *
 * Without a database the same algorithm runs over a local map: correct, but the
 * limit is per process again — `durable` says which one is in play.
 */

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  blockDurationMs: number;
}

export interface RateLimitEntry {
  key: string;
  count: number;
  windowStart: number;
  blockedUntil: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAt: number;
  retryAfterMs?: number;
  /** This hit is what pushed the identifier over the limit (record the event once). */
  exceeded: boolean;
}

interface Row {
  count: number;
  window_start: Date;
  blocked_until: Date | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS rate_limit_windows (
  identifier    TEXT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0,
  window_start  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  blocked_until TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
COMMENT ON TABLE rate_limit_windows IS
  'Shared rate-limit counters and temporary blocks, one row per identifier. Locked FOR UPDATE per hit so replicas serialise, and read back after a restart so a block survives it.';
`;

export class RateLimitStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, RateLimitEntry>();
  private ready?: Promise<void>;

  constructor(databaseUrl?: string) {
    const url = databaseUrl ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
    this.pool = url ? getPool(url) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  /** Create the table once per process, on first use. */
  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  /** Read back what this process has seen, for status endpoints. */
  peek(identifier: string): RateLimitEntry | null {
    return this.local.get(identifier) ?? null;
  }

  /** How many identifiers are blocked right now, across every replica. */
  async blockedCount(): Promise<number> {
    const now = Date.now();
    if (this.pool) {
      await this.ensure();
      const result = await this.pool.query<{ n: string }>(
        'SELECT COUNT(*)::text AS n FROM rate_limit_windows WHERE blocked_until > NOW()'
      );
      return Number(result.rows[0]?.n ?? 0);
    }
    return [...this.local.values()].filter((entry) => now < entry.blockedUntil).length;
  }

  async check(identifier: string, config: RateLimitConfig): Promise<RateLimitDecision> {
    const decision = this.pool
      ? (await this.ensure(), await this.checkDurable(identifier, config))
      : this.checkLocal(identifier, config);
    this.local.set(identifier, {
      key: identifier,
      count: decision.count,
      windowStart: decision.windowStart,
      blockedUntil: decision.blockedUntil,
    });
    return decision;
  }

  /**
   * Same algorithm as `checkLocal`, but the row is locked for the whole read,
   * decide and write, so replicas serialise instead of double-spending a slot.
   */
  private async checkDurable(
    identifier: string,
    config: RateLimitConfig
  ): Promise<RateLimitDecision & { count: number; windowStart: number; blockedUntil: number }> {
    const pool = this.pool!;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<Row>(
        'SELECT count, window_start, blocked_until FROM rate_limit_windows WHERE identifier = $1 FOR UPDATE',
        [identifier]
      );
      const now = Date.now();
      const entry = existing.rows[0]
        ? {
            count: existing.rows[0].count,
            windowStart: existing.rows[0].window_start.getTime(),
            blockedUntil: existing.rows[0].blocked_until?.getTime() ?? 0,
          }
        : { count: 0, windowStart: now, blockedUntil: 0 };

      const next = step(entry, now, config);

      await client.query(
        `INSERT INTO rate_limit_windows (identifier, count, window_start, blocked_until, updated_at)
         VALUES ($1, $2, to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), NOW())
         ON CONFLICT (identifier) DO UPDATE
           SET count = EXCLUDED.count,
               window_start = EXCLUDED.window_start,
               blocked_until = EXCLUDED.blocked_until,
               updated_at = NOW()`,
        [identifier, next.count, next.windowStart, next.blockedUntil]
      );
      await client.query('COMMIT');
      if (this.local.size > 5000) this.local.clear();
      return next;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private checkLocal(
    identifier: string,
    config: RateLimitConfig
  ): RateLimitDecision & { count: number; windowStart: number; blockedUntil: number } {
    const now = Date.now();
    const current = this.local.get(identifier);
    const entry = current
      ? { count: current.count, windowStart: current.windowStart, blockedUntil: current.blockedUntil }
      : { count: 0, windowStart: now, blockedUntil: 0 };
    const next = step(entry, now, config);
    this.local.set(identifier, { key: identifier, ...next });
    return next;
  }
}

/**
 * One hit against one window: a live block refuses, an expired window resets,
 * and a hit over the maximum starts a new block that outlives the window.
 */
function step(
  entry: { count: number; windowStart: number; blockedUntil: number },
  now: number,
  config: RateLimitConfig
): RateLimitDecision & { count: number; windowStart: number; blockedUntil: number } {
  if (now < entry.blockedUntil) {
    return {
      allowed: false,
      remaining: 0,
      resetAt: entry.blockedUntil,
      retryAfterMs: entry.blockedUntil - now,
      exceeded: false,
      count: entry.count,
      windowStart: entry.windowStart,
      blockedUntil: entry.blockedUntil,
    };
  }

  let windowStart = entry.windowStart;
  let count = entry.count;
  let blockedUntil = entry.blockedUntil;

  if (now >= windowStart + config.windowMs) {
    windowStart = now;
    count = 0;
    blockedUntil = 0;
  }

  count += 1;
  const remaining = Math.max(0, config.maxRequests - count);

  if (count > config.maxRequests) {
    blockedUntil = now + config.blockDurationMs;
    return {
      allowed: false,
      remaining: 0,
      resetAt: blockedUntil,
      retryAfterMs: blockedUntil - now,
      exceeded: true,
      count,
      windowStart,
      blockedUntil,
    };
  }

  return {
    allowed: true,
    remaining,
    resetAt: windowStart + config.windowMs,
    exceeded: false,
    count,
    windowStart,
    blockedUntil,
  };
}
