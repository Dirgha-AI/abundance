-- A4.1b — KYB applications that survive a daemon and are reviewable anywhere.
--
-- Screening results are stored with the application so a reviewer sees exactly
-- what was screened against, on whichever replica they review from.

CREATE TABLE IF NOT EXISTS kyb_applications (
  id                    TEXT PRIMARY KEY,
  entity_id             TEXT NOT NULL,
  legal_name            TEXT NOT NULL,
  tax_id                TEXT NOT NULL,
  jurisdiction          TEXT NOT NULL,
  incorporation_date    TEXT NOT NULL,
  sponsoring_member     TEXT NOT NULL,
  wind_down_beneficiary TEXT NOT NULL,
  website               TEXT,
  phone                 TEXT,
  address               TEXT NOT NULL,
  beneficial_owners     JSONB NOT NULL,
  status                TEXT NOT NULL,
  submitted_at          TIMESTAMPTZ NOT NULL,
  reviewed_at           TIMESTAMPTZ,
  reviewed_by           TEXT,
  rejection_reason      TEXT,
  sanctions_screening   JSONB NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL,
  updated_at            TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS kyb_entity_idx ON kyb_applications (entity_id);
CREATE INDEX IF NOT EXISTS kyb_status_idx ON kyb_applications (status);

COMMENT ON TABLE kyb_applications IS
  'KYB applications with their sanctions-screening outcome. Shared by every daemon, so an application submitted on one is reviewable on another and survives a restart.';
