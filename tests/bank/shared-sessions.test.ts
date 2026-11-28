/**
 * A4.1 — two daemons, one database.
 *
 * A session issued by one instance must be accepted by the other, and a logout
 * on either must kill it everywhere and survive a restart. The token check stays
 * synchronous; the shared table is pulled in by `refreshSessions()` (and on a 5s
 * timer in production). Runs only when TEST_DATABASE_URL names a real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { BankAuthService } from '../../src/bank/auth.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const SECRET = 'shared-session-secret-0123456789abcdef0123456789';

describe.skipIf(!databaseUrl)('A4.1 durable sessions across daemons', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalNodeEnv = process.env.NODE_ENV;
  let pool: Pool;
  let alpha: BankAuthService;
  let beta: BankAuthService;
  let token: string;
  let jti: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    delete process.env.NODE_ENV;
    pool = new Pool({ connectionString: databaseUrl });

    alpha = new BankAuthService(SECRET);
    beta = new BankAuthService(SECRET);
    await alpha.initialize();
    await beta.initialize();

    const result = alpha.claimFirstRunAdmin({
      email: `shared-${Date.now()}@abundance.local`,
      password: 'shared-session-password',
      displayName: 'Shared Operator',
    });
    token = result.token;
    jti = result.session.jti;
  });

  afterAll(async () => {
    if (jti) {
      await pool.query('DELETE FROM auth_sessions WHERE jti = $1', [jti]);
      await pool.query('DELETE FROM auth_revoked_jtis WHERE jti = $1', [jti]);
    }
    await alpha?.close();
    await beta?.close();
    await pool?.end();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalNodeEnv !== undefined) process.env.NODE_ENV = originalNodeEnv;
  });

  it('accepts the session another daemon issued', () => {
    expect(alpha.verifyBearerToken(`Bearer ${token}`)?.sub).toBeTruthy();
    expect(beta.verifyBearerToken(`Bearer ${token}`)?.sub).toBeTruthy();
  });

  it('carries a logout from one daemon to the other', async () => {
    expect(alpha.revokeToken(`Bearer ${token}`)).toBe(true);
    // The logout route awaits this before it answers; without it the write races.
    await alpha.flushSessions();
    await beta.refreshSessions();
    expect(beta.verifyBearerToken(`Bearer ${token}`)).toBeNull();
  });

  it('keeps the revocation in the database, so a restart still refuses', async () => {
    const row = await pool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM auth_sessions WHERE jti = $1',
      [jti]
    );
    expect(row.rows[0]?.revoked_at).toBeInstanceOf(Date);

    const restarted = new BankAuthService(SECRET);
    await restarted.initialize();
    expect(restarted.verifyBearerToken(`Bearer ${token}`)).toBeNull();
    await restarted.close();
  });
});
