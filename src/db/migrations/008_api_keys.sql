-- A4.1b — API keys that every daemon can validate.
--
-- The plaintext key is never stored, only its SHA-256. Validation is a lookup by
-- that hash, so a key minted by one replica authenticates on another, and a
-- revoked key stays revoked across a restart.

CREATE TABLE IF NOT EXISTS api_keys (
  key_hash          TEXT PRIMARY KEY,
  id                TEXT NOT NULL,
  name              TEXT NOT NULL,
  key_prefix        TEXT NOT NULL,
  entity_id         TEXT NOT NULL,
  scopes            JSONB NOT NULL,
  rate_limit_config JSONB,
  created_at        TIMESTAMPTZ NOT NULL,
  expires_at        TIMESTAMPTZ,
  last_used_at      TIMESTAMPTZ,
  active            BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE UNIQUE INDEX IF NOT EXISTS api_keys_prefix_idx ON api_keys (key_prefix);
CREATE INDEX IF NOT EXISTS api_keys_entity_idx ON api_keys (entity_id);

COMMENT ON TABLE api_keys IS
  'Hashed API keys shared by every daemon. The plaintext is never stored; validation looks up the SHA-256 of the presented key, so a key minted by one replica authenticates on another.';
