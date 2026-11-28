-- A4.1e — refresh-token families shared by every daemon.
--
-- Rotation and theft detection were process memory: a refresh token issued by
-- one daemon was unknown to the next, and a replayed token was only caught on
-- the replica that issued it. Rotation is a conditional UPDATE, so of two
-- daemons presenting the same token exactly one rotates and the other is
-- treated as reuse and revokes the family.

CREATE TABLE IF NOT EXISTS refresh_token_families (
  family_id  TEXT PRIMARY KEY,
  revoked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  jti        TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  family_id  TEXT NOT NULL REFERENCES refresh_token_families (family_id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  revoked    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_expiry_idx ON refresh_tokens (expires_at);

COMMENT ON TABLE refresh_token_families IS
  'Refresh-token families, shared by every daemon. Revoking a family revokes every token in it on every replica, which is how a detected reuse kills the session chain.';
COMMENT ON TABLE refresh_tokens IS
  'One row per refresh token. Rotation is a conditional UPDATE, so of two daemons presenting the same token exactly one rotates and the other is treated as reuse.';
