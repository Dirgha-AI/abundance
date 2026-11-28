import { Pool } from 'pg';
import type { APIKey, KYBApplication, KYBStatus } from '../compliance/types.js';

/**
 * A4.1b — credentials and onboarding records that outlive one daemon.
 *
 * API keys and KYB applications used to be per-process `Map`s: a key minted on
 * daemon A was unknown on daemon B, and an application submitted before a
 * restart came back as "not found". Both now live in PostgreSQL when
 * `DATABASE_URL` is set, one row per record, read on every call so there is no
 * mirror to go stale. Without a database the same interface runs over an
 * in-process map — correct for one process, `durable` says which one is in play.
 */

const KEY_DDL = `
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
`;

const KYB_DDL = `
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
`;

interface KeyRow {
  key_hash: string;
  id: string;
  name: string;
  key_prefix: string;
  entity_id: string;
  scopes: string[];
  rate_limit_config: APIKey['rateLimitConfig'] | null;
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  active: boolean;
}

interface KybRow {
  id: string;
  entity_id: string;
  legal_name: string;
  tax_id: string;
  jurisdiction: string;
  incorporation_date: string;
  sponsoring_member: string;
  wind_down_beneficiary: string;
  website: string | null;
  phone: string | null;
  address: string;
  beneficial_owners: KYBApplication['beneficialOwners'];
  status: KYBStatus;
  submitted_at: Date;
  reviewed_at: Date | null;
  reviewed_by: string | null;
  rejection_reason: string | null;
  sanctions_screening: KYBApplication['sanctionsScreening'];
  created_at: Date;
  updated_at: Date;
}

function databaseUrl(explicit?: string): string | undefined {
  return explicit ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
}

export class APIKeyStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, APIKey>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = databaseUrl(url);
    this.pool = resolved ? new Pool({ connectionString: resolved }) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(KEY_DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  async create(apiKey: APIKey): Promise<APIKey> {
    if (!this.pool) {
      this.local.set(apiKey.keyHash, apiKey);
      return apiKey;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO api_keys
         (key_hash, id, name, key_prefix, entity_id, scopes, rate_limit_config,
          created_at, expires_at, last_used_at, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        apiKey.keyHash,
        apiKey.id,
        apiKey.name,
        apiKey.keyPrefix,
        apiKey.entityId,
        JSON.stringify(apiKey.scopes),
        apiKey.rateLimitConfig ? JSON.stringify(apiKey.rateLimitConfig) : null,
        apiKey.createdAt,
        apiKey.expiresAt ?? null,
        apiKey.lastUsedAt ?? null,
        apiKey.active,
      ]
    );
    return apiKey;
  }

  /** Look up an active, unexpired key by its hash. Stamps `last_used_at`. */
  async findActiveByHash(keyHash: string): Promise<APIKey | null> {
    if (!this.pool) {
      const apiKey = this.local.get(keyHash);
      if (!apiKey || !apiKey.active) return null;
      if (apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date()) return null;
      apiKey.lastUsedAt = new Date().toISOString();
      return apiKey;
    }
    await this.ensure();
    const usedAt = new Date();
    const result = await this.pool.query<KeyRow>(
      `UPDATE api_keys SET last_used_at = $2
        WHERE key_hash = $1 AND active = TRUE
          AND (expires_at IS NULL OR expires_at > NOW())
        RETURNING *`,
      [keyHash, usedAt]
    );
    const row = result.rows[0];
    return row ? fromKeyRow(row) : null;
  }

  /** Find a key by its visible prefix, including revoked rows. */
  async findByPrefix(keyPrefix: string): Promise<APIKey | null> {
    if (!this.pool) {
      for (const apiKey of this.local.values()) {
        if (apiKey.keyPrefix === keyPrefix) return apiKey;
      }
      return null;
    }
    await this.ensure();
    const result = await this.pool.query<KeyRow>(
      'SELECT * FROM api_keys WHERE key_prefix = $1',
      [keyPrefix]
    );
    const row = result.rows[0];
    return row ? fromKeyRow(row) : null;
  }

  /** Mark a key revoked. Returns false when the prefix is unknown. */
  async revoke(keyPrefix: string): Promise<boolean> {
    if (!this.pool) {
      const apiKey = await this.findByPrefix(keyPrefix);
      if (!apiKey) return false;
      apiKey.active = false;
      this.local.delete(apiKey.keyHash);
      return true;
    }
    await this.ensure();
    const result = await this.pool.query(
      'UPDATE api_keys SET active = FALSE WHERE key_prefix = $1 AND active = TRUE',
      [keyPrefix]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async listByEntity(entityId: string): Promise<APIKey[]> {
    if (!this.pool) {
      return [...this.local.values()].filter((k) => k.entityId === entityId);
    }
    await this.ensure();
    const result = await this.pool.query<KeyRow>(
      'SELECT * FROM api_keys WHERE entity_id = $1 AND active = TRUE ORDER BY created_at',
      [entityId]
    );
    return result.rows.map(fromKeyRow);
  }

  async activeCount(): Promise<number> {
    if (!this.pool) {
      return [...this.local.values()].filter((k) => k.active).length;
    }
    await this.ensure();
    const result = await this.pool.query<{ n: string }>(
      'SELECT COUNT(*)::text AS n FROM api_keys WHERE active = TRUE'
    );
    return Number(result.rows[0]?.n ?? 0);
  }
}

export class KYBStore {
  private readonly pool: Pool | null;
  private readonly local = new Map<string, KYBApplication>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = databaseUrl(url);
    this.pool = resolved ? new Pool({ connectionString: resolved }) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(KYB_DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  async save(application: KYBApplication): Promise<KYBApplication> {
    if (!this.pool) {
      this.local.set(application.id, application);
      return application;
    }
    await this.ensure();
    await this.pool.query(
      `INSERT INTO kyb_applications
         (id, entity_id, legal_name, tax_id, jurisdiction, incorporation_date,
          sponsoring_member, wind_down_beneficiary, website, phone, address,
          beneficial_owners, status, submitted_at, reviewed_at, reviewed_by,
          rejection_reason, sanctions_screening, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         reviewed_at = EXCLUDED.reviewed_at,
         reviewed_by = EXCLUDED.reviewed_by,
         rejection_reason = EXCLUDED.rejection_reason,
         updated_at = EXCLUDED.updated_at`,
      [
        application.id,
        application.entityId,
        application.legalName,
        application.taxId,
        application.incorporationJurisdiction,
        application.incorporationDate,
        application.sponsoringMember,
        application.windDownBeneficiary,
        application.website ?? null,
        application.phone ?? null,
        application.address,
        JSON.stringify(application.beneficialOwners),
        application.status,
        application.submittedAt,
        application.reviewedAt ?? null,
        application.reviewedBy ?? null,
        application.rejectionReason ?? null,
        JSON.stringify(application.sanctionsScreening),
        application.createdAt,
        application.updatedAt,
      ]
    );
    return application;
  }

  async findById(id: string): Promise<KYBApplication | null> {
    if (!this.pool) return this.local.get(id) ?? null;
    await this.ensure();
    const result = await this.pool.query<KybRow>(
      'SELECT * FROM kyb_applications WHERE id = $1',
      [id]
    );
    const row = result.rows[0];
    return row ? fromKybRow(row) : null;
  }

  async findByEntity(entityId: string): Promise<KYBApplication | null> {
    if (!this.pool) {
      for (const application of this.local.values()) {
        if (application.entityId === entityId) return application;
      }
      return null;
    }
    await this.ensure();
    const result = await this.pool.query<KybRow>(
      'SELECT * FROM kyb_applications WHERE entity_id = $1 ORDER BY submitted_at DESC LIMIT 1',
      [entityId]
    );
    const row = result.rows[0];
    return row ? fromKybRow(row) : null;
  }

  async list(status?: KYBStatus): Promise<KYBApplication[]> {
    if (!this.pool) {
      const all = [...this.local.values()];
      return (status ? all.filter((a) => a.status === status) : all).sort((a, b) =>
        b.submittedAt.localeCompare(a.submittedAt)
      );
    }
    await this.ensure();
    const result = status
      ? await this.pool.query<KybRow>(
          'SELECT * FROM kyb_applications WHERE status = $1 ORDER BY submitted_at DESC',
          [status]
        )
      : await this.pool.query<KybRow>(
          'SELECT * FROM kyb_applications ORDER BY submitted_at DESC'
        );
    return result.rows.map(fromKybRow);
  }
}

function iso(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

function fromKeyRow(row: KeyRow): APIKey {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.key_prefix,
    keyHash: row.key_hash,
    entityId: row.entity_id,
    scopes: row.scopes,
    rateLimitConfig: row.rate_limit_config ?? undefined,
    createdAt: iso(row.created_at)!,
    expiresAt: iso(row.expires_at),
    lastUsedAt: iso(row.last_used_at),
    active: row.active,
  };
}

function fromKybRow(row: KybRow): KYBApplication {
  return {
    id: row.id,
    entityId: row.entity_id,
    legalName: row.legal_name,
    taxId: row.tax_id,
    incorporationJurisdiction: row.jurisdiction,
    incorporationDate: row.incorporation_date,
    sponsoringMember: row.sponsoring_member,
    windDownBeneficiary: row.wind_down_beneficiary,
    website: row.website ?? undefined,
    phone: row.phone ?? undefined,
    address: row.address,
    beneficialOwners: row.beneficial_owners,
    status: row.status,
    submittedAt: iso(row.submitted_at)!,
    reviewedAt: iso(row.reviewed_at),
    reviewedBy: row.reviewed_by ?? undefined,
    rejectionReason: row.rejection_reason ?? undefined,
    sanctionsScreening: row.sanctions_screening,
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}
