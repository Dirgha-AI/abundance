/**
 * A4.2 — one rate limit for every replica, and one a restart remembers.
 *
 * Three services stand in for two daemons and then a restart: the second must
 * see the first's counter, the limit must trip at the same total however the
 * requests are split, and a service created afterwards must still be blocked.
 *
 * Runs against the real database when TEST_DATABASE_URL is set (as the other
 * durable suites do); the local-map mode is covered by the service tests.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { RateLimitStore } from '../../src/db/rate-limit-store.js';
import type { RateLimitConfig } from '../../src/db/rate-limit-store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;

const config: RateLimitConfig = {
  windowMs: 60_000,
  maxRequests: 4,
  blockDurationMs: 60_000,
};

describe.skipIf(!DATABASE_URL)('A4.2 shared rate limiting', () => {
  const identifier = `test:${randomUUID()}`;
  let alpha: RateLimitStore;
  let beta: RateLimitStore;
  let restarted: RateLimitStore;

  beforeAll(() => {
    process.env.DATABASE_URL = DATABASE_URL;
    alpha = new RateLimitStore(DATABASE_URL);
    beta = new RateLimitStore(DATABASE_URL);
  });

  afterAll(async () => {
    if (!DATABASE_URL) return;
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: DATABASE_URL });
    await pool.query('DELETE FROM rate_limit_windows WHERE identifier = $1', [identifier]);
    await pool.end();
  });

  it('counts both daemons against the same window', async () => {
    expect(alpha.durable).toBe(true);
    const a1 = await alpha.check(identifier, config);
    const b1 = await beta.check(identifier, config);
    const a2 = await alpha.check(identifier, config);

    expect([a1.allowed, b1.allowed, a2.allowed]).toEqual([true, true, true]);
    // One shared counter: 4, 3, 2 remaining — not 4 and 4 from two memories.
    expect([a1.remaining, b1.remaining, a2.remaining]).toEqual([3, 2, 1]);
  });

  it('trips at the shared total, not per instance', async () => {
    const fourth = await beta.check(identifier, config);
    expect(fourth.allowed).toBe(true);
    expect(fourth.remaining).toBe(0);

    // The fifth is over the limit whichever daemon takes it.
    const fifth = await alpha.check(identifier, config);
    expect(fifth.allowed).toBe(false);
    expect(fifth.exceeded).toBe(true);
    expect(fifth.retryAfterMs).toBeGreaterThan(0);

    const other = await beta.check(identifier, config);
    expect(other.allowed).toBe(false);
    // The block is one block, not a second violation per daemon.
    expect(other.exceeded).toBe(false);
  });

  it('keeps the block across a restart', async () => {
    restarted = new RateLimitStore(DATABASE_URL);
    const after = await restarted.check(identifier, config);
    expect(after.allowed).toBe(false);
    expect(after.retryAfterMs).toBeGreaterThan(0);
    expect(await restarted.blockedCount()).toBeGreaterThanOrEqual(1);
  });
});
