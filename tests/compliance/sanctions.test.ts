/**
 * Real sanctions screening tests.
 *
 * Every test runs against a local `node:http` fake of a self-hosted yente
 * instance, so the client is exercised over a real socket with real fetch
 * semantics — including the failure modes that matter: refused connections,
 * timeouts, 500s, and bodies that are not valid yente responses.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  SanctionsScreener,
  SanctionsConfigError,
  ScreeningUnavailableError,
} from '../../src/compliance/sanctions.js';
import { ComplianceService } from '../../src/compliance/service.js';

interface RecordedRequest {
  path: string;
  query: URLSearchParams;
  body: any;
}

interface FakeYente {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startFakeYente(
  handler: (req: IncomingMessage, res: ServerResponse, body: any) => void
): Promise<FakeYente> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: any;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = raw;
      }
      requests.push({
        path: req.url ?? '',
        query: new URL(req.url ?? '/', 'http://127.0.0.1').searchParams,
        body,
      });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** A port nothing is listening on. */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function yenteBody(results: unknown[]): string {
  return JSON.stringify({
    responses: {
      q: { status: 200, results, total: { value: results.length }, query: {} },
    },
  });
}

function candidate(id: string, caption: string, score: number, datasets = ['us_ofac_sdn']) {
  return {
    id,
    caption,
    schema: 'Person',
    datasets,
    score,
    explanations: { name_match: { candidate: caption, score } },
  };
}

function sendJson(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

function outcomeBody(results: unknown[], status = 200): string {
  return JSON.stringify({ responses: { q: { status, results } } });
}

describe('SanctionsScreener against a fake yente', () => {
  let fake: FakeYente | undefined;

  afterEach(async () => {
    if (fake) await fake.close();
    fake = undefined;
  });

  it('reports a hit at or above the default 0.85 threshold', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-abc123', 'ARKADII ROTENBERG', 0.94, ['us_ofac_sdn', 'eu_fsf'])]));
    });

    const outcome = await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({
      name: 'Arkadii Rotenberg',
      aliases: ['Аркадий Ротенберг'],
      country: 'Russia',
      dob: '1951',
    });

    expect(outcome.matchFound).toBe(true);
    expect(outcome.threshold).toBe(0.85);
    expect(outcome.matches).toHaveLength(1);
    expect(outcome.matches[0]).toMatchObject({
      entityId: 'NK-abc123',
      name: 'ARKADII ROTENBERG',
      matchedName: 'ARKADII ROTENBERG',
      score: 0.94,
      dataset: 'us_ofac_sdn',
      schema: 'Person',
    });
    expect(outcome.matches[0].datasets).toEqual(['us_ofac_sdn', 'eu_fsf']);
    expect(outcome.topScore).toBe(0.94);
  });

  it('sends a Person query with every alias, the date of birth, and the threshold', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, yenteBody([])));

    await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({
      name: 'Arkadii Rotenberg',
      aliases: ['Arkady Rotenberg'],
      country: 'Russia',
      dob: '1951',
    });

    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    expect(request.path.startsWith('/match/default')).toBe(true);
    expect(request.query.get('threshold')).toBe('0.85');
    expect(request.query.getAll('topics')).toEqual(['sanction', 'sanction.linked', 'debarment']);
    expect(request.body.queries.q.schema).toBe('Person');
    expect(request.body.queries.q.properties).toEqual({
      name: ['Arkadii Rotenberg', 'Arkady Rotenberg'],
      birthDate: ['1951'],
      country: ['Russia'],
    });
  });

  it('sends a Company query for organizations', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, yenteBody([])));

    await new SanctionsScreener({ baseUrl: fake.url }).screenOrganization({
      name: 'Stroygazmontazh',
      country: 'Russia',
    });

    expect(fake.requests[0].body.queries.q.schema).toBe('Company');
    expect(fake.requests[0].body.queries.q.properties).toEqual({
      name: ['Stroygazmontazh'],
      jurisdiction: ['Russia'],
    });
  });

  it('reports a miss when yente returns no candidates', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, yenteBody([])));

    const outcome = await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({
      name: 'Clean Robotics Inc',
    });

    expect(outcome.matchFound).toBe(false);
    expect(outcome.matches).toEqual([]);
    expect(outcome.topScore).toBe(0);
  });

  it('does not treat a low-score candidate as a hit', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-low', 'Ivan Petrov', 0.42)]));
    });

    const outcome = await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Ivan Petrov' });

    expect(outcome.matchFound).toBe(false);
    expect(outcome.matches).toEqual([]);
    expect(outcome.topScore).toBe(0.42);
  });

  it('treats a score exactly at the threshold as a hit', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-edge', 'Boundary Person', 0.85)]));
    });

    const outcome = await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Boundary Person' });

    expect(outcome.matchFound).toBe(true);
    expect(outcome.matches[0].score).toBe(0.85);
  });

  it('treats a score just below the threshold as a miss', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-edge', 'Boundary Person', 0.8499)]));
    });

    const outcome = await new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Boundary Person' });

    expect(outcome.matchFound).toBe(false);
    expect(outcome.topScore).toBe(0.8499);
  });

  it('honours a configured threshold instead of the default', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-mid', 'Mid Score', 0.6)]));
    });

    const outcome = await new SanctionsScreener({ baseUrl: fake.url, threshold: 0.5 }).screenPerson({
      name: 'Mid Score',
    });

    expect(outcome.matchFound).toBe(true);
    expect(fake.requests[0].query.get('threshold')).toBe('0.5');
  });

  it('throws ScreeningUnavailableError when yente is unreachable', async () => {
    const port = await unusedPort();
    const screener = new SanctionsScreener({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 });

    await expect(screener.screenPerson({ name: 'Anyone' })).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
  });

  it('throws ScreeningUnavailableError on HTTP 500 and does not retry', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 500, '{"detail":"index not ready"}'));

    await expect(
      new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Anyone' })
    ).rejects.toMatchObject({ name: 'ScreeningUnavailableError', reason: expect.stringContaining('500') });

    expect(fake.requests).toHaveLength(1);
  });

  it('throws ScreeningUnavailableError on a malformed JSON body', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, '<html>proxy error</html>'));

    await expect(
      new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Anyone' })
    ).rejects.toMatchObject({ name: 'ScreeningUnavailableError', reason: expect.stringContaining('not JSON') });
  });

  it('throws ScreeningUnavailableError when the response lacks responses.q.results', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, JSON.stringify({ ok: true })));

    await expect(
      new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Anyone' })
    ).rejects.toBeInstanceOf(ScreeningUnavailableError);
  });

  it('throws ScreeningUnavailableError when a candidate has no numeric score', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([{ id: 'NK-noscore', caption: 'Unscored' }]));
    });

    await expect(
      new SanctionsScreener({ baseUrl: fake.url }).screenPerson({ name: 'Anyone' })
    ).rejects.toMatchObject({ reason: expect.stringContaining('numeric score') });
  });

  it('throws ScreeningUnavailableError when yente is too slow', async () => {
    fake = await startFakeYente((_req, res) => {
      setTimeout(() => sendJson(res, 200, yenteBody([])), 1000);
    });

    await expect(
      new SanctionsScreener({ baseUrl: fake.url, timeoutMs: 100 }).screenPerson({ name: 'Anyone' })
    ).rejects.toMatchObject({ name: 'ScreeningUnavailableError', reason: expect.stringContaining('within 100ms') });
  });

  it('throws ScreeningUnavailableError when screening is disabled', async () => {
    const screener = new SanctionsScreener({ baseUrl: '', mode: 'disabled' });

    await expect(screener.screenOrganization({ name: 'Any Co' })).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
  });
});

describe('SANCTIONS_* configuration', () => {
  it('refuses SANCTIONS_MODE=disabled under NODE_ENV=production', () => {
    expect(() =>
      SanctionsScreener.fromEnv({ NODE_ENV: 'production', SANCTIONS_MODE: 'disabled' })
    ).toThrow(SanctionsConfigError);
  });

  it('allows SANCTIONS_MODE=disabled outside production', async () => {
    const screener = SanctionsScreener.fromEnv({ NODE_ENV: 'development', SANCTIONS_MODE: 'disabled' });
    await expect(screener.screenPerson({ name: 'Anyone' })).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );
  });

  it('defaults to yente mode and requires SANCTIONS_YENTE_URL', () => {
    expect(() => SanctionsScreener.fromEnv({ NODE_ENV: 'production' })).toThrow(SanctionsConfigError);
  });

  it('rejects an out-of-range threshold instead of quietly defaulting', () => {
    expect(() =>
      SanctionsScreener.fromEnv({ SANCTIONS_YENTE_URL: 'http://yente:8000', SANCTIONS_THRESHOLD: '1.5' })
    ).toThrow(SanctionsConfigError);
  });

  it('parses a valid threshold', () => {
    const screener = SanctionsScreener.fromEnv({
      SANCTIONS_YENTE_URL: 'http://yente:8000',
      SANCTIONS_THRESHOLD: '0.92',
    });
    expect(screener.threshold).toBe(0.92);
  });
});

describe('ComplianceService sanctions wiring', () => {
  // The KYB store is PostgreSQL when DATABASE_URL is set, so applications written by
  // other suites — or by an earlier run of this file — survive between tests. Every
  // entity here is namespaced to this run, and the checks below look only at it.
  const runId = randomUUID();
  const kybInput = {
    entityId: `ent-sanctions-${runId}`,
    legalName: 'Rotenberg Holdings Ltd',
    taxId: '00-0000000',
    incorporationJurisdiction: 'Delaware AIC',
    incorporationDate: '2026-01-01',
    sponsoringMember: 'Sponsor LLC',
    windDownBeneficiary: '0x1111111111111111111111111111111111111111',
    address: '123 Main St',
    beneficialOwners: [],
  };

  let fake: FakeYente | undefined;

  afterEach(async () => {
    if (fake) await fake.close();
    fake = undefined;
  });

  it('propagates ScreeningUnavailableError instead of assuming the entity is clear', async () => {
    const port = await unusedPort();
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 }),
    });

    await expect(compliance.submitKYBApplication(kybInput)).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );

    expect(
      (await compliance.listKYBApplications()).filter((a) => a.entityId === kybInput.entityId)
    ).toHaveLength(0);
    const refusals = compliance.getEvents({ eventType: 'sanctions_unavailable' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0].outcome).toBe('blocked');
    expect(refusals[0].requiresReview).toBe(true);
  });

  it('rejects a KYB application whose screening produced a hit', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-abc123', 'ROTENBERG HOLDINGS LTD', 0.96, ['us_ofac_sdn'])]));
    });
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: fake.url }),
    });

    const application = await compliance.submitKYBApplication(kybInput);

    expect(application.status).toBe('rejected');
    expect(application.sanctionsScreening.matchFound).toBe(true);
    expect(application.sanctionsScreening.screenedBy).toBe('yente');
    expect(application.sanctionsScreening.riskLevel).toBe('critical');
    expect(application.sanctionsScreening.matches?.[0].entityId).toBe('NK-abc123');
    expect(compliance.getEvents({ eventType: 'sanctions_hit' })).toHaveLength(1);
  });

  it('leaves a clean KYB application pending and records the clear screen', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, yenteBody([])));
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: fake.url }),
    });

    const application = await compliance.submitKYBApplication(kybInput);

    expect(application.status).toBe('pending');
    expect(application.sanctionsScreening.matchFound).toBe(false);
    expect(application.sanctionsScreening.details).toContain('No sanctions matches at or above threshold 0.85');
    expect(compliance.getEvents({ eventType: 'sanctions_clear' })).toHaveLength(1);
  });

  it('screens every beneficial owner', async () => {
    fake = await startFakeYente((_req, res) => sendJson(res, 200, yenteBody([])));
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: fake.url }),
    });

    await compliance.submitKYBApplication({
      ...kybInput,
      beneficialOwners: [
        {
          id: 'bo-1',
          fullName: 'Jane Smith',
          ownershipPercentage: 60,
          address: '1 A St',
          idDocumentType: 'passport',
          idDocumentNumber: 'P123',
          sanctionsClear: true,
        },
        {
          id: 'bo-2',
          fullName: 'John Doe',
          ownershipPercentage: 40,
          address: '2 B St',
          idDocumentType: 'passport',
          idDocumentNumber: 'P456',
          sanctionsClear: true,
        },
      ],
    });

    expect(fake.requests).toHaveLength(3);
    const schemas = fake.requests.map((r) => r.body.queries.q.schema);
    expect(schemas).toEqual(['Company', 'Person', 'Person']);
  });

  it('refuses to approve an application that recorded a sanctions hit', async () => {
    fake = await startFakeYente((_req, res) => {
      sendJson(res, 200, yenteBody([candidate('NK-abc123', 'ROTENBERG HOLDINGS LTD', 0.96)]));
    });
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: fake.url }),
    });
    const application = await compliance.submitKYBApplication(kybInput);

    await expect(
      compliance.reviewKYBApplication({
        applicationId: application.id,
        reviewerId: 'reviewer-1',
        status: 'approved',
      })
    ).rejects.toThrow(/sanctions screening recorded a hit/i);
  });

  it('reports the screening configuration and refusals in the compliance summary', async () => {
    const port = await unusedPort();
    const compliance = new ComplianceService({} as any, {
      screener: new SanctionsScreener({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 2000 }),
    });
    await expect(compliance.submitKYBApplication(kybInput)).rejects.toBeInstanceOf(
      ScreeningUnavailableError
    );

    const summary = await compliance.getComplianceSummary();
    expect(summary.sanctionsScreening.unavailableRefusals).toBe(1);
    expect(summary.sanctionsScreening.lastUnavailableReason).toContain('unreachable');
    expect(summary.sanctionsScreening.threshold).toBe(0.85);
  });
});
