/**
 * S7 — one test per invariant in `AGENTS.md` § Security-critical invariants.
 *
 * The point of this file is not coverage: each test below fails if the named
 * invariant breaks, and none of them asserts on a string in a doc. Invariants 2
 * and 3 live in the contract and are proven against a real EVM in
 * `chain-invariants.test.ts`; 1, 4, 5, 6 and 7 are proven here against the real
 * services they belong to.
 *
 * 4–7 need PostgreSQL, which is where the durable state lives; they run when
 * `TEST_DATABASE_URL` is set and are skipped otherwise, exactly like the A4.2
 * suites, because the guarantee they assert is a durability guarantee.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { BankAuthService } from '../../src/bank/auth.js';
import { PostgresX402ReplayRegistry, X402ReplayRegistry } from '../../src/payments/x402-replay.js';
import { RateLimitStore } from '../../src/db/rate-limit-store.js';
import type { EnterpriseAuthSession } from '../../src/identity/types.js';
import { ROLE_PERMISSIONS } from '../../src/identity/types.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;

/**
 * This suite owns a schema. Other suites in the run TRUNCATE the shared tables
 * they own (`login_lockouts` in `tests/security/shared-lockout.test.ts`), and a
 * parallel TRUNCATE would clear a lockout this test is asserting on. A private
 * `search_path` keeps the guarantee under test and the neighbours independent.
 */
const schema = 'invariants_s7';
async function planDatabase(): Promise<string> {
  const admin = new Pool({ connectionString: url });
  try {
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  } finally {
    await admin.end();
  }
  const scoped = new URL(url);
  scoped.searchParams.set('options', `-c search_path=${schema},public`);
  return scoped.toString();
}
const scopedUrl = durable ? await planDatabase() : '';
if (durable) process.env.DATABASE_URL = scopedUrl;

const pool = durable ? new Pool({ connectionString: scopedUrl }) : null;
const secret = 'invariants-suite-secret-value-0123456789';

function migration(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../src/db/migrations/${name}`, import.meta.url)), 'utf8');
}

/** RFC 6238 with SHA-1, the generator `BankAuthService` verifies against. */
function totp(key: string, step: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of key.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index >= 0) bits += index.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

const step = () => Math.floor(Date.now() / 30000);

function session(overrides: Partial<EnterpriseAuthSession> = {}): EnterpriseAuthSession {
  return {
    jti: 'invariant-jti',
    sub: 'invariant-user',
    displayName: 'Invariant Test',
    role: 'sponsoring_member',
    method: 'password',
    issuedAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
    permissions: ROLE_PERMISSIONS.sponsoring_member,
    ...overrides,
  };
}

function incorporate(engine: AbundanceBankEngine, name: string) {
  return engine.incorporateEntity({
    legalName: name,
    sponsoringMember: 'Helios Capital LLC',
    windDownBeneficiary: 'Helios Capital LLC',
    managerAgentName: `${name} Manager`,
    initialCapitalTusd8: 10_000,
    perTxLimitTusd8: 1_000,
    dailySpendLimitTusd8: 5_000,
  });
}

/** Invariant 1 — a credential bound to entity A must never act on entity B. */
describe('invariant 1 — entity scoping', () => {
  it('lets the bound credential act on its own entity and refuses the other one', async () => {
    const engine = new AbundanceBankEngine();
    const alpha = await incorporate(engine, 'Alpha Robotics AIC');
    const beta = await incorporate(engine, 'Beta Logistics AIC');
    const bound = session({ entityId: alpha.entity.id, role: 'sponsoring_member' } as never);

    const schedule = (entityId: string) => ({
      entityId,
      payeeName: 'Payroll',
      payeeAddress: '0x1000000000000000000000000000000000000001',
      category: 'payroll',
      amountTusd8: 100,
      cadence: 'monthly' as const,
    });

    expect(() => engine.createSchedule(schedule(alpha.entity.id), bound)).not.toThrow();
    expect(() => engine.createSchedule(schedule(beta.entity.id), bound)).toThrow(
      /not authorized for entity/i
    );
  });
});

/** Invariant 4 — failed logins accumulate and a correct password does not bypass a lock. */
describe.skipIf(!durable)('invariant 4 — lockout accumulation', () => {
  const email = 'invariant-lockout@helios.aic';
  const password = 'invariant-strong-password';

  const daemon = () => {
    const auth = new BankAuthService(secret);
    auth.claimFirstRunAdmin({ email, password });
    return auth;
  };

  beforeEach(async () => {
    await pool!.query(
      'CREATE TABLE IF NOT EXISTS login_lockouts (email TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, locked_until TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())'
    );
    await pool!.query('DELETE FROM login_lockouts WHERE email = $1', [email]);
  });

  it('refuses the correct password while locked, on this process and after a restart', async () => {
    const alpha = daemon();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await alpha.loginWithPassword({ email, password: 'wrong-password' }).catch(() => undefined);
    }

    await expect(alpha.loginWithPassword({ email, password })).rejects.toThrow(/locked/i);

    const restarted = daemon();
    expect((await restarted.isAccountLocked(email)).locked).toBe(true);
    await expect(restarted.loginWithPassword({ email, password })).rejects.toThrow(/locked/i);
  });
});

/** Invariant 5 — MFA-enrolled login returns an opaque challenge, never a token. */
describe.skipIf(!durable)('invariant 5 — MFA one-time challenge', () => {
  const email = 'invariant-mfa@helios.aic';
  const password = 'invariant-mfa-password';
  const userId = `operator:${email}`;

  beforeEach(async () => {
    await pool!.query(migration('011_mfa_state.sql'));
    await pool!.query('DELETE FROM mfa_enrollments WHERE user_id = $1', [userId]);
    await pool!.query('DELETE FROM mfa_pending_enrollments WHERE user_id = $1', [userId]);
    await pool!.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
  });

  it('withholds the token until TOTP succeeds, then redeems the challenge once', async () => {
    const alpha = new BankAuthService(secret);
    alpha.claimFirstRunAdmin({ email, password });

    // Confirming enrollment consumes that time step: `verifyMFA` accepts only a
    // step later than `lastAcceptedTimeStep`, so each use below takes the next one.
    const enrolledAt = step();
    const enrollment = await alpha.beginMFAEnrollment(userId);
    await alpha.confirmMFAEnrollment(userId, totp(enrollment.secret, enrolledAt));

    const pending = await alpha.loginWithPassword({ email, password });
    expect(pending.mfaRequired).toBe(true);
    expect(pending.mfaChallengeId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(pending.token).toBe('');

    // A wrong code neither mints a token nor burns the challenge. The code for a
    // step outside the ±1 skew window can never match.
    await expect(
      alpha.completeMFALogin({ challengeId: pending.mfaChallengeId!, mfaCode: totp(enrollment.secret, enrolledAt + 5) })
    ).rejects.toThrow();

    const done = await alpha.completeMFALogin({
      challengeId: pending.mfaChallengeId!,
      mfaCode: totp(enrollment.secret, enrolledAt + 1),
    });
    expect(done.token.length).toBeGreaterThan(0);

    // One-time: the same challenge cannot mint a second token.
    await expect(
      alpha.completeMFALogin({
        challengeId: pending.mfaChallengeId!,
        mfaCode: totp(enrollment.secret, enrolledAt + 2),
      })
    ).rejects.toThrow();
  });
});

/** Invariant 6 — a block survives the counting window and is shared by every replica. */
describe.skipIf(!durable)('invariant 6 — rate-limit blocks are shared and outlive the window', () => {
  const config = { maxRequests: 2, windowMs: 40, blockDurationMs: 60_000 };

  beforeEach(async () => {
    // blockedCount() creates the table, so the DELETE below has something to work on.
    await new RateLimitStore(url).blockedCount();
    await pool!.query('DELETE FROM rate_limit_windows WHERE identifier = $1', ['invariant-key']);
  });

  it('blocks on one daemon and refuses on another after the window has rolled over', async () => {
    const alpha = new RateLimitStore(url);
    const beta = new RateLimitStore(url);

    expect((await alpha.check('invariant-key', config)).allowed).toBe(true);
    expect((await alpha.check('invariant-key', config)).allowed).toBe(true);
    const blocked = await alpha.check('invariant-key', config);
    expect(blocked.allowed).toBe(false);

    // Another process, same database, before the window has rolled: blocked.
    expect((await beta.check('invariant-key', config)).allowed).toBe(false);

    // Past the counting window, the block is still armed.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await beta.check('invariant-key', config)).allowed).toBe(false);
  });
});

/** Invariant 7 — a paymentId is consumed exactly once, durably. */
describe.skipIf(!durable)('invariant 7 — paymentId non-reuse', () => {
  beforeEach(async () => {
    await pool!.query(
      'CREATE TABLE IF NOT EXISTS x402_payment_claims (payment_key TEXT PRIMARY KEY, entity_id TEXT, state TEXT NOT NULL DEFAULT \'in_flight\', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), committed_at TIMESTAMPTZ)'
    );
    await pool!.query('DELETE FROM x402_payment_claims WHERE payment_key = ANY($1)', [
      ['0xpay-invariant', '0xpay-released'],
    ]);
  });

  it('reserves an id once, refuses it on another daemon and after a restart', async () => {
    const first = new PostgresX402ReplayRegistry(pool!);
    const alpha = await first.tryReserve(['0xpay-invariant']);
    if (!alpha.ok) throw new Error(`expected the first claim to succeed, refused: ${alpha.key}`);
    await alpha.reservation.commit();

    const second = new PostgresX402ReplayRegistry(pool!);
    expect((await second.tryReserve(['0xpay-invariant'])).ok).toBe(false);

    const restarted = new PostgresX402ReplayRegistry(pool!);
    expect((await restarted.tryReserve(['0xpay-invariant'])).ok).toBe(false);

    // A released reservation frees the id: only a committed claim is final.
    const pending = await second.tryReserve(['0xpay-released']);
    if (!pending.ok) throw new Error(`expected a fresh id to be free, refused: ${pending.key}`);
    await pending.reservation.release();
    expect((await second.tryReserve(['0xpay-released'])).ok).toBe(true);

    // The no-database fallback holds the same guarantee inside one process.
    const memory = new X402ReplayRegistry();
    const claimed = await memory.tryReserve(['0xpay-memory']);
    if (!claimed.ok) throw new Error('expected the memory registry to accept a fresh id');
    await claimed.reservation.commit();
    expect((await memory.tryReserve(['0xpay-memory'])).ok).toBe(false);
  });
});

afterAll(async () => {
  await pool?.end();
});
