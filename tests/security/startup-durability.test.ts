/**
 * Startup durability guard.
 *
 * The ledger and audit chain fall back to in-memory storage when DATABASE_URL is
 * unset, which is fine for development and fatal in production: a restart silently
 * discards balances and the hash-chained audit trail. These tests pin the guard
 * that refuses to boot without durable storage.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { checkDatabase } from '../../src/daemon/startup-guard.js';

const ORIGINAL_ENV = { ...process.env };

describe('daemon startup — production requires durable storage', () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.DATABASE_URL;
    delete process.env.NEON_DATABASE_URL;
    process.env.NODE_ENV = 'production';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('refuses to start in production without DATABASE_URL', async () => {
    await expect(checkDatabase()).rejects.toThrow(/DATABASE_URL is required/);
  });

  it('allows the in-memory fallback outside production', async () => {
    process.env.NODE_ENV = 'development';
    await expect(checkDatabase()).resolves.toBeUndefined();
  });

  it('refuses to start in production when PostgreSQL is unreachable', async () => {
    process.env.DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:1/none';
    await expect(checkDatabase()).rejects.toThrow(/PostgreSQL is unreachable/);
  }, 15000);
});
