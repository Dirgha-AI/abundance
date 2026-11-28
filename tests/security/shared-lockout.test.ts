/**
 * A4.2b — a lockout that every daemon agrees on.
 *
 * The failed-password count used to be per-process: five wrong passwords only
 * locked the replica that saw them, and a restart cleared the count. This test
 * fails five passwords on daemon A and proves daemon B refuses the sixth, that
 * a restart leaves the lock in place, and that clearing on B unlocks A.
 *
 * Runs against PostgreSQL when TEST_DATABASE_URL is set (the gate sets it).
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { BankAuthService } from '../../src/bank/auth.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const email = 'lockout-shared@helios.aic';
const password = 'strong-password';
const pool = durable ? new Pool({ connectionString: url }) : null;

function daemon(): BankAuthService {
  const auth = new BankAuthService('shared-lockout-suite-secret-value-0123456789');
  auth.claimFirstRunAdmin({ email, password });
  return auth;
}

describe.skipIf(!durable)('A4.2b — account lockout is shared by every daemon', () => {
  beforeEach(async () => {
    await pool!.query('CREATE TABLE IF NOT EXISTS login_lockouts (email TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    await pool!.query('TRUNCATE login_lockouts');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('locks on the daemon that saw the failures and refuses the next attempt elsewhere', async () => {
    const alpha = daemon();
    const beta = daemon();

    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(alpha.loginWithPassword({ email, password: 'wrong-password' })).rejects.toThrow();
      expect((await beta.isAccountLocked(email)).locked).toBe(false);
    }

    // Fifth failure locks it, on alpha and on beta.
    await expect(alpha.loginWithPassword({ email, password: 'wrong-password' })).rejects.toThrow(/locked/i);
    const onBeta = await beta.isAccountLocked(email);
    expect(onBeta.locked).toBe(true);
    expect(onBeta.lockedUntil).toBeGreaterThan(Date.now());

    // The sixth attempt, on the other daemon, is refused before the password is checked.
    await expect(beta.loginWithPassword({ email, password })).rejects.toThrow(/locked/i);
  });

  it('keeps the lock across a restart and clears it on any daemon', async () => {
    const alpha = daemon();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await alpha.loginWithPassword({ email, password: 'wrong-password' }).catch(() => undefined);
    }

    // A fresh service is a fresh process: no in-memory count carried over.
    const restarted = daemon();
    expect((await restarted.isAccountLocked(email)).locked).toBe(true);

    await restarted.clearFailedLogins(email);
    expect((await alpha.isAccountLocked(email)).locked).toBe(false);

    const session = await alpha.loginWithPassword({ email, password });
    expect(session.token.length).toBeGreaterThan(0);
  });

  it('does not double-count under concurrent guesses from two daemons', async () => {
    const alpha = daemon();
    const beta = daemon();
    for (let attempt = 0; attempt < 5; attempt++) {
      await Promise.all([
        alpha.recordFailedLogin(email),
        beta.recordFailedLogin(email),
      ]);
    }
    // Ten failures across two daemons: locked, and the count did not lose writes.
    const status = await alpha.isAccountLocked(email);
    expect(status.locked).toBe(true);
    const row = await pool!.query('SELECT failures FROM login_lockouts WHERE email = $1', [email]);
    expect(row.rows[0].failures).toBe(10);
  });
});
