/**
 * A4.1e — refresh-token families are shared by every daemon.
 *
 * Rotation and theft detection were process memory: a token issued by one daemon
 * was unknown to the next, so a load-balanced refresh failed, and a replayed
 * token was only caught by the replica that issued it. Rotation is now one
 * conditional UPDATE, so of two daemons presenting the same token exactly one
 * rotates and the other is treated as reuse — which kills the family.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BankAuthService } from '../../src/bank/auth.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;

const pool = durable ? new Pool({ connectionString: url }) : null;

const claims = {
  sub: 'operator:refresh@helios.aic',
  email: 'refresh@helios.aic',
  role: 'sponsoring_admin' as const,
  method: 'password' as const,
};

function daemon(): BankAuthService {
  return new BankAuthService('shared-refresh-suite-secret-0123456789');
}

describe.skipIf(!durable)('A4.1e — refresh-token families are shared by every daemon', () => {
  beforeEach(async () => {
    const path = fileURLToPath(new URL('../../src/db/migrations/013_refresh_tokens.sql', import.meta.url));
    await pool!.query(readFileSync(path, 'utf8'));
    await pool!.query('TRUNCATE refresh_tokens, refresh_token_families');
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('rotates on another daemon a token issued by the first', async () => {
    const alpha = daemon();
    const beta = daemon();
    const issued = await alpha.issueJWTRefreshToken(claims);

    const refreshed = await beta.refreshAccessToken(issued.refreshToken);
    expect(refreshed).not.toBeNull();
    expect(refreshed!.refreshToken).not.toBe(issued.refreshToken);

    // The old token is gone everywhere, the new one works on either daemon.
    expect(await alpha.verifyJWTRefreshToken(issued.refreshToken)).toBeNull();
    expect(await alpha.verifyJWTRefreshToken(refreshed!.refreshToken)).not.toBeNull();
    expect(await alpha.refreshAccessToken(refreshed!.refreshToken)).not.toBeNull();
  });

  it('treats a replayed token as theft and revokes the whole family', async () => {
    const alpha = daemon();
    const beta = daemon();
    const issued = await alpha.issueJWTRefreshToken(claims);
    const refreshed = await beta.refreshAccessToken(issued.refreshToken);

    // Replay the rotated-away token on the first daemon.
    expect(await alpha.refreshAccessToken(issued.refreshToken)).toBeNull();

    // The family is revoked, so the honest successor token is dead on both.
    expect(await alpha.verifyJWTRefreshToken(refreshed!.refreshToken)).toBeNull();
    expect(await beta.refreshAccessToken(refreshed!.refreshToken)).toBeNull();
    const rows = await pool!.query('SELECT revoked FROM refresh_token_families');
    expect(rows.rows.every((row) => row.revoked)).toBe(true);
  });

  it('lets exactly one of two racing daemons rotate the same token', async () => {
    const alpha = daemon();
    const beta = daemon();
    const issued = await alpha.issueJWTRefreshToken(claims);

    const results = await Promise.all([
      alpha.refreshAccessToken(issued.refreshToken),
      beta.refreshAccessToken(issued.refreshToken),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);

    // One of them saw a replay, so the family is revoked either way.
    const families = await alpha.getRefreshTokenFamilies();
    expect(families.some((family) => family.revoked)).toBe(true);
  });

  it('revokes a family from one daemon and the other honours it', async () => {
    const alpha = daemon();
    const beta = daemon();
    const issued = await alpha.issueJWTRefreshToken(claims);
    expect(await beta.verifyJWTRefreshToken(issued.refreshToken)).not.toBeNull();

    expect(await beta.revokeRefreshToken(issued.refreshToken)).toBe(true);
    expect(await alpha.verifyJWTRefreshToken(issued.refreshToken)).toBeNull();
    expect(await alpha.refreshAccessToken(issued.refreshToken)).toBeNull();
  });

  it('purges expired families without touching live ones', async () => {
    const alpha = daemon();
    const live = await alpha.issueJWTRefreshToken(claims);

    await pool!.query(
      "INSERT INTO refresh_token_families (family_id, revoked, created_at) VALUES ('dead-family', FALSE, 0)"
    );
    await pool!.query(
      "INSERT INTO refresh_tokens (jti, user_id, family_id, expires_at) VALUES ('dead-jti', 'u', 'dead-family', 1)"
    );

    const purged = await alpha.expireExpiredRefreshTokens();
    expect(purged).toBe(1);
    expect(await alpha.verifyJWTRefreshToken(live.refreshToken)).not.toBeNull();
  });
});
