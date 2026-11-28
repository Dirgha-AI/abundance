/**
 * S2 — two daemons appending to the audit chain at once must not fork it.
 *
 * The allocation reads MAX(seq) and the predecessor row inside one transaction
 * holding an advisory lock, and `audit_events.seq` carries a unique index, so a
 * lost race is an error rather than a silent fork. These tests are what proves it:
 * eight concurrent appends across two services land on distinct, gapless
 * sequence numbers and the integrity view reports every row linked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LedgerService } from '../../src/db/ledger.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;

/**
 * The suite builds its own schema. It re-applies 003_audit.sql, which fails against a
 * database where 004 has already replaced the integrity view with a wider one ("cannot
 * drop columns from view"), and it TRUNCATEs the audit table, which would delete rows a
 * suite running beside it is asserting on. A private schema gives it a fresh table and
 * keeps the truncation to itself.
 */
const SCHEMA = 's2_audit_chain';

function inSchema(connectionString: string): string {
  const parsed = new URL(connectionString);
  parsed.searchParams.set('options', `-c search_path=${SCHEMA},public`);
  return parsed.toString();
}

const schemaUrl = durable ? inSchema(url) : '';
// LedgerService reads DATABASE_URL at construction, so point it at the same schema.
if (durable) process.env.DATABASE_URL = schemaUrl;

const pool = durable ? new Pool({ connectionString: schemaUrl }) : null;

function migration(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../../src/db/migrations/${name}`, import.meta.url)),
    'utf8'
  );
}

function event(index: number) {
  return {
    entityId: 'ent-audit-race',
    actor: 'agent-1',
    action: `RACE_${index}`,
    outcome: 'allowed' as const,
    detail: `append ${index}`,
    timestamp: new Date().toISOString(),
  };
}

describe.skipIf(!durable)('S2 — concurrent appends keep the audit chain linear', () => {
  beforeAll(async () => {
    await pool!.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await pool!.query(migration('003_audit.sql'));
    await pool!.query(migration('004_audit_chain.sql'));
  });

  beforeEach(async () => {
    await pool!.query('TRUNCATE audit_events');
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool?.end();
  });

  it('gives eight concurrent appends from two daemons eight distinct seqs', async () => {
    const alpha = new LedgerService();
    const beta = new LedgerService();

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? alpha : beta).recordAudit(event(i)))
    );

    const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const stored = await pool!.query<{ seq: string; prev_hash: string; row_hash: string }>(
      'SELECT seq, prev_hash, row_hash FROM audit_events ORDER BY seq ASC'
    );
    expect(stored.rowCount).toBe(8);
    // Every row links to the one before it: no row chained onto a stale predecessor.
    for (let i = 1; i < stored.rows.length; i += 1) {
      expect(stored.rows[i].prev_hash).toBe(stored.rows[i - 1].row_hash);
    }
    expect(stored.rows[0].prev_hash).toBe('');
  });

  it('reports the chain as valid from the integrity view after the race', async () => {
    const ledger = new LedgerService();
    await Promise.all(Array.from({ length: 6 }, (_, i) => ledger.recordAudit(event(i))));

    const integrity = await ledger.verifyChainIntegrity();
    expect(integrity.valid).toBe(true);
    expect(integrity.invalidRows).toEqual([]);
  });

  it('refuses a duplicate seq at the database, so a lost race cannot fork silently', async () => {
    const ledger = new LedgerService();
    const first = await ledger.recordAudit(event(0));

    await expect(
      pool!.query(
        `INSERT INTO audit_events (audit_id, entity_id, actor, action, outcome, detail, timestamp, prev_hash, row_hash, seq)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          'duplicate-seq',
          'ent-audit-race',
          'agent-1',
          'RACE_DUP',
          'allowed',
          'dup',
          new Date().toISOString(),
          first.rowHash,
          'deadbeef',
          first.seq,
        ]
      )
    ).rejects.toThrow(/duplicate key|unique/i);
  });
});
