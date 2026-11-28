/**
 * S5 — AP2 mandates, kept where every daemon can see them.
 *
 * A mandate is evidence, so it outlives the request that carried it: the row
 * holds the signed artifact, its fingerprint and when it was consumed. Two
 * updates are atomic because two daemons can race them — `(issuer, nonce)` is
 * unique, so the same nonce cannot be registered twice under two mandates, and
 * `consume` is a conditional UPDATE, so one mandate authorises one payment even
 * when two replicas settle at once.
 *
 * Without a database the store keeps a process-local map, like the other stores
 * in this repository, so the single-daemon path and its tests still work.
 */

import { Pool } from 'pg';
import { getPool } from './pool.js';
import type { Ap2Mandate } from '../payments/ap2-mandate.js';

export interface StoredMandate {
  mandate: Ap2Mandate;
  fingerprint: string;
  signature?: string;
  consumedAt?: string;
  consumedByPaymentId?: string;
  createdAt: string;
}

const DDL = `
CREATE TABLE IF NOT EXISTS ap2_mandates (
  mandate_id            TEXT PRIMARY KEY,
  entity_id             TEXT NOT NULL,
  issuer                TEXT NOT NULL,
  agent_id              TEXT NOT NULL,
  subject               TEXT NOT NULL,
  payee                 TEXT NOT NULL,
  asset                 TEXT NOT NULL,
  chain_id              BIGINT NOT NULL,
  max_amount_micro      BIGINT NOT NULL,
  escrow                TEXT NOT NULL,
  purpose               TEXT NOT NULL,
  issued_at             BIGINT NOT NULL,
  expires_at            BIGINT NOT NULL,
  nonce                 TEXT NOT NULL,
  fingerprint           TEXT NOT NULL,
  signature             TEXT,
  consumed_at           TIMESTAMPTZ,
  consumed_by_payment_id TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (issuer, nonce)
);
CREATE INDEX IF NOT EXISTS ap2_mandates_entity_idx ON ap2_mandates (entity_id, expires_at);

COMMENT ON TABLE ap2_mandates IS
  'Signed AP2 mandates: the principal''s stated intent (payee, ceiling, expiry, purpose) behind a payment. (issuer, nonce) is unique so a nonce cannot be registered twice; consume is a conditional UPDATE so one mandate authorises one payment across daemons.';
`;

interface MandateRow {
  mandate_id: string;
  entity_id: string;
  issuer: string;
  agent_id: string;
  subject: string;
  payee: string;
  asset: string;
  chain_id: string;
  max_amount_micro: string;
  escrow: string;
  purpose: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
  fingerprint: string;
  signature: string | null;
  consumed_at: Date | null;
  consumed_by_payment_id: string | null;
  created_at: Date;
}

function databaseUrl(url?: string): string | undefined {
  return url ?? process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
}

function fromRow(row: MandateRow): StoredMandate {
  return {
    mandate: {
      version: 'ap2/0.2',
      mandateId: row.mandate_id,
      entityId: row.entity_id,
      issuer: row.issuer as `0x${string}`,
      agentId: row.agent_id,
      subject: row.subject as `0x${string}`,
      payee: row.payee as `0x${string}`,
      asset: row.asset,
      chainId: Number(row.chain_id),
      maxAmountMicro: Number(row.max_amount_micro),
      escrow: row.escrow as `0x${string}`,
      purpose: row.purpose,
      issuedAt: Number(row.issued_at),
      expiresAt: Number(row.expires_at),
      nonce: row.nonce as `0x${string}`,
    },
    fingerprint: row.fingerprint,
    signature: row.signature ?? undefined,
    consumedAt: row.consumed_at?.toISOString(),
    consumedByPaymentId: row.consumed_by_payment_id ?? undefined,
    createdAt: row.created_at.toISOString(),
  };
}

export class MandateStore {
  private readonly pool: Pool | null;
  private readonly mandated = new Map<string, StoredMandate>();
  private readonly nonces = new Map<string, string>();
  private ready?: Promise<void>;

  constructor(url?: string) {
    const resolved = databaseUrl(url);
    this.pool = resolved ? getPool(resolved) : null;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  private ensure(): Promise<void> {
    if (!this.pool) return Promise.resolve();
    this.ready ??= this.pool.query(DDL).then(() => undefined).catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  /**
   * Register a mandate. Returns `false` when the same mandate is already on
   * record with the same fingerprint (idempotent replay of a submission), and
   * throws when the id or the `(issuer, nonce)` pair is already taken by a
   * different mandate — that is a replay or an id collision, not a retry.
   */
  async remember(input: { mandate: Ap2Mandate; fingerprint: string; signature?: string }): Promise<boolean> {
    const { mandate, fingerprint, signature } = input;
    if (!this.pool) {
      const existing = this.mandated.get(mandate.mandateId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new Error(`AP2 mandate ${mandate.mandateId} is already registered with different content`);
        }
        return false;
      }
      const nonceKey = `${mandate.issuer.toLowerCase()}:${mandate.nonce.toLowerCase()}`;
      const owner = this.nonces.get(nonceKey);
      if (owner && owner !== mandate.mandateId) {
        throw new Error(`AP2 mandate nonce ${mandate.nonce} is already used by mandate ${owner}`);
      }
      this.nonces.set(nonceKey, mandate.mandateId);
      this.mandated.set(mandate.mandateId, {
        mandate,
        fingerprint,
        signature,
        createdAt: new Date().toISOString(),
      });
      return true;
    }

    await this.ensure();
    const result = await this.pool.query(
      `INSERT INTO ap2_mandates
         (mandate_id, entity_id, issuer, agent_id, subject, payee, asset, chain_id,
          max_amount_micro, escrow, purpose, issued_at, expires_at, nonce, fingerprint, signature)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT DO NOTHING
       RETURNING mandate_id`,
      [
        mandate.mandateId,
        mandate.entityId,
        mandate.issuer,
        mandate.agentId,
        mandate.subject,
        mandate.payee,
        mandate.asset,
        mandate.chainId,
        mandate.maxAmountMicro,
        mandate.escrow,
        mandate.purpose,
        mandate.issuedAt,
        mandate.expiresAt,
        mandate.nonce,
        fingerprint,
        signature ?? null,
      ]
    );
    if ((result.rowCount ?? 0) > 0) return true;

    // Nothing was inserted: either this exact mandate is on record (a retry) or
    // one of the two unique keys belongs to a different mandate.
    const existing = await this.get(mandate.mandateId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(`AP2 mandate ${mandate.mandateId} is already registered with different content`);
      }
      return false;
    }
    throw new Error(`AP2 mandate nonce ${mandate.nonce} is already used by another mandate`);
  }

  async get(mandateId: string): Promise<StoredMandate | null> {
    if (!this.pool) return this.mandated.get(mandateId) ?? null;
    await this.ensure();
    const result = await this.pool.query<MandateRow>('SELECT * FROM ap2_mandates WHERE mandate_id = $1', [
      mandateId,
    ]);
    const row = result.rows[0];
    return row ? fromRow(row) : null;
  }

  /**
   * Mark the mandate consumed by one payment. True for exactly one caller, so
   * two daemons settling the same mandate cannot both be authorised by it.
   */
  async consume(mandateId: string, paymentId: string): Promise<boolean> {
    if (!this.pool) {
      const stored = this.mandated.get(mandateId);
      if (!stored || stored.consumedAt) return false;
      stored.consumedAt = new Date().toISOString();
      stored.consumedByPaymentId = paymentId;
      return true;
    }
    await this.ensure();
    const result = await this.pool.query(
      `UPDATE ap2_mandates
          SET consumed_at = NOW(), consumed_by_payment_id = $2
        WHERE mandate_id = $1
          AND consumed_at IS NULL
        RETURNING mandate_id`,
      [mandateId, paymentId]
    );
    return (result.rowCount ?? 0) > 0;
  }
}
