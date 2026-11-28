-- A4.1c — OIDC authorization state shared by every daemon.
--
-- The state (with its nonce and PKCE verifier) was a per-process map: the daemon
-- that started the flow was the only one that could finish it, so a
-- load-balanced SSO login failed at random and a restart mid-redirect stranded
-- the user. Redemption is DELETE … RETURNING, so two callbacks racing one state
-- cannot both exchange the code.

CREATE TABLE IF NOT EXISTS oidc_states (
  state         TEXT PRIMARY KEY,
  nonce         TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_to   TEXT NOT NULL,
  provider      TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS oidc_states_expiry_idx ON oidc_states (expires_at);

COMMENT ON TABLE oidc_states IS
  'Single-use OIDC authorization state shared by every daemon. Redemption is DELETE … RETURNING, so two replicas racing one callback cannot both exchange the code.';
