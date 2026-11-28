-- A4.1d — SIWE wallet sign-in challenges shared by every daemon.
--
-- A challenge was a per-process map: the daemon that issued the nonce was the
-- only one that could redeem it, so a load-balanced login failed at random, and
-- a restart lost in-flight challenges. Redemption is DELETE … RETURNING, so two
-- replicas racing one nonce cannot both succeed.

CREATE TABLE IF NOT EXISTS wallet_challenges (
  address_key TEXT PRIMARY KEY,
  address     TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  message     TEXT NOT NULL,
  expires_at  BIGINT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS wallet_challenges_expiry_idx ON wallet_challenges (expires_at);

COMMENT ON TABLE wallet_challenges IS
  'Single-use SIWE sign-in nonces shared by every daemon. Redemption is DELETE … RETURNING, so two replicas racing one nonce cannot both succeed.';
