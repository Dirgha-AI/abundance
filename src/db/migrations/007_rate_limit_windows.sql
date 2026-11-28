-- Migration: shared rate-limit windows
-- A4.2 — the counter lived in process memory, so N replicas meant N times the
-- limit and a restart forgot every block. One row per identifier; the row is
-- locked FOR UPDATE for the read-decide-write in src/db/rate-limit-store.ts.

CREATE TABLE IF NOT EXISTS rate_limit_windows (
  identifier    TEXT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0,
  window_start  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  blocked_until TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Sweep expired windows: rows are only useful until the block or window ends.
CREATE INDEX IF NOT EXISTS rate_limit_windows_updated_at_idx
  ON rate_limit_windows (updated_at);
