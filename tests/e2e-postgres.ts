/**
 * End-to-end PostgreSQL test: proves the double-entry ledger + hash-chained audit
 * actually persist when DATABASE_URL is set. Run with: npx tsx tests/e2e-postgres.ts
 * Requires local Postgres (D:\programs\postgres18) with abundance_protocol DB.
 */
process.env.DATABASE_URL = 'postgres://postgres@localhost:5432/abundance_protocol';

import { Pool } from 'pg';
import { AbundanceBankEngine } from '../src/bank/engine.js';
import { createBankRouter } from '../src/routes/bank.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main() {
  const bank = AbundanceBankEngine.withDemoState();
  const app = createBankRouter(bank);

  // Get a sandbox token and settle an x402 payment (moves funds + writes ledger/audit)
  const login = await app.request('/api/auth/sandbox', { method: 'POST' });
  const { token } = (await login.json()) as { token: string };
  const ch = JSON.parse((await app.request('/api/x402/resource/mkt-charge-bay-12')).headers.get('X-PAYMENT-REQUIRED')!);
  const settle = await app.request('/api/x402/resource/mkt-charge-bay-12', {
    headers: { Authorization: `Bearer ${token}`, 'X-PAYMENT': JSON.stringify({ paymentId: ch.paymentId, entityId: 'ent-helios-aic', agentId: 'agt-amr-07', settlementMode: 'sandbox' }) },
  });
  console.log('settlement status:', settle.status, '(expect 200)');

  // Wait for fire-and-forget ledger write
  const ledgerOk = await waitFor(async () => {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM ledger_entries WHERE idempotency_key LIKE 'x402-%'");
    return r.rows[0].n >= 2; // debit + credit
  });
  console.log('ledger_entries written (debit+credit):', ledgerOk);

  // Wait for fire-and-forget audit write
  const auditOk = await waitFor(async () => {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action='X402_PAYMENT_SETTLED'");
    return r.rows[0].n >= 1;
  });
  console.log('audit_events written (X402_PAYMENT_SETTLED):', auditOk);

  // Verify hash-chain integrity via the DB view
  const integrity = await pool.query('SELECT COUNT(*)::int AS bad FROM audit_chain_integrity WHERE hash_valid = false');
  console.log('audit hash-chain invalid rows:', integrity.rows[0].bad, '(expect 0)');

  // Show a sample ledger entry
  const sample = await pool.query("SELECT entity_id, direction, amount_micro FROM ledger_entries WHERE idempotency_key LIKE 'x402-%' ORDER BY created_at DESC LIMIT 2");
  console.log('sample ledger entries:', JSON.stringify(sample.rows));

  await pool.end();
  if (settle.status === 200 && ledgerOk && auditOk && integrity.rows[0].bad === 0) {
    console.log('\nE2E POSTGRES: PASS — durable ledger + hash-chained audit verified.');
    process.exit(0);
  } else {
    console.log('\nE2E POSTGRES: FAIL');
    process.exit(1);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
