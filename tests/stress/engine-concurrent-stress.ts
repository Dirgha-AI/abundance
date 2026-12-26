/**
 * Concurrent-spend stress against the off-chain treasury engine
 * (src/bank/engine.ts), the x402 replay registry and the HTTP route.
 *
 * Run from the repository root:
 *   npx vitest run tests/stress/engine-concurrent-stress.test.ts
 *
 * Every scenario fires N spend intents with Promise.all against the real
 * engine / registry / router. A scenario records whether a cap was breached;
 * it does not hide a breach behind an assertion — the JSON is the evidence.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AbundanceBankEngine, toMicroTusd8, formatTusd8 } from '../../src/bank/engine.js';
import { X402ReplayRegistry, v1PaymentKey, v2PaymentKey } from '../../src/payments/x402-replay.js';
import { createBankRouter } from '../../src/routes/bank.js';
import { onchainVerifier } from '../../src/payments/onchain-verifier.js';

const OUTPUT = process.argv[2] ?? resolve(process.cwd(), 'artifacts/proof-pack/engine-concurrent-stress.json');
const ENTITY = 'ent-helios-aic';
const AGENT = 'agt-amr-07';
const LISTING_AGENT = 'agt-drone-kestrel'; // wallet 0x3C44… is on the entity allowlist

interface ScenarioResult {
  id: string;
  title: string;
  path: string;
  intents: number;
  settled: number;
  blocked: number;
  errors: number;
  cap: Record<string, unknown>;
  breached: boolean;
  verdict: 'PASS' | 'FAIL';
  notes: string[];
}

const results: ScenarioResult[] = [];

function record(r: ScenarioResult): void {
  results.push(r);
  console.log(
    `${r.verdict}  ${r.id}  intents=${r.intents} settled=${r.settled} blocked=${r.blocked} errors=${r.errors} breached=${r.breached}`
  );
}

async function settleAll(
  bank: AbundanceBankEngine,
  n: number,
  input: (i: number) => Parameters<AbundanceBankEngine['settleX402Payment']>[0]
): Promise<{ settled: number; blocked: number; errors: number; reasons: string[]; errorCodes: string[] }> {
  const outcomes = await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      try {
        const res = await bank.settleX402Payment(input(i));
        return res.settled ? { kind: 'settled' as const } : { kind: 'blocked' as const, reason: res.reason ?? '' };
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'ERROR';
        return { kind: 'error' as const, reason: `${code}: ${(err as Error).message}` };
      }
    })
  );
  const reasons = outcomes.filter((o) => o.kind === 'blocked').map((o) => (o as { reason: string }).reason);
  const errorCodes = outcomes.filter((o) => o.kind === 'error').map((o) => (o as { reason: string }).reason);
  return {
    settled: outcomes.filter((o) => o.kind === 'settled').length,
    blocked: outcomes.filter((o) => o.kind === 'blocked').length,
    errors: outcomes.filter((o) => o.kind === 'error').length,
    reasons,
    errorCodes,
  };
}

function publishPricedListing(bank: AbundanceBankEngine, priceTusd8: number, title: string): string {
  const listing = bank.publishListing({
    entityId: ENTITY,
    agentId: LISTING_AGENT,
    title,
    description: 'proof-pack stress listing',
    category: 'compute',
    priceTusd8,
    unit: 'per job',
  });
  return listing.id;
}

// ---------------------------------------------------------------------------
// S1 — per-transaction cap, 50 concurrent intents above the cap
// ---------------------------------------------------------------------------
async function s1PerTxCap(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 100, dailySpendLimitTusd8: 10_000 });
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  // mkt-actuator-calibration is priced 115 tUSD8 — above the 100 per-tx cap.
  const out = await settleAll(bank, 50, () => ({
    resourceId: 'mkt-actuator-calibration',
    entityId: ENTITY,
    agentId: AGENT,
  }));
  const entity = bank.getEntity(ENTITY);
  const allPerTx = out.reasons.every((r) => /Per-Transaction Cap/i.test(r));
  const breached = out.settled > 0 || entity.dailySpentMicro !== spentBefore || entity.tusd8BalanceMicro !== balanceBefore;
  record({
    id: 'S1',
    title: 'Per-transaction cap under 50 concurrent intents (direct engine, sandbox)',
    path: 'engine.settleX402Payment (sandbox, no session key)',
    intents: 50,
    settled: out.settled,
    blocked: out.blocked,
    errors: out.errors,
    cap: {
      perTxLimitTusd8: 100,
      intentAmountTusd8: 115,
      dailySpentBefore: formatTusd8(spentBefore),
      dailySpentAfter: formatTusd8(entity.dailySpentMicro),
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      allBlockedByPerTxRule: allPerTx,
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: out.reasons.slice(0, 3),
  });
}

// ---------------------------------------------------------------------------
// S2 — per-day cap, 30 concurrent intents against a 1,000 tUSD8 remainder
// ---------------------------------------------------------------------------
async function s2DailyCap(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  // Seed day spend is 184.5 tUSD8; limit 1,184.5 leaves exactly 1,000 tUSD8.
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 1_000, dailySpendLimitTusd8: 1_184.5 });
  const listingId = publishPricedListing(bank, 100, 'Proof pack 100 tUSD8 job');
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  const out = await settleAll(bank, 30, () => ({ resourceId: listingId, entityId: ENTITY, agentId: AGENT }));
  const entity = bank.getEntity(ENTITY);
  const settledRows = bank
    .getSnapshot()
    .ledger.filter((tx) => tx.entityId === ENTITY && tx.status === 'settled' && tx.direction === 'outbound' && tx.amountMicro === toMicroTusd8(100)).length;
  const breached =
    entity.dailySpentMicro > entity.dailySpendLimitMicro ||
    out.settled !== 10 ||
    entity.dailySpentMicro !== spentBefore + toMicroTusd8(1_000) ||
    entity.tusd8BalanceMicro !== balanceBefore - toMicroTusd8(1_000) ||
    settledRows !== 10;
  record({
    id: 'S2',
    title: 'Per-day cap under 30 concurrent intents (direct engine, sandbox)',
    path: 'engine.settleX402Payment (sandbox, no session key)',
    intents: 30,
    settled: out.settled,
    blocked: out.blocked,
    errors: out.errors,
    cap: {
      dailyLimitTusd8: 1_184.5,
      dailySpentBefore: formatTusd8(spentBefore),
      dailySpentAfter: formatTusd8(entity.dailySpentMicro),
      dailySpentAfterMicro: entity.dailySpentMicro,
      dailyLimitMicro: entity.dailySpendLimitMicro,
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      settledLedgerRowsOf100: settledRows,
      expectedSettled: 10,
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: out.reasons.slice(0, 3),
  });
}

// ---------------------------------------------------------------------------
// S3 — replay registry, 100 concurrent reservations of the same key
// ---------------------------------------------------------------------------
async function s3ReplayRegistry(): Promise<void> {
  const registry = new X402ReplayRegistry();
  const v1Key = v1PaymentKey('pay-proof-pack-replay-1');
  const v2Key = v2PaymentKey({
    network: 'base-sepolia',
    asset: '0x0000000000000000000000000000000000000001',
    payer: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    nonce: '0x00000000000000000000000000000000000000000000000000000000deadbeef',
  });

  const v1 = await Promise.all(Array.from({ length: 100 }, () => registry.tryReserve([v1Key])));
  const v1Wins = v1.filter((r) => r.ok);
  const winner = v1Wins[0];
  if (winner?.ok) await winner.reservation.commit();
  const afterCommit = await registry.tryReserve([v1Key]);

  const v2 = await Promise.all(Array.from({ length: 100 }, () => registry.tryReserve([v2Key])));
  const v2Wins = v2.filter((r) => r.ok);

  const distinct = await Promise.all(
    Array.from({ length: 50 }, (_, i) => registry.tryReserve([v1PaymentKey(`pay-distinct-${i}`)]))
  );
  const distinctWins = distinct.filter((r) => r.ok).length;

  const breached = v1Wins.length !== 1 || v2Wins.length !== 1 || afterCommit.ok || distinctWins !== 50;
  record({
    id: 'S3',
    title: 'Replay protection: 100 concurrent reservations of one key (in-memory registry)',
    path: 'X402ReplayRegistry.tryReserve (in-memory store)',
    intents: 100,
    settled: v1Wins.length,
    blocked: 100 - v1Wins.length,
    errors: 0,
    cap: {
      v1SameKeyWinners: v1Wins.length,
      v2SameKeyWinners: v2Wins.length,
      reserveAfterCommitOk: afterCommit.ok,
      isSettledAfterCommit: await registry.isSettled(v1Key),
      fiftyDistinctKeysWinners: distinctWins,
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: ['A committed key is refused forever; distinct keys are unaffected.'],
  });
}

// ---------------------------------------------------------------------------
// S4 — HTTP route: same paymentId replayed 20× concurrently, and 10 distinct
//      paymentIds racing the daily cap
// ---------------------------------------------------------------------------
async function s4HttpRoute(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  const app = createBankRouter(bank);
  const login = await app.request('/api/auth/sandbox', { method: 'POST' });
  const { token } = (await login.json()) as { token: string };
  const authHeaders = { Authorization: `Bearer ${token}` };

  // --- S4a: same paymentId, 20 concurrent requests ---
  const unpaid = await app.request('/api/x402/resource/mkt-charge-bay-12');
  const challenge = JSON.parse(unpaid.headers.get('X-PAYMENT-REQUIRED')!) as { paymentId: string };
  const balanceBefore = bank.getEntity(ENTITY).tusd8BalanceMicro;
  const paymentHeader = JSON.stringify({
    paymentId: challenge.paymentId,
    entityId: ENTITY,
    agentId: AGENT,
    settlementMode: 'sandbox',
  });
  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      app.request('/api/x402/resource/mkt-charge-bay-12', {
        headers: { ...authHeaders, 'X-PAYMENT': paymentHeader },
      })
    )
  );
  const statuses = responses.map((r) => r.status);
  const okCount = statuses.filter((s) => s === 200).length;
  const conflictCount = statuses.filter((s) => s === 409).length;
  const balanceAfter = bank.getEntity(ENTITY).tusd8BalanceMicro;
  const debitedOnce = balanceBefore - balanceAfter === toMicroTusd8(14.5);
  const replayBreached = okCount !== 1 || conflictCount !== 19 || !debitedOnce;

  record({
    id: 'S4a',
    title: 'HTTP V1 x402: same paymentId replayed 20× concurrently',
    path: 'GET /api/x402/resource/:id (route → x402ReplayRegistry → engine)',
    intents: 20,
    settled: okCount,
    blocked: conflictCount,
    errors: statuses.filter((s) => s !== 200 && s !== 409).length,
    cap: {
      statuses: statuses.reduce<Record<string, number>>((acc, s) => ((acc[String(s)] = (acc[String(s)] ?? 0) + 1), acc), {}),
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(balanceAfter),
      debitedExactlyOnce: debitedOnce,
    },
    breached: replayBreached,
    verdict: replayBreached ? 'FAIL' : 'PASS',
    notes: ['One 200, nineteen 409; the treasury is debited once.'],
  });

  // --- S4b: 10 distinct paymentIds racing a 3-payment daily remainder ---
  const bank2 = AbundanceBankEngine.withDemoState();
  await bank2.updateEntityPolicy(ENTITY, { dailySpendLimitTusd8: 184.5 + 3 * 14.5 });
  const app2 = createBankRouter(bank2);
  const login2 = await app2.request('/api/auth/sandbox', { method: 'POST' });
  const { token: token2 } = (await login2.json()) as { token: string };
  const challenges = Array.from({ length: 10 }, () => bank2.createX402Challenge('mkt-charge-bay-12'));
  const before2 = bank2.getEntity(ENTITY).tusd8BalanceMicro;
  const responses2 = await Promise.all(
    challenges.map((ch) =>
      app2.request('/api/x402/resource/mkt-charge-bay-12', {
        headers: {
          Authorization: `Bearer ${token2}`,
          'X-PAYMENT': JSON.stringify({
            paymentId: ch.paymentId,
            entityId: ENTITY,
            agentId: AGENT,
            settlementMode: 'sandbox',
          }),
        },
      })
    )
  );
  const statuses2 = responses2.map((r) => r.status);
  const ok2 = statuses2.filter((s) => s === 200).length;
  const forbidden2 = statuses2.filter((s) => s === 403).length;
  const entity2 = bank2.getEntity(ENTITY);
  const dailyBreached =
    ok2 !== 3 ||
    entity2.dailySpentMicro > entity2.dailySpendLimitMicro ||
    before2 - entity2.tusd8BalanceMicro !== toMicroTusd8(3 * 14.5);

  record({
    id: 'S4b',
    title: 'HTTP V1 x402: 10 distinct paymentIds racing a 3-payment daily remainder',
    path: 'GET /api/x402/resource/:id (route → engine, sandbox)',
    intents: 10,
    settled: ok2,
    blocked: forbidden2,
    errors: statuses2.filter((s) => s !== 200 && s !== 403).length,
    cap: {
      statuses: statuses2.reduce<Record<string, number>>((acc, s) => ((acc[String(s)] = (acc[String(s)] ?? 0) + 1), acc), {}),
      dailyLimitTusd8: 184.5 + 3 * 14.5,
      dailySpentAfter: formatTusd8(entity2.dailySpentMicro),
      dailySpentAfterMicro: entity2.dailySpentMicro,
      dailyLimitMicro: entity2.dailySpendLimitMicro,
      expectedSettled: 3,
    },
    breached: dailyBreached,
    verdict: dailyBreached ? 'FAIL' : 'PASS',
    notes: ['Exactly three payments fit the remainder; the rest are refused 403.'],
  });
}

// ---------------------------------------------------------------------------
// S5 — session-key path: 30 concurrent intents with a session key
// ---------------------------------------------------------------------------
async function s5SessionKey(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 1_000, dailySpendLimitTusd8: 1_184.5 });
  const listingId = publishPricedListing(bank, 100, 'Proof pack session-key 100 tUSD8 job');
  const listing = bank.getSnapshot().listings.find((l) => l.id === listingId)!;
  const key = await bank.createSessionKey({
    entityId: ENTITY,
    agentId: AGENT,
    sessionSigner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    smartAccountAddress: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    role: 'robot_amr',
    maxPerTxMicro: toMicroTusd8(100),
    dailyLimitMicro: toMicroTusd8(1_000),
    expiresAt: Date.now() + 86_400_000,
    approvedTargets: [listing.sellerAddress],
  });
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  const out = await settleAll(bank, 30, () => ({
    resourceId: listingId,
    entityId: ENTITY,
    agentId: AGENT,
    sessionKeyId: key.id,
  }));
  const entity = bank.getEntity(ENTITY);
  const sessionKeyAfter = await bank.getSessionKey(key.id);
  const settledRows = bank
    .getSnapshot()
    .ledger.filter((tx) => tx.entityId === ENTITY && tx.status === 'settled' && tx.direction === 'outbound' && tx.amountMicro === toMicroTusd8(100)).length;
  const dailyBreached = entity.dailySpentMicro > entity.dailySpendLimitMicro;
  const sessionKeyBreached = (sessionKeyAfter?.dailySpentMicro ?? 0) > (sessionKeyAfter?.dailyLimitMicro ?? 0);
  const ledgerMismatch = settledRows !== out.settled;
  const balanceMismatch = balanceBefore - entity.tusd8BalanceMicro !== out.settled * toMicroTusd8(100);
  const breached = dailyBreached || sessionKeyBreached || ledgerMismatch || balanceMismatch;

  record({
    id: 'S5',
    title: 'Session-key path: 30 concurrent intents (entity cap 1,000 remaining; session-key cap 1,000)',
    path: 'engine.settleX402Payment with sessionKeyId (awaits between policy check and debit)',
    intents: 30,
    settled: out.settled,
    blocked: out.blocked,
    errors: out.errors,
    cap: {
      entityDailyLimitTusd8: 1_184.5,
      entityDailySpentBefore: formatTusd8(spentBefore),
      entityDailySpentAfter: formatTusd8(entity.dailySpentMicro),
      entityDailySpentAfterMicro: entity.dailySpentMicro,
      entityDailyLimitMicro: entity.dailySpendLimitMicro,
      entityDailyCapBreached: dailyBreached,
      sessionKeyDailySpentAfterMicro: sessionKeyAfter?.dailySpentMicro,
      sessionKeyDailyLimitMicro: sessionKeyAfter?.dailyLimitMicro,
      sessionKeyCapBreached: sessionKeyBreached,
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      settledLedgerRowsOf100: settledRows,
      ledgerRowsMatchSettled: !ledgerMismatch,
      balanceMatchesSettled: !balanceMismatch,
      errorSample: out.errorCodes.slice(0, 2),
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: [
      dailyBreached
        ? `ENTITY DAILY CAP BREACHED: ${formatTusd8(entity.dailySpentMicro)} spent against a ${formatTusd8(entity.dailySpendLimitMicro)} limit.`
        : 'Entity daily cap held.',
      ledgerMismatch ? `Ledger has ${settledRows} settled rows for ${out.settled} resolved settlements.` : 'Ledger rows match resolved settlements.',
    ],
  });
}

// ---------------------------------------------------------------------------
// S6 — aevum_live path: 30 concurrent intents with a stubbed on-chain verifier
// ---------------------------------------------------------------------------
async function s6LivePath(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 1_000, dailySpendLimitTusd8: 1_184.5 });
  const listingId = publishPricedListing(bank, 100, 'Proof pack live-path 100 tUSD8 job');
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  const original = onchainVerifier.verifyPayment.bind(onchainVerifier);
  (onchainVerifier as unknown as { verifyPayment: typeof onchainVerifier.verifyPayment }).verifyPayment =
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { verified: true, confirmedBy: ['proof-pack-stub'] };
    };
  let out;
  try {
    out = await settleAll(bank, 30, (i) => ({
      resourceId: listingId,
      entityId: ENTITY,
      agentId: AGENT,
      settlementMode: 'aevum_live',
      onChainTxHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
    }));
  } finally {
    (onchainVerifier as unknown as { verifyPayment: typeof onchainVerifier.verifyPayment }).verifyPayment = original;
  }
  const entity = bank.getEntity(ENTITY);
  const settledRows = bank
    .getSnapshot()
    .ledger.filter((tx) => tx.entityId === ENTITY && tx.status === 'settled' && tx.direction === 'outbound' && tx.amountMicro === toMicroTusd8(100)).length;
  const dailyBreached = entity.dailySpentMicro > entity.dailySpendLimitMicro;
  const breached = dailyBreached || out.settled !== 10 || settledRows !== out.settled;

  record({
    id: 'S6',
    title: 'Live-settlement path: 30 concurrent intents with a stubbed on-chain verifier (5 ms latency)',
    path: 'engine.settleX402Payment settlementMode=aevum_live (await verifyPayment between policy check and debit)',
    intents: 30,
    settled: out.settled,
    blocked: out.blocked,
    errors: out.errors,
    cap: {
      entityDailyLimitTusd8: 1_184.5,
      entityDailySpentBefore: formatTusd8(spentBefore),
      entityDailySpentAfter: formatTusd8(entity.dailySpentMicro),
      entityDailySpentAfterMicro: entity.dailySpentMicro,
      entityDailyLimitMicro: entity.dailySpendLimitMicro,
      entityDailyCapBreached: dailyBreached,
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      settledLedgerRowsOf100: settledRows,
      expectedSettled: 10,
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: [
      'The verifier is stubbed to return verified=true after 5 ms; no RPC is called.',
      dailyBreached
        ? `ENTITY DAILY CAP BREACHED: ${formatTusd8(entity.dailySpentMicro)} spent against a ${formatTusd8(entity.dailySpendLimitMicro)} limit.`
        : 'Entity daily cap held.',
    ],
  });
}

// ---------------------------------------------------------------------------
// S7 — escrow locks (direct engine, sandbox, no session key)
// ---------------------------------------------------------------------------
async function s7EscrowLocks(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 1_000, dailySpendLimitTusd8: 1_184.5 });
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  const outcomes = await Promise.all(
    Array.from({ length: 30 }, async (_, i) => {
      try {
        const res = await bank.createEscrowJob({
          entityId: ENTITY,
          payerAgentId: 'agt-helios-cfo',
          workerName: 'Proof Pack Worker',
          workerAddress: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
          description: `Proof pack escrow ${i}`,
          amountTusd8: 100,
        });
        return res.created ? 'created' : `blocked:${res.reason ?? ''}`;
      } catch (err) {
        return `error:${(err as Error).message}`;
      }
    })
  );
  const created = outcomes.filter((o) => o === 'created').length;
  const blocked = outcomes.filter((o) => o.startsWith('blocked:')).length;
  const errors = outcomes.filter((o) => o.startsWith('error:')).length;
  const entity = bank.getEntity(ENTITY);
  const breached =
    entity.dailySpentMicro > entity.dailySpendLimitMicro ||
    created !== 10 ||
    entity.dailySpentMicro !== spentBefore + toMicroTusd8(1_000) ||
    entity.tusd8BalanceMicro !== balanceBefore - toMicroTusd8(1_000);

  record({
    id: 'S7',
    title: 'Escrow locks under 30 concurrent intents (direct engine, sandbox)',
    path: 'engine.createEscrowJob (sandbox, no session key)',
    intents: 30,
    settled: created,
    blocked,
    errors,
    cap: {
      dailyLimitTusd8: 1_184.5,
      dailySpentBefore: formatTusd8(spentBefore),
      dailySpentAfter: formatTusd8(entity.dailySpentMicro),
      dailySpentAfterMicro: entity.dailySpentMicro,
      dailyLimitMicro: entity.dailySpendLimitMicro,
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      expectedCreated: 10,
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: outcomes.filter((o) => o.startsWith('blocked:')).slice(0, 2),
  });
}

// ---------------------------------------------------------------------------
// S8 — runPayrollCycle racing direct x402 settles on the same daily remainder
// ---------------------------------------------------------------------------
async function s8PayrollRace(): Promise<void> {
  const bank = AbundanceBankEngine.withDemoState();
  // Seed day spend is 184.5 tUSD8; limit 784.5 leaves exactly 600 tUSD8.
  // The three active seed schedules total 555 tUSD8 (320 + 85 + 150).
  await bank.updateEntityPolicy(ENTITY, { perTxLimitTusd8: 1_000, dailySpendLimitTusd8: 784.5 });
  const listingId = publishPricedListing(bank, 100, 'Proof pack payroll-race 100 tUSD8 job');
  const listing = bank.getSnapshot().listings.find((l) => l.id === listingId)!;
  const key = await bank.createSessionKey({
    entityId: ENTITY,
    agentId: AGENT,
    sessionSigner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    smartAccountAddress: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    role: 'robot_amr',
    maxPerTxMicro: toMicroTusd8(1_000),
    dailyLimitMicro: toMicroTusd8(1_000),
    expiresAt: Date.now() + 86_400_000,
    // runPayrollCycle validates the session key against the zero address.
    approvedTargets: [listing.sellerAddress, '0x0000000000000000000000000000000000000000'],
  });
  const before = bank.getEntity(ENTITY);
  const balanceBefore = before.tusd8BalanceMicro;
  const spentBefore = before.dailySpentMicro;

  type PayrollOutcome =
    | { kind: 'payroll'; executed: number; blocked: number; executedMicro: number }
    | { kind: 'error'; reason: string };
  type SettleOutcome =
    | { kind: 'settled'; amountMicro: number }
    | { kind: 'blocked'; reason: string }
    | { kind: 'error'; reason: string };

  const [payrollOutcome, ...settleOutcomes] = await Promise.all([
    (async (): Promise<PayrollOutcome> => {
      try {
        const res = await bank.runPayrollCycle(ENTITY, 'sandbox', key.id);
        return {
          kind: 'payroll',
          executed: res.executed.length,
          blocked: res.blocked.length,
          executedMicro: res.executed.reduce((sum, tx) => sum + tx.amountMicro, 0),
        };
      } catch (err) {
        return {
          kind: 'error',
          reason: `${(err as { code?: string }).code ?? 'ERROR'}: ${(err as Error).message}`,
        };
      }
    })(),
    ...Array.from({ length: 10 }, async (): Promise<SettleOutcome> => {
      try {
        const res = await bank.settleX402Payment({
          resourceId: listingId,
          entityId: ENTITY,
          agentId: AGENT,
          sessionKeyId: key.id,
        });
        return res.settled
          ? { kind: 'settled', amountMicro: res.transaction.amountMicro }
          : { kind: 'blocked', reason: res.reason ?? '' };
      } catch (err) {
        return {
          kind: 'error',
          reason: `${(err as { code?: string }).code ?? 'ERROR'}: ${(err as Error).message}`,
        };
      }
    }),
  ]);
  const payroll = payrollOutcome as PayrollOutcome;
  const settles = settleOutcomes as SettleOutcome[];
  const x402Settled = settles.filter((o): o is { kind: 'settled'; amountMicro: number } => o.kind === 'settled');
  const x402Blocked = settles.filter((o): o is { kind: 'blocked'; reason: string } => o.kind === 'blocked');
  const errors = [payroll, ...settles].filter((o) => o.kind === 'error') as Array<{ kind: 'error'; reason: string }>;
  const payrollExecuted = payroll.kind === 'payroll' ? payroll.executed : 0;
  const payrollBlocked = payroll.kind === 'payroll' ? payroll.blocked : 0;
  const payrollExecutedMicro = payroll.kind === 'payroll' ? payroll.executedMicro : 0;
  const x402SettledMicro = x402Settled.reduce((sum, o) => sum + o.amountMicro, 0);
  const settledMicro = payrollExecutedMicro + x402SettledMicro;

  const entity = bank.getEntity(ENTITY);
  const sessionKeyAfter = await bank.getSessionKey(key.id);
  const settledLedgerRows = bank
    .getSnapshot()
    .ledger.filter(
      (tx) =>
        tx.entityId === ENTITY &&
        tx.status === 'settled' &&
        tx.direction === 'outbound' &&
        (tx.protocol === 'payroll' || (tx.protocol === 'x402' && tx.amountMicro === toMicroTusd8(100)))
    ).length;
  const dailyBreached = entity.dailySpentMicro > entity.dailySpendLimitMicro;
  const sessionKeyBreached = (sessionKeyAfter?.dailySpentMicro ?? 0) > (sessionKeyAfter?.dailyLimitMicro ?? 0);
  const balanceMismatch = balanceBefore - entity.tusd8BalanceMicro !== settledMicro;
  const ledgerMismatch = settledLedgerRows !== payrollExecuted + x402Settled.length;
  const spentMismatch = entity.dailySpentMicro !== spentBefore + settledMicro;
  const breached =
    dailyBreached || sessionKeyBreached || balanceMismatch || ledgerMismatch || spentMismatch || errors.length > 0;

  record({
    id: 'S8',
    title: 'runPayrollCycle racing 10 direct x402 settles on the same 600 tUSD8 daily remainder',
    path: 'engine.runPayrollCycle + engine.settleX402Payment with sessionKeyId (pre-loop session-key awaits)',
    intents: 11,
    settled: payrollExecuted + x402Settled.length,
    blocked: payrollBlocked + x402Blocked.length,
    errors: errors.length,
    cap: {
      dailyLimitTusd8: 784.5,
      dailySpentBefore: formatTusd8(spentBefore),
      dailySpentAfter: formatTusd8(entity.dailySpentMicro),
      dailySpentAfterMicro: entity.dailySpentMicro,
      dailyLimitMicro: entity.dailySpendLimitMicro,
      dailyCapBreached: dailyBreached,
      payrollExecuted,
      payrollBlocked,
      payrollExecutedTusd8: formatTusd8(payrollExecutedMicro),
      x402Settled: x402Settled.length,
      x402Blocked: x402Blocked.length,
      x402SettledTusd8: formatTusd8(x402SettledMicro),
      balanceBefore: formatTusd8(balanceBefore),
      balanceAfter: formatTusd8(entity.tusd8BalanceMicro),
      balanceMatchesSettled: !balanceMismatch,
      settledLedgerRows,
      ledgerRowsMatchSettled: !ledgerMismatch,
      sessionKeyDailySpentAfterMicro: sessionKeyAfter?.dailySpentMicro,
      sessionKeyDailyLimitMicro: sessionKeyAfter?.dailyLimitMicro,
      sessionKeyCapBreached: sessionKeyBreached,
      errorSample: errors.slice(0, 2).map((e) => e.reason),
    },
    breached,
    verdict: breached ? 'FAIL' : 'PASS',
    notes: [
      'The per-entity lock serializes runPayrollCycle with direct settles; the daily cap holds and the ledger matches the resolved operations.',
      ...x402Blocked.slice(0, 2).map((o) => o.reason),
    ],
  });
}

export async function runStress(outputPath: string = OUTPUT): Promise<{
  breachedScenarios: string[];
  scenarios: ScenarioResult[];
}> {
  results.length = 0;
  console.log('Abundance — engine concurrent-spend stress');
  console.log(`node ${process.version}, DATABASE_URL=${process.env.DATABASE_URL ? 'set' : 'unset'}`);
  await s1PerTxCap();
  await s2DailyCap();
  await s3ReplayRegistry();
  await s4HttpRoute();
  await s5SessionKey();
  await s6LivePath();
  await s7EscrowLocks();
  await s8PayrollRace();

  const summary = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    databaseUrlSet: Boolean(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL),
    scenarios: results,
    breachedScenarios: results.filter((r) => r.breached).map((r) => r.id),
  };
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, JSON.stringify(summary, null, 2));
  console.log(`\nWrote ${outputPath}`);
  console.log(`Breached scenarios: ${summary.breachedScenarios.length ? summary.breachedScenarios.join(', ') : 'none'}`);
  return { breachedScenarios: summary.breachedScenarios, scenarios: results };
}
