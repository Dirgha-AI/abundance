-- A4.1c — MFA enrollment and login challenges shared by every daemon.
--
-- Enrollment, the ten-minute pending window and the one-time login challenge
-- were process memory, so enrolling on one replica left another unable to
-- verify and a restart wiped both. Recovery codes are removed in the same
-- statement that matches them, and a TOTP time step is only accepted if it is
-- newer than the recorded one, so a replayed code fails on the second daemon.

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
