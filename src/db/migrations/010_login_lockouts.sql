-- A4.2b — one lockout every daemon agrees on.
--
-- The failed-password count used to be a per-process map, so five wrong
-- passwords locked only the replica that saw them and a restart cleared the
-- count. One row per email; the count is bumped in a single UPSERT so two
-- replicas guessing at once cannot both read the old value.

CREATE TABLE IF NOT EXISTS login_lockouts (
  email        TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE login_lockouts IS
  'Per-account failed-password count and lockout, shared by every daemon. Incremented in one UPSERT so a lockout cannot be dodged by hitting another replica.';
