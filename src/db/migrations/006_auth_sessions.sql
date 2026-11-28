-- Migration: durable, shared operator sessions
-- A4.1 — the in-process revocation set died with the daemon and was invisible
-- to a second daemon on the same database. Tokens stay self-contained; these
-- rows make issuance and revocation survive a restart and travel between
-- instances. A logout stamps a jti here and every daemon drops it within its
-- refresh interval (5s), while the token check itself stays synchronous.

CREATE TABLE IF NOT EXISTS auth_sessions (
  jti         TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  issued_at   TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions (user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions (expires_at);

COMMENT ON TABLE auth_sessions IS
  'Durable operator sessions. A logout stamps revoked_at, and every daemon sharing the database drops the token on its next refresh, so revocation survives a restart.';

CREATE TABLE IF NOT EXISTS auth_revoked_jtis (
  jti         TEXT PRIMARY KEY,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
