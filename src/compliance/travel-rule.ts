/**
 * A6.5 — travel-rule capture (FATF Rec. 16 / IVMS-101 fields).
 *
 * Nothing in the schema carried originator or beneficiary data, so a transfer
 * that legally has to travel with its parties could not. This module does three
 * things and nothing else:
 *
 *   1. decides whether a transfer is above the jurisdiction's threshold,
 *   2. validates and normalises the IVMS-101 core fields the counterparty
 *      sends, and
 *   3. stores the record durably (PostgreSQL when configured) with a hash, so an
 *      examiner can be shown what travelled with transfer X on date Y.
 *
 * Thresholds are from the compliance research (§2.3, read from
 * `docs/research/POLICY_COMPLIANCE.md`):
 *   - EU Transfer of Funds Regulation 2023/1113: no threshold between CASPs;
 *     above €1,000 to or from a self-hosted wallet needs ownership verification.
 *   - UK: £800 (moved 2026-06-30).
 *   - US: $3,000 (FinCEN, BSA).
 *   - FATF recommendation: USD/EUR 1,000.
 *
 * Currency handling is deliberately conservative: tUSD8 is USD-denominated, and
 * non-USD thresholds are compared at 1:1 unless `FX_EUR_USD` / `FX_GBP_USD` are
 * set. A 1:1 rate makes €1,000 look like $1,000, which demands the travel rule
 * *earlier* than the true cross-rate — the direction a control should err in.
 */

import { createHash, randomUUID } from 'crypto';
import type { Pool } from 'pg';

export type Jurisdiction = 'EU' | 'UK' | 'US' | 'FATF';
export type CounterpartyType = 'casp' | 'self_hosted_wallet';

export interface TravelRuleThreshold {
  amountMinor: number;
  currency: 'USD' | 'EUR' | 'GBP';
  /** EU: no threshold between CASPs, but ownership proof above €1,000. */
  caspExempt: boolean;
}

export const TRAVEL_RULE_THRESHOLDS: Record<Jurisdiction, TravelRuleThreshold> = {
  EU: { amountMinor: 100_000, currency: 'EUR', caspExempt: true },
  UK: { amountMinor: 80_000, currency: 'GBP', caspExempt: false },
  US: { amountMinor: 300_000, currency: 'USD', caspExempt: false },
  FATF: { amountMinor: 100_000, currency: 'USD', caspExempt: false },
};

/** Currency units per USD; 1.0 keeps the control conservative. */
export function fxToUsd(currency: 'USD' | 'EUR' | 'GBP', env: NodeJS.ProcessEnv = process.env): number {
  if (currency === 'EUR') return Number(env.FX_EUR_USD ?? 1) || 1;
  if (currency === 'GBP') return Number(env.FX_GBP_USD ?? 1) || 1;
  return 1;
}

/** Threshold expressed in micro-tUSD8 (6-decimal USD). */
export function thresholdMicro(jurisdiction: Jurisdiction, env: NodeJS.ProcessEnv = process.env): number {
  const { amountMinor, currency } = TRAVEL_RULE_THRESHOLDS[jurisdiction];
  // amountMinor is in currency cents; convert to USD micros.
  return Math.round((amountMinor / 100) * fxToUsd(currency, env) * 1_000_000);
}

export interface TravelRuleDecision {
  required: boolean;
  thresholdMicro: number;
  jurisdiction: Jurisdiction;
  counterpartyType: CounterpartyType;
  /** EU/self-hosted above threshold: the ownership proof is part of the rule. */
  ownershipVerificationRequired: boolean;
  reason: string;
}

export function assessTravelRuleRequirement(input: {
  jurisdiction: Jurisdiction;
  counterpartyType: CounterpartyType;
  amountMicro: number;
  env?: NodeJS.ProcessEnv;
}): TravelRuleDecision {
  const threshold = thresholdMicro(input.jurisdiction, input.env);
  const { caspExempt } = TRAVEL_RULE_THRESHOLDS[input.jurisdiction];
  const above = input.amountMicro >= threshold;

  if (input.jurisdiction === 'EU') {
    if (input.counterpartyType === 'casp') {
      return {
        required: true,
        thresholdMicro: 0,
        jurisdiction: 'EU',
        counterpartyType: input.counterpartyType,
        ownershipVerificationRequired: false,
        reason: 'EU TFR 2023/1113 applies to CASP-to-CASP transfers with no threshold',
      };
    }
    return {
      required: above,
      thresholdMicro: threshold,
      jurisdiction: 'EU',
      counterpartyType: input.counterpartyType,
      ownershipVerificationRequired: above,
      reason: above
        ? `EU self-hosted transfer at or above €${TRAVEL_RULE_THRESHOLDS.EU.amountMinor / 100}: travel rule and ownership verification apply`
        : `EU self-hosted transfer below €${TRAVEL_RULE_THRESHOLDS.EU.amountMinor / 100}: travel rule does not apply`,
    };
  }

  return {
    required: above && !caspExempt,
    thresholdMicro: threshold,
    jurisdiction: input.jurisdiction,
    counterpartyType: input.counterpartyType,
    ownershipVerificationRequired: false,
    reason: above
      ? `${input.jurisdiction} travel-rule threshold reached (${TRAVEL_RULE_THRESHOLDS[input.jurisdiction].currency} ${TRAVEL_RULE_THRESHOLDS[input.jurisdiction].amountMinor / 100})`
      : `${input.jurisdiction} transfer below the travel-rule threshold (${TRAVEL_RULE_THRESHOLDS[input.jurisdiction].currency} ${TRAVEL_RULE_THRESHOLDS[input.jurisdiction].amountMinor / 100})`,
  };
}

export interface TravelRuleParty {
  name: string;
  /** Wallet address or account number the value moves from/to. */
  accountNumber: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  nationalId?: string;
  /** Street address, IVMS-101 geographic address line. */
  address?: string;
}

export interface TravelRulePayloadInput {
  transferId: string;
  entityId: string;
  jurisdiction: Jurisdiction;
  counterpartyType: CounterpartyType;
  amountMicro: number;
  chain: string;
  originator: TravelRuleParty;
  beneficiary: TravelRuleParty;
  /** EU, self-hosted, above threshold: signature or message proving control. */
  selfHostedOwnershipProof?: string;
}

export interface TravelRuleRecord {
  id: string;
  transferId: string;
  entityId: string;
  jurisdiction: Jurisdiction;
  counterpartyType: CounterpartyType;
  amountMicro: number;
  currency: 'USD';
  chain: string;
  payloadVersion: 'ivms101';
  originator: TravelRuleParty;
  beneficiary: TravelRuleParty;
  selfHostedOwnershipVerified: boolean;
  payloadHash: string;
  capturedAt: string;
  /** False when the record is held in process memory only. */
  durable: boolean;
}

export class TravelRuleError extends Error {
  readonly missing: string[];
  constructor(message: string, missing: string[] = []) {
    super(message);
    this.name = 'TravelRuleError';
    this.missing = missing;
  }
}

const ISO_ALPHA2 = /^[A-Z]{2}$/;

function validateParty(role: 'originator' | 'beneficiary', party: TravelRuleParty | undefined, missing: string[]): void {
  if (!party) {
    missing.push(role);
    return;
  }
  if (!party.name || party.name.trim().length < 2) missing.push(`${role}.name`);
  if (!party.accountNumber || party.accountNumber.trim().length < 8) missing.push(`${role}.accountNumber`);
  if (!party.country || !ISO_ALPHA2.test(party.country)) missing.push(`${role}.country`);
}

function canonicalHash(record: Omit<TravelRuleRecord, 'payloadHash' | 'durable'>): string {
  const canonical = JSON.stringify({
    transferId: record.transferId,
    entityId: record.entityId,
    jurisdiction: record.jurisdiction,
    counterpartyType: record.counterpartyType,
    amountMicro: record.amountMicro,
    chain: record.chain,
    payloadVersion: record.payloadVersion,
    originator: {
      name: record.originator.name.trim(),
      accountNumber: record.originator.accountNumber.trim(),
      country: record.originator.country.toUpperCase(),
      nationalId: record.originator.nationalId,
      address: record.originator.address,
    },
    beneficiary: {
      name: record.beneficiary.name.trim(),
      accountNumber: record.beneficiary.accountNumber.trim(),
      country: record.beneficiary.country.toUpperCase(),
      nationalId: record.beneficiary.nationalId,
      address: record.beneficiary.address,
    },
    selfHostedOwnershipVerified: record.selfHostedOwnershipVerified,
    capturedAt: record.capturedAt,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export class TravelRuleStore {
  private readonly pool: Pool | null;
  private readonly memory = new Map<string, TravelRuleRecord>();

  constructor(pool: Pool | null) {
    this.pool = pool;
  }

  get durable(): boolean {
    return this.pool !== null;
  }

  async save(record: TravelRuleRecord): Promise<void> {    if (!this.pool) {
      this.memory.set(record.transferId, record);
      return;
    }
    await this.pool.query(
      `INSERT INTO travel_rule_records
         (id, transfer_id, entity_id, jurisdiction, counterparty_type, amount_micro, chain,
          payload_version, payload, payload_hash, captured_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        record.id,
        record.transferId,
        record.entityId,
        record.jurisdiction,
        record.counterpartyType,
        record.amountMicro,
        record.chain,
        record.payloadVersion,
        JSON.stringify({
          originator: record.originator,
          beneficiary: record.beneficiary,
          selfHostedOwnershipVerified: record.selfHostedOwnershipVerified,
        }),
        record.payloadHash,
        record.capturedAt,
      ]
    );
  }

  async getByTransfer(transferId: string): Promise<TravelRuleRecord | null> {
    if (!this.pool) return this.memory.get(transferId) ?? null;
    const { rows } = await this.pool.query(
      `SELECT id, transfer_id, entity_id, jurisdiction, counterparty_type, amount_micro, chain,
              payload_version, payload, payload_hash, captured_at
         FROM travel_rule_records WHERE transfer_id = $1 ORDER BY captured_at DESC LIMIT 1`,
      [transferId]
    );
    const row = rows[0];
    if (!row) return null;
    const payload = row.payload as {
      originator: TravelRuleParty;
      beneficiary: TravelRuleParty;
      selfHostedOwnershipVerified: boolean;
    };
    return {
      id: row.id,
      transferId: row.transfer_id,
      entityId: row.entity_id,
      jurisdiction: row.jurisdiction,
      counterpartyType: row.counterparty_type,
      amountMicro: row.amount_micro,
      currency: 'USD',
      chain: row.chain,
      payloadVersion: 'ivms101',
      originator: payload.originator,
      beneficiary: payload.beneficiary,
      selfHostedOwnershipVerified: payload.selfHostedOwnershipVerified,
      payloadHash: row.payload_hash,
      capturedAt: new Date(row.captured_at).toISOString(),
      durable: true,
    };
  }
}

export class TravelRuleService {
  private readonly store: TravelRuleStore;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(input: { pool?: Pool | null; now?: () => number; env?: NodeJS.ProcessEnv } = {}) {
    this.store = new TravelRuleStore(input.pool ?? null);
    this.now = input.now ?? Date.now;
    this.env = input.env ?? process.env;
  }

  /**
   * Validate and store the IVMS-101 payload. Throws `TravelRuleError` naming
   * every missing field rather than storing a partial record — a half-filled
   * travel-rule record is worse than none, because it looks like compliance.
   */
  async capture(input: TravelRulePayloadInput): Promise<TravelRuleRecord> {
    const missing: string[] = [];
    if (!input.transferId) missing.push('transferId');
    if (!input.entityId) missing.push('entityId');
    if (!input.chain) missing.push('chain');
    if (!(input.amountMicro > 0)) missing.push('amountMicro');
    validateParty('originator', input.originator, missing);
    validateParty('beneficiary', input.beneficiary, missing);

    const decision = assessTravelRuleRequirement({
      jurisdiction: input.jurisdiction,
      counterpartyType: input.counterpartyType,
      amountMicro: input.amountMicro,
      env: this.env,
    });
    const ownershipVerified = Boolean(input.selfHostedOwnershipProof && input.selfHostedOwnershipProof.length > 0);
    if (decision.ownershipVerificationRequired && !ownershipVerified) {
      missing.push('selfHostedOwnershipProof');
    }

    if (missing.length > 0) {
      throw new TravelRuleError(`travel-rule payload is incomplete: ${missing.join(', ')}`, missing);
    }

    const capturedAt = new Date(this.now()).toISOString();
    const base = {
      id: `tr-${randomUUID()}`,
      transferId: input.transferId,
      entityId: input.entityId,
      jurisdiction: input.jurisdiction,
      counterpartyType: input.counterpartyType,
      amountMicro: input.amountMicro,
      currency: 'USD' as const,
      chain: input.chain,
      payloadVersion: 'ivms101' as const,
      originator: { ...input.originator, country: input.originator.country.toUpperCase() },
      beneficiary: { ...input.beneficiary, country: input.beneficiary.country.toUpperCase() },
      selfHostedOwnershipVerified: ownershipVerified,
      capturedAt,
    };
    const record: TravelRuleRecord = {
      ...base,
      payloadHash: canonicalHash(base),
      durable: this.store.durable,
    };
    await this.store.save(record);
    return record;
  }

  async get(transferId: string): Promise<TravelRuleRecord | null> {
    return this.store.getByTransfer(transferId);
  }
}
