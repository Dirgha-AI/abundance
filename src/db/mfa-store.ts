import { Pool } from 'pg';
import { getPool } from './pool.js';

/**
 * A4.1c — MFA state that every daemon agrees on.
 *
 * Passkey/TOTP enrollment, its pending half (the ten minutes between scanning
 * the QR code and the first valid code) and the one-time login challenges were
 * process memory: enrolling on one daemon left another unable to verify, a login
 * challenge issued by one was unknown to the next, and a restart wiped both.
 * Three tables now hold them, read on every call so there is no mirror to go
 * stale, with the local maps kept as the no-database fallback.
 *
 * Two updates are atomic because two daemons can race them: a recovery code is
 * removed in the same statement that matches it, and a TOTP time step is only
 * accepted if it is newer than the recorded one, so a replayed code fails on the
 * second daemon instead of passing on both.
 */

export interface StoredMFAEnrollment {
  userId: string;
  secret: string;
  enrolledAt: string;
  recoveryCodes: string[];
  lastAcceptedTimeStep?: number;
}

export interface StoredPendingEnrollment {
  enrollment: StoredMFAEnrollment;
  expiresAt: number;
}

export interface StoredMFAChallenge {
  id: string;
  userId: string;
  entityId?: string;
  expiresAt: number;
  attempts: number;
}

const DDL = `
CREATE TABLE IF NOT EXISTS mfa_enrollments (
  user_id           TEXT PRIMARY KEY,
  secret            TEXT NOT NULL,
  enrolled_at       TIMESTAMPTZ NOT NULL,
  recovery_codes    JSONB NOT NULL,
  last_time_step    BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mfa_pending_enrollments (
  user_id        TEXT PRIMARY KEY,
  secret         TEXT NOT NULL,
  enrolled_at    TIMESTAMPTZ NOT NULL,
  recovery_codes JSONB NOT NULL,
  expires_at     BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS mfa_challenges (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  entity_id  TEXT,
  expires_at BIGINT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS mfa_challenges_user_idx ON mfa_challenges (user_id);
CREATE INDEX IF NOT EXISTS mfa_challenges_expiry_idx ON mfa_challenges (expires_at);

COMMENT ON TABLE mfa_enrollments IS
  'Confirmed MFA enrollments, shared by every daemon, so a passkey or TOTP secret enrolled on one replica verifies on another. Recovery codes are removed atomically on use.';
COMMENT ON TABLE mfa_pending_enrollments IS
  'The ten-minute window between presenting a TOTP secret and confirming it. Shared so a confirmation can reach a different replica than the one that began it.';
COMMENT ON TABLE mfa_challenges IS
  'One-time MFA login challenges. Shared so the challenge issued during password login is redeemable on any replica, and deleted on success.';
`;

interface EnrollmentRow {
  user_id: string;
  secret: string;
  enrolled_at: Date;
  recovery_codes: string[];
  last_time_step: string | null;
}

interface PendingRow {
  user_id: string;
  secret: string;
  enrolled_at: Date;
  recovery_codes: string[];
  expires_at: string;
}

interface ChallengeRow {
  id: string;
  user_id: string;
  entity_id: string | null;
  expires_at: string;
  attempts: number;
}

function databaseUrl(url?: string): string | undefined {
  return url ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
}

export class MFAStore {
  private readonly pool: Pool | null;
  private readonly enrollments = new Map<string, StoredMFAEnrollment>();
  private readonly pending = new Map<string, StoredPendingEnrollment>();
  private readonly challenges = new Map<string, StoredMFAChallenge>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = databaseUrl(url);
    this.pool = resolved ? getPool(resolved) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  // ---- confirmed enrollments -------------------------------------------

  async getEnrollment(userId: string): Promise<StoredMFAEnrollment | null> {
    if (!this.pool) return this.enrollments.get(userId) ?? null;
    await this.ensure();
    const result = await this.pool.query<EnrollmentRow>(
      'SELECT * FROM mfa_enrollments WHERE user_id = $1',
      [userId]
    );
    const row = result.rows[0];
    return row ? fromEnrollmentRow(row) : null;
  }

  async putEnrollment(enrollment: StoredMFAEnrollment): Promise<void> {
    if (!this.pool) {
      this.enrollments.set(enrollment.userId, enrollment);
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO mfa_enrollments
         (user_id, secret, enrolled_at, recovery_codes, last_time_step, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         secret = EXCLUDED.secret,
         enrolled_at = EXCLUDED.enrolled_at,
         recovery_codes = EXCLUDED.recovery_codes,
         last_time_step = EXCLUDED.last_time_step,
         updated_at = NOW()`,
      [
        enrollment.userId,
        enrollment.secret,
        enrollment.enrolledAt,
        JSON.stringify(enrollment.recoveryCodes),
        enrollment.lastAcceptedTimeStep ?? null,
      ]
    );
  }

  /**
   * Remove a recovery code and say whether this call removed it. One statement,
   * so two daemons presenting the same code cannot both succeed.
   */
  async consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
    if (!this.pool) {
      const enrollment = this.enrollments.get(userId);
      if (!enrollment) return false;
      const index = enrollment.recoveryCodes.indexOf(code);
      if (index === -1) return false;
      enrollment.recoveryCodes.splice(index, 1);
      return true;
    }
    await this.ensure();
    const result = await this.pool.query(
      `UPDATE mfa_enrollments
          SET recovery_codes = recovery_codes - (
                SELECT (ordinality - 1)::int
                  FROM jsonb_array_elements_text(recovery_codes) WITH ORDINALITY AS t(value, ordinality)
                 WHERE value = $2
                 LIMIT 1
              ),
              updated_at = NOW()
        WHERE user_id = $1
          AND recovery_codes @> to_jsonb($2::text)
        RETURNING user_id`,
      [userId, code]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Record that a TOTP time step was accepted. Returns false when a step at or
   * after this one was already accepted, which is what stops a replay on a
   * second daemon.
   */
  async recordAcceptedStep(userId: string, step: number): Promise<boolean> {
    if (!this.pool) {
      const enrollment = this.enrollments.get(userId);
      if (!enrollment) return false;
      if (step <= (enrollment.lastAcceptedTimeStep ?? -1)) return false;
      enrollment.lastAcceptedTimeStep = step;
      return true;
    }
    await this.ensure();
    const result = await this.pool.query(
      `UPDATE mfa_enrollments
          SET last_time_step = $2, updated_at = NOW()
        WHERE user_id = $1
          AND (last_time_step IS NULL OR last_time_step < $2)
        RETURNING user_id`,
      [userId, step]
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ---- pending enrollments ---------------------------------------------

  async getPending(userId: string): Promise<StoredPendingEnrollment | null> {
    if (!this.pool) {
      const pending = this.pending.get(userId);
      if (!pending) return null;
      if (Date.now() >= pending.expiresAt) {
        this.pending.delete(userId);
        return null;
      }
      return pending;
    }
    await this.ensure();
    const result = await this.pool.query<PendingRow>(
      'SELECT * FROM mfa_pending_enrollments WHERE user_id = $1 AND expires_at > $2',
      [userId, Date.now()]
    );
    const row = result.rows[0];
    if (!row) {
      await this.pool.query('DELETE FROM mfa_pending_enrollments WHERE user_id = $1 AND expires_at <= $2', [
        userId,
        Date.now(),
      ]);
      return null;
    }
    return fromPendingRow(row);
  }

  async putPending(pending: StoredPendingEnrollment): Promise<void> {
    if (!this.pool) {
      this.pending.set(pending.enrollment.userId, pending);
      return;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO mfa_pending_enrollments (user_id, secret, enrolled_at, recovery_codes, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (user_id) DO UPDATE SET
         secret = EXCLUDED.secret,
         enrolled_at = EXCLUDED.enrolled_at,
         recovery_codes = EXCLUDED.recovery_codes,
         expires_at = EXCLUDED.expires_at`,
      [
        pending.enrollment.userId,
        pending.enrollment.secret,
        pending.enrollment.enrolledAt,
        JSON.stringify(pending.enrollment.recoveryCodes),
        pending.expiresAt,
      ]
    );
  }

  async deletePending(userId: string): Promise<void> {
    if (!this.pool) {
      this.pending.delete(userId);
      return;
    }
    await this.ensure();
    await this.pool.query('DELETE FROM mfa_pending_enrollments WHERE user_id = $1', [userId]);
  }

  // ---- login challenges ------------------------------------------------

  async createChallenge(challenge: StoredMFAChallenge, cap = 10_000): Promise<void> {
    if (!this.pool) {
      for (const [id, existing] of this.challenges) {
        if (Date.now() >= existing.expiresAt) this.challenges.delete(id);
      }
      if (this.challenges.size >= cap) {
        throw new Error('MFA login service is busy. Please try again shortly.');
      }
      for (const [id, existing] of this.challenges) {
        if (existing.userId === challenge.userId) this.challenges.delete(id);
      }
      this.challenges.set(challenge.id, challenge);
      return;
    }
    await this.ensure();
    await this.pool.query('DELETE FROM mfa_challenges WHERE expires_at <= $1', [Date.now()]);
    const count = await this.pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM mfa_challenges');
    if (Number(count.rows[0]?.n ?? 0) >= cap) {
      throw new Error('MFA login service is busy. Please try again shortly.');
    }
    await this.pool.query('DELETE FROM mfa_challenges WHERE user_id = $1', [challenge.userId]);
    await this.pool.query(
      `INSERT INTO mfa_challenges (id, user_id, entity_id, expires_at, attempts)
       VALUES ($1,$2,$3,$4,$5)`,
      [challenge.id, challenge.userId, challenge.entityId ?? null, challenge.expiresAt, challenge.attempts]
    );
  }

  async getChallenge(id: string): Promise<StoredMFAChallenge | null> {
    if (!this.pool) {
      const challenge = this.challenges.get(id);
      if (!challenge) return null;
      if (Date.now() >= challenge.expiresAt) {
        this.challenges.delete(id);
        return null;
      }
      return challenge;
    }
    await this.ensure();
    const result = await this.pool.query<ChallengeRow>(
      'SELECT * FROM mfa_challenges WHERE id = $1 AND expires_at > $2',
      [id, Date.now()]
    );
    const row = result.rows[0];
    return row ? fromChallengeRow(row) : null;
  }

  /** Count a wrong code. Returns the new attempt count, or 0 when the row is gone. */
  async recordFailedAttempt(id: string): Promise<number> {
    if (!this.pool) {
      const challenge = this.challenges.get(id);
      if (!challenge) return 0;
      challenge.attempts += 1;
      return challenge.attempts;
    }
    await this.ensure();
    const result = await this.pool.query<{ attempts: number }>(
      'UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts',
      [id]
    );
    return result.rows[0]?.attempts ?? 0;
  }

  async deleteChallenge(id: string): Promise<void> {
    if (!this.pool) {
      this.challenges.delete(id);
      return;
    }
    await this.ensure();
    await this.pool.query('DELETE FROM mfa_challenges WHERE id = $1', [id]);
  }
}

function fromEnrollmentRow(row: EnrollmentRow): StoredMFAEnrollment {
  return {
    userId: row.user_id,
    secret: row.secret,
    enrolledAt: row.enrolled_at.toISOString(),
    recoveryCodes: row.recovery_codes,
    lastAcceptedTimeStep: row.last_time_step === null ? undefined : Number(row.last_time_step),
  };
}

function fromPendingRow(row: PendingRow): StoredPendingEnrollment {
  return {
    enrollment: {
      userId: row.user_id,
      secret: row.secret,
      enrolledAt: row.enrolled_at.toISOString(),
      recoveryCodes: row.recovery_codes,
    },
    expiresAt: Number(row.expires_at),
  };
}

function fromChallengeRow(row: ChallengeRow): StoredMFAChallenge {
  return {
    id: row.id,
    userId: row.user_id,
    entityId: row.entity_id ?? undefined,
    expiresAt: Number(row.expires_at),
    attempts: row.attempts,
  };
}
