/**
 * A6.5 — travel rule and address-layer screening.
 *
 * The point of both controls is what happens when they *cannot* answer, so the
 * fail-closed paths are tested as carefully as the clear ones: no provider,
 * provider down, verdict we do not understand, incomplete payload.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import { Pool } from 'pg';
import {
  AddressScreeningService,
  AddressScreeningUnavailableError,
  HttpAddressScreeningProvider,
  normalizeAddress,
  type AddressScreeningProvider,
} from '../../src/compliance/address-screening.js';
import {
  TravelRuleError,
  TravelRuleService,
  assessTravelRuleRequirement,
  thresholdMicro,
} from '../../src/compliance/travel-rule.js';
import { ComplianceService } from '../../src/compliance/service.js';

const EVM = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

function stubProvider(observation: Partial<Awaited<ReturnType<AddressScreeningProvider['screen']>>>): AddressScreeningProvider {
  return {
    id: 'stub-screening',
    async screen() {
      return {
        provider: 'stub-screening',
        datasetVersion: 'test-dataset',
        risk: 'low',
        categories: [],
        ...observation,
      };
    },
  };
}

const party = (name: string, accountNumber = EVM, country = 'US') => ({ name, accountNumber, country });

describe('A6.5 — address screening', () => {
  it('refuses to screen when no provider is configured', async () => {
    const service = new AddressScreeningService({ provider: null });
    await expect(service.screenAddress({ address: EVM, chain: 'base' })).rejects.toBeInstanceOf(
      AddressScreeningUnavailableError
    );
    expect(service.configured).toBe(false);
  });

  it('clears a low-risk address and names the provider that answered', async () => {
    const service = new AddressScreeningService({ provider: stubProvider({ risk: 'low' }) });
    const result = await service.screenAddress({ address: EVM, chain: 'base' });
    expect(result.verdict).toBe('clear');
    expect(result.canSettle).toBe(true);
    expect(result.provider).toBe('stub-screening');
    expect(result.datasetVersion).toBe('test-dataset');
  });

  it('blocks high and severe risk with the categories that matched', async () => {
    for (const risk of ['high', 'severe'] as const) {
      const service = new AddressScreeningService({
        provider: stubProvider({ risk, categories: ['sanctions'] }),
      });
      const result = await service.screenAddress({ address: EVM, chain: 'base' });
      expect(result.verdict, risk).toBe('blocked');
      expect(result.canSettle).toBe(false);
      expect(result.detail).toContain('sanctions');
    }
  });

  it('treats a medium-risk address as a block, not a pass', async () => {
    const service = new AddressScreeningService({ provider: stubProvider({ risk: 'medium' }) });
    expect((await service.screenAddress({ address: EVM, chain: 'base' })).canSettle).toBe(false);
  });

  it('refuses addresses that are not well formed instead of sending them to a vendor', async () => {
    expect(() => normalizeAddress('not-an-address')).toThrow(AddressScreeningUnavailableError);
    expect(normalizeAddress(EVM)).toBe(EVM.toLowerCase());
  });

  describe('HTTP adapter', () => {
    const servers: Server[] = [];
    afterAll(() => {
      for (const s of servers) s.close();
    });

    async function vendor(
      handler: (body: Record<string, unknown>, auth: string | undefined) => { status: number; body: unknown }
    ): Promise<string> {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
          const out = handler(body, req.headers.authorization);
          res.writeHead(out.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(out.body));
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      return `http://127.0.0.1:${port}/screen`;
    }

    it('maps a vendor verdict and keeps its dataset version', async () => {
      const url = await vendor((body, auth) => {
        expect(auth).toBe('Bearer vendor-key');
        expect(body.address).toBe(EVM.toLowerCase());
        return { status: 200, body: { risk: 'low', dataset_version: '2026-11-28T06:00Z' } };
      });
      const provider = new HttpAddressScreeningProvider({ id: 'trm', url, apiKey: 'vendor-key' });
      const result = await new AddressScreeningService({ provider }).screenAddress({ address: EVM, chain: 'base' });
      expect(result.datasetVersion).toBe('2026-11-28T06:00Z');
      expect(result.provider).toBe('trm');
      expect(result.canSettle).toBe(true);
    });

    it('fails closed when the vendor returns an unknown verdict word', async () => {
      const url = await vendor(() => ({ status: 200, body: { risk: 'maybe' } }));
      const provider = new HttpAddressScreeningProvider({ id: 'trm', url, apiKey: 'k' });
      await expect(
        new AddressScreeningService({ provider }).screenAddress({ address: EVM, chain: 'base' })
      ).rejects.toThrow(/does not understand/);
    });

    it('fails closed on a non-200 answer', async () => {
      const url = await vendor(() => ({ status: 503, body: { error: 'maintenance' } }));
      const provider = new HttpAddressScreeningProvider({ id: 'chainalysis', url, apiKey: 'k' });
      await expect(
        new AddressScreeningService({ provider }).screenAddress({ address: EVM, chain: 'base' })
      ).rejects.toBeInstanceOf(AddressScreeningUnavailableError);
    });

    it('fails closed when the vendor cannot be reached at all', async () => {
      const provider = new HttpAddressScreeningProvider({
        id: 'trm',
        url: 'http://127.0.0.1:1/screen',
        apiKey: 'k',
        timeoutMs: 300,
      });
      await expect(
        new AddressScreeningService({ provider }).screenAddress({ address: EVM, chain: 'base' })
      ).rejects.toBeInstanceOf(AddressScreeningUnavailableError);
    });

    it('reports datasetVersion unknown rather than inventing one', async () => {
      const url = await vendor(() => ({ status: 200, body: { risk: 'low' } }));
      const provider = new HttpAddressScreeningProvider({ id: 'trm', url, apiKey: 'k' });
      const result = await new AddressScreeningService({ provider }).screenAddress({ address: EVM, chain: 'base' });
      expect(result.datasetVersion).toBe('unknown');
    });
  });
});

describe('A6.5 — travel rule thresholds', () => {
  it('applies to EU CASP transfers at any amount', () => {
    const decision = assessTravelRuleRequirement({ jurisdiction: 'EU', counterpartyType: 'casp', amountMicro: 1 });
    expect(decision.required).toBe(true);
    expect(decision.thresholdMicro).toBe(0);
  });

  it('applies to EU self-hosted transfers at or above €1,000 and asks for ownership proof', () => {
    const below = assessTravelRuleRequirement({
      jurisdiction: 'EU',
      counterpartyType: 'self_hosted_wallet',
      amountMicro: thresholdMicro('EU') - 1,
    });
    expect(below.required).toBe(false);

    const at = assessTravelRuleRequirement({
      jurisdiction: 'EU',
      counterpartyType: 'self_hosted_wallet',
      amountMicro: thresholdMicro('EU'),
    });
    expect(at.required).toBe(true);
    expect(at.ownershipVerificationRequired).toBe(true);
  });

  it('matches the GBP 800, USD 3,000 and FATF 1,000 thresholds', () => {
    expect(thresholdMicro('UK')).toBe(800 * 1_000_000);
    expect(thresholdMicro('US')).toBe(3_000 * 1_000_000);
    expect(thresholdMicro('FATF')).toBe(1_000 * 1_000_000);
    expect(
      assessTravelRuleRequirement({ jurisdiction: 'US', counterpartyType: 'casp', amountMicro: 2_999_999_999 }).required
    ).toBe(false);
    expect(
      assessTravelRuleRequirement({ jurisdiction: 'US', counterpartyType: 'casp', amountMicro: 3_000 * 1_000_000 }).required
    ).toBe(true);
  });

  it('keeps non-USD thresholds conservative by default', () => {
    // At the default 1:1 rate a €1,000 ceiling is treated as $1,000, which
    // demands the travel rule earlier than the true cross-rate would.
    expect(thresholdMicro('EU', {})).toBe(1_000 * 1_000_000);
  });
});

describe('A6.5 — travel-rule capture', () => {
  const input = {
    transferId: 'tr-1',
    entityId: 'ent-helios-aic',
    jurisdiction: 'EU' as const,
    counterpartyType: 'casp' as const,
    amountMicro: 5_000_000,
    chain: 'base',
    originator: party('Abundance Helios LLC'),
    beneficiary: party('VoltDock Robotics GmbH', '0x90F79bf6EB2c4f870365E785982E1f101E93b906', 'DE'),
  };

  it('refuses an incomplete payload and names every missing field', async () => {
    const service = new TravelRuleService();
    await expect(
      service.capture({ ...input, originator: { name: '', accountNumber: '', country: 'USA' } })
    ).rejects.toMatchObject({ name: 'TravelRuleError', missing: expect.arrayContaining(['originator.name', 'originator.accountNumber', 'originator.country']) });
    expect(await service.get('tr-1')).toBeNull();
  });

  it('requires an ownership proof for an EU self-hosted transfer above the threshold', async () => {
    const service = new TravelRuleService();
    await expect(
      service.capture({
        ...input,
        counterpartyType: 'self_hosted_wallet',
        amountMicro: thresholdMicro('EU'),
      })
    ).rejects.toBeInstanceOf(TravelRuleError);
    await expect(
      service.capture({
        ...input,
        counterpartyType: 'self_hosted_wallet',
        amountMicro: thresholdMicro('EU'),
      })
    ).rejects.toMatchObject({ missing: ['selfHostedOwnershipProof'] });
  });

  it('stores a valid payload with a hash over its canonical form', async () => {
    const service = new TravelRuleService({ now: () => Date.UTC(2026, 10, 28, 9, 0, 0) });
    const record = await service.capture(input);
    expect(record.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(record.payloadVersion).toBe('ivms101');
    expect(record.beneficiary.country).toBe('DE');

    const again = await new TravelRuleService({ now: () => Date.UTC(2026, 10, 28, 9, 0, 0) }).capture(input);
    expect(again.payloadHash).toBe(record.payloadHash);

    const changed = await new TravelRuleService({ now: () => Date.UTC(2026, 10, 28, 9, 0, 0) }).capture({
      ...input,
      beneficiary: { ...input.beneficiary, name: 'VoltDock Robotics AG' },
    });
    expect(changed.payloadHash).not.toBe(record.payloadHash);
  });
});

describe('A6.5 — the pre-settlement gate', () => {
  const compliance = () =>
    new ComplianceService({} as never, {
      addressScreener: new AddressScreeningService({ provider: stubProvider({ risk: 'low' }) }),
      travelRule: new TravelRuleService(),
    });

  const payload = {
    originator: party('Abundance Helios LLC'),
    beneficiary: party('VoltDock Robotics GmbH', '0x90F79bf6EB2c4f870365E785982E1f101E93b906', 'DE'),
  };

  it('allows a clear address with a complete travel-rule payload and records both', async () => {
    const service = compliance();
    const assessment = await service.assessOutboundTransfer({
      entityId: 'ent-helios-aic',
      transferId: 'tr-gate-1',
      address: EVM,
      chain: 'base',
      amountMicro: 5_000_000,
      jurisdiction: 'EU',
      counterpartyType: 'casp',
      travelRule: payload,
    });
    expect(assessment.blockers).toEqual([]);
    expect(assessment.canSettle).toBe(true);
    expect(assessment.address?.verdict).toBe('clear');
    expect(assessment.travelRule?.payloadHash).toMatch(/^sha256:/);

    const types = service.getEvents({ entityId: 'ent-helios-aic' }).map((e) => e.eventType);
    expect(types).toContain('address_screening_clear');
    expect(types).toContain('travel_rule_captured');
  });

  it('blocks when the travel rule is required and no payload was supplied', async () => {
    const service = compliance();
    const assessment = await service.assessOutboundTransfer({
      entityId: 'ent-helios-aic',
      transferId: 'tr-gate-2',
      address: EVM,
      chain: 'base',
      amountMicro: 5_000_000,
      jurisdiction: 'EU',
      counterpartyType: 'casp',
    });
    expect(assessment.canSettle).toBe(false);
    expect(assessment.blockers.join(' ')).toContain('travel rule required');
    expect(service.getEvents({ entityId: 'ent-helios-aic' }).map((e) => e.eventType)).toContain('travel_rule_missing');
  });

  it('blocks when address screening is unavailable, and records the refusal', async () => {
    const service = new ComplianceService({} as never, {
      addressScreener: new AddressScreeningService({ provider: null }),
      travelRule: new TravelRuleService(),
    });
    const assessment = await service.assessOutboundTransfer({
      entityId: 'ent-helios-aic',
      transferId: 'tr-gate-3',
      address: EVM,
      chain: 'base',
      amountMicro: 5_000_000,
      jurisdiction: 'US',
      counterpartyType: 'casp',
      travelRule: payload,
    });
    expect(assessment.canSettle).toBe(false);
    expect(assessment.blockers.join(' ')).toContain('address screening unavailable');
    const events = service.getEvents({ entityId: 'ent-helios-aic' });
    expect(events.map((e) => e.eventType)).toContain('address_screening_unavailable');
    expect(events.every((e) => !e.requiresReview || e.outcome === 'blocked')).toBe(true);
  });

  it('does not demand a travel rule below the US threshold', async () => {
    const service = compliance();
    const assessment = await service.assessOutboundTransfer({
      entityId: 'ent-helios-aic',
      transferId: 'tr-gate-4',
      address: EVM,
      chain: 'base',
      amountMicro: 1_000 * 1_000_000,
      jurisdiction: 'US',
      counterpartyType: 'self_hosted_wallet',
    });
    expect(assessment.requirement.required).toBe(false);
    expect(assessment.canSettle).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Durability: the travel-rule record must outlive the request.
// ---------------------------------------------------------------------------
const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
const pool = durable ? new Pool({ connectionString: url }) : null;

describe.skipIf(!durable)('A6.5 — travel-rule records are durable', () => {
  afterAll(async () => {
    await pool?.end();
  });

  it('round-trips through travel_rule_records', async () => {
    const migration = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../../src/db/migrations/016_travel_rule_records.sql', import.meta.url), 'utf8')
    );
    await pool!.query(migration);

    const service = new TravelRuleService({ pool: pool! });
    const record = await service.capture({
      transferId: 'tr-durable-1',
      entityId: 'ent-helios-aic',
      jurisdiction: 'UK',
      counterpartyType: 'casp',
      amountMicro: 900 * 1_000_000,
      chain: 'base',
      originator: party('Abundance Helios LLC'),
      beneficiary: party('VoltDock Robotics Ltd', '0x90F79bf6EB2c4f870365E785982E1f101E93b906', 'GB'),
    });
    expect(record.durable).toBe(true);

    const loaded = await service.get('tr-durable-1');
    expect(loaded?.payloadHash).toBe(record.payloadHash);
    expect(loaded?.originator.name).toBe('Abundance Helios LLC');
    expect(loaded?.durable).toBe(true);
  });
});
