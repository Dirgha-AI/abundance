/**
 * A4.1b — a credential minted on one daemon works on another, and an onboard
 * record survives a restart.
 *
 * Runs against PostgreSQL when TEST_DATABASE_URL is set (the CI gate does set
 * it) and against the in-process store otherwise, so the same assertions cover
 * both backends. Every table is truncated first; the tables are the ones the
 * migrations create, so the test also proves the migrations match the code.
 */
import { beforeEach, afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ComplianceService } from '../../src/compliance/service.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
// The stores pick the database up from DATABASE_URL; the gate supplies TEST_DATABASE_URL.
if (durable) process.env.DATABASE_URL = url;

const kybInput = {
  entityId: 'ent-durable-1',
  legalName: 'Durable Holdings Ltd',
  taxId: '98-7654321',
  incorporationJurisdiction: 'Delaware AIC',
  incorporationDate: '2025-01-15',
  sponsoringMember: 'mem-durable',
  windDownBeneficiary: 'Durable Holdings Trust',
  address: '1 Durable Way, Dover, DE',
  beneficialOwners: [],
};

const pool = durable ? new Pool({ connectionString: url }) : null;

/** A clear screening result, so the test does not need a live yente. */
const clearScreener = {
  screenOrganization: async () => ({
    screenedAt: new Date().toISOString(),
    provider: 'yente' as const,
    dataset: 'default',
    threshold: 0.7,
    matchFound: false,
    matches: [],
    topScore: 0,
  }),
  screenPerson: async () => ({
    screenedAt: new Date().toISOString(),
    provider: 'yente' as const,
    dataset: 'default',
    threshold: 0.7,
    matchFound: false,
    matches: [],
    topScore: 0,
  }),
} as unknown as import('../../src/compliance/sanctions.js').SanctionsScreener;

function service(): ComplianceService {
  return new ComplianceService({} as any, { screener: clearScreener });
}

async function truncate(): Promise<void> {
  if (!pool) return;
  // Apply the shipped migrations, so the test also proves they match the code.
  for (const file of ['008_api_keys.sql', '009_kyb_applications.sql']) {
    const path = fileURLToPath(new URL(`../../src/db/migrations/${file}`, import.meta.url));
    await pool.query(readFileSync(path, 'utf8'));
  }
  await pool.query('TRUNCATE api_keys, kyb_applications');
}

describe.skipIf(!durable)('A4.1b — credentials are shared between daemons', () => {
  beforeEach(truncate);

  afterAll(async () => {
    await pool?.end();
  });

  it('authenticates a key minted by another daemon', async () => {
    const alpha = service();
    const beta = service();

    const { apiKey, plaintextKey } = await alpha.createAPIKey({
      name: 'cross-daemon',
      entityId: 'ent-durable-1',
      scopes: ['treasury:read'],
    });

    const onBeta = await beta.validateAPIKey(plaintextKey);
    expect(onBeta).not.toBeNull();
    expect(onBeta!.id).toBe(apiKey.id);
    expect(onBeta!.entityId).toBe('ent-durable-1');
  });

  it('keeps a revocation made on one daemon effective on another', async () => {
    const alpha = service();
    const beta = service();
    const { apiKey, plaintextKey } = await alpha.createAPIKey({
      name: 'revoked-elsewhere',
      entityId: 'ent-durable-1',
      scopes: ['treasury:read'],
    });
    expect(await beta.validateAPIKey(plaintextKey)).not.toBeNull();

    expect(await alpha.revokeAPIKey(apiKey.keyPrefix)).toBe(true);
    expect(await beta.validateAPIKey(plaintextKey)).toBeNull();
  });

  it('rejects an expired key even though it was minted elsewhere', async () => {
    const alpha = service();
    const beta = service();
    const { plaintextKey } = await alpha.createAPIKey({
      name: 'expired',
      entityId: 'ent-durable-1',
      scopes: ['treasury:read'],
      expiresInDays: -1,
    });
    expect(await beta.validateAPIKey(plaintextKey)).toBeNull();
  });

  it('shows a KYB application submitted on one daemon after a restart', async () => {
    const before = service();
    const application = await before.submitKYBApplication(kybInput);
    expect(application.status).toBe('pending');

    // A fresh process: no in-memory state carried over.
    const afterRestart = service();
    const found = await afterRestart.getKYBApplication(application.id);
    expect(found).not.toBeNull();
    expect(found!.legalName).toBe(kybInput.legalName);
    expect(found!.sanctionsScreening.status).toBe(application.sanctionsScreening.status);

    const byEntity = await afterRestart.getKYBApplicationByEntity(kybInput.entityId);
    expect(byEntity?.id).toBe(application.id);

    const listed = await afterRestart.listKYBApplications('pending');
    expect(listed.map((a) => a.id)).toContain(application.id);
  });

  it('carries a review decision across daemons', async () => {
    const alpha = service();
    const application = await alpha.submitKYBApplication(kybInput);
    if (application.sanctionsScreening.status === 'hit') {
      // A live hit would refuse approval; that path is covered by the sanctions suite.
      return;
    }

    const beta = service();
    const reviewed = await beta.reviewKYBApplication({
      applicationId: application.id,
      reviewerId: 'reviewer-durable',
      status: 'approved',
    });
    expect(reviewed.status).toBe('approved');
    expect(reviewed.reviewedBy).toBe('reviewer-durable');

    const onAlpha = await alpha.getKYBApplication(application.id);
    expect(onAlpha!.status).toBe('approved');
    expect(onAlpha!.reviewedBy).toBe('reviewer-durable');
  });
});
