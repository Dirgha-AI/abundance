/**
 * A6.1 — Cedar at the policy call site.
 *
 * The engine's guardrails are a Cedar policy set now, not a list of
 * if-statements. These tests hold the four properties the card asks for:
 *   - a versioned policy set (`policyVersionHash`) that is deterministic and
 *     changes when a limit changes
 *   - approver sets: the quorum, and membership of everyone who approved
 *   - cumulative budgets, computed from the ledger window, not a counter
 *   - `policyVersionHash` + `determiningPolicies` persisted on the ledger row
 *     and named in the audit chain
 * Plus the fail-closed rule: an engine failure is a denial, never an allow.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { AbundanceBankEngine } from '../../src/bank/engine.js';
import { LedgerService } from '../../src/db/ledger.js';
import { authorizeSpend, buildSpendPolicySet, type SpendPolicyFacts } from '../../src/policy/cedar.js';

const HELIOS = 'ent-helios-aic';
const VOLTDOCK = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

const baseFacts: SpendPolicyFacts = {
  entityId: 'ent-cedar',
  amountMicro: 1_000,
  perTxLimitMicro: 10_000,
  dailyLimitMicro: 50_000,
  dailySpentMicro: 0,
  balanceMicro: 1_000_000,
  killSwitchActive: false,
  payeeTrusted: true,
  enforceAllowlist: false,
  payeeAllowlisted: true,
};

describe('A6.1 — Cedar policy set', () => {
  it('is deterministic for the same facts and changes when a limit changes', () => {
    const first = buildSpendPolicySet(baseFacts);
    const second = buildSpendPolicySet({ ...baseFacts });
    expect(first.policyVersionHash).toBe(second.policyVersionHash);
    expect(first.policyVersionHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const tightened = buildSpendPolicySet({ ...baseFacts, perTxLimitMicro: baseFacts.perTxLimitMicro - 1 });
    expect(tightened.policyVersionHash).not.toBe(first.policyVersionHash);
  });

  it('allows a spend that violates nothing, naming the permit that allowed it', () => {
    const decision = authorizeSpend(baseFacts);
    expect(decision.decision).toBe('allow');
    expect(decision.determiningPolicies).toEqual(['permit_entity_spend']);
  });

  it('names the guardrail that refused', () => {
    const cases: Array<[Partial<SpendPolicyFacts>, string]> = [
      [{ amountMicro: 10_001 }, 'forbid_per_tx_cap'],
      [{ killSwitchActive: true }, 'forbid_kill_switch'],
      [{ dailySpentMicro: 49_500 }, 'forbid_daily_cap'],
      [{ balanceMicro: 10 }, 'forbid_insufficient_balance'],
      [{ payeeTrusted: false }, 'forbid_untrusted_payee'],
      [{ enforceAllowlist: true, payeeAllowlisted: false }, 'forbid_payee_not_allowlisted'],
    ];
    for (const [patch, policyId] of cases) {
      const decision = authorizeSpend({ ...baseFacts, ...patch });
      expect(decision.decision, policyId).toBe('deny');
      expect(decision.determiningPolicies, policyId).toContain(policyId);
    }
  });

  it('fails closed when the engine cannot evaluate', () => {
    const decision = authorizeSpend({ ...baseFacts, amountMicro: Number.NaN });
    expect(decision.decision).toBe('deny');
    expect(decision.determiningPolicies).toEqual(['engine-error']);
    expect(decision.detail).toContain('fail closed');
  });
});

describe('A6.1 — approver sets', () => {
  const approved = (approvers: string[]) =>
    authorizeSpend({
      ...baseFacts,
      amountMicro: 5_000,
      approverSets: [{ id: 'treasury-ops', members: ['alice', 'bob'], quorum: 2, thresholdMicro: 1_000 }],
      approvers,
    });

  it('permits a spend above the threshold once the quorum has approved', () => {
    expect(approved(['alice', 'bob']).decision).toBe('allow');
  });

  it('refuses below quorum and says which approver set was short', () => {
    for (const approvers of [[], ['alice'], ['alice', 'alice']]) {
      const decision = approved(approvers);
      expect(decision.decision, JSON.stringify(approvers)).toBe('deny');
      expect(decision.determiningPolicies).toContain('forbid_approver_quorum_0');
    }
  });

  it('refuses when an approval comes from outside the approver set', () => {
    const decision = approved(['alice', 'bob', 'mallory']);
    expect(decision.decision).toBe('deny');
    expect(decision.determiningPolicies).toContain('forbid_approver_quorum_0');
  });

  it('does not ask for approvals below the set threshold', () => {
    const decision = authorizeSpend({
      ...baseFacts,
      amountMicro: 500,
      approverSets: [{ id: 'treasury-ops', members: ['alice', 'bob'], quorum: 2, thresholdMicro: 1_000 }],
      approvers: [],
    });
    expect(decision.decision).toBe('allow');
  });
});

describe('A6.1 — cumulative budgets', () => {
  const budgetFacts = (committedMicro: number): SpendPolicyFacts => ({
    ...baseFacts,
    amountMicro: 1_000,
    budgets: [{ id: 'ops:2026-11', capMicro: 10_000, committedMicro }],
  });

  it('refuses the payment that would cross the ceiling and names the budget policy', () => {
    const decision = authorizeSpend(budgetFacts(9_500));
    expect(decision.decision).toBe('deny');
    expect(decision.determiningPolicies).toContain('forbid_budget_0');
    expect(decision.detail).toContain('ops:2026-11');
  });

  it('allows the payment that lands exactly on the ceiling', () => {
    expect(authorizeSpend(budgetFacts(9_000)).decision).toBe('allow');
  });

  it('derives committed spend from the ledger window instead of a counter', () => {
    const bank = AbundanceBankEngine.withDemoState();
    const entity = bank.getEntity(HELIOS);
    const windowed = {
      ...entity,
      cumulativeBudgets: [{ id: 'helios:all', capMicro: 10_000_000_000, window: 'month' as const }],
    };
    const committed = bank.committedBudgets(windowed);
    expect(committed).toHaveLength(1);

    const settledThisMonth = bank
      .getSnapshot()
      .ledger.filter(
        (tx) =>
          tx.entityId === HELIOS &&
          tx.direction === 'outbound' &&
          tx.status === 'settled' &&
          new Date(tx.timestamp).getTime() >=
            Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)
      )
      .reduce((sum, tx) => sum + tx.amountMicro, 0);
    expect(committed[0].committedMicro).toBe(settledThisMonth);
  });
});

describe('A6.1 — the engine decides through Cedar', () => {
  it('refuses a payment the entity has not approved above its approver threshold', () => {
    const bank = AbundanceBankEngine.withDemoState();
    const entity = bank.getEntity(HELIOS);
    const guarded = {
      ...entity,
      approverSets: [{ id: 'treasury-ops', members: ['cfo', 'gc'], quorum: 2, thresholdMicro: 0 }],
    };

    const refused = bank.evaluateOutboundPolicy(guarded, 1_000, VOLTDOCK, []);
    expect(refused.allowed).toBe(false);
    expect(refused.determiningPolicies).toContain('forbid_approver_quorum_0');
    expect(refused.policyEngine).toBe('cedar-wasm@4.15.0');
    expect(refused.policyVersionHash).toMatch(/^sha256:/);
    const cedarRow = refused.checks.find((c) => c.rule === 'Cedar Authorization');
    expect(cedarRow?.passed).toBe(false);

    const approved = bank.evaluateOutboundPolicy(guarded, 1_000, VOLTDOCK, ['cfo', 'gc']);
    expect(approved.allowed).toBe(true);
    expect(approved.determiningPolicies).toEqual(['permit_entity_spend']);
  });

  it('keeps the human-readable rows aligned with Cedar for the built-in guardrails', () => {
    const bank = AbundanceBankEngine.withDemoState();
    const entity = bank.getEntity(HELIOS);
    const frozen = bank.evaluateOutboundPolicy({ ...entity, killSwitchActive: true }, 1_000, VOLTDOCK);
    expect(frozen.allowed).toBe(false);
    expect(frozen.checks.find((c) => c.rule === 'Emergency Kill Switch')?.passed).toBe(false);
    expect(frozen.checks.find((c) => c.rule === 'Cedar Authorization')?.passed).toBe(false);
    expect(frozen.determiningPolicies).toContain('forbid_kill_switch');
  });
});

// ---------------------------------------------------------------------------
// Persistence: a decision is only auditable if the row can name the rules.
// ---------------------------------------------------------------------------
const url = process.env.TEST_DATABASE_URL ?? '';
const durable = url.length > 0;
if (durable) process.env.DATABASE_URL = url;
const pool = durable ? new Pool({ connectionString: url }) : null;

describe.skipIf(!durable)('A6.1 — policy evidence is persisted', () => {
  const ledger = new LedgerService(url);

  afterAll(async () => {
    await ledger.close();
    await pool?.end();
  });

  it('stores policyEngine, policyVersionHash and determiningPolicies on the ledger row', async () => {
    await ledger.init();
    const decision = authorizeSpend({ ...baseFacts, killSwitchActive: true });
    const txId = `tx-cedar-${Date.now()}`;
    const result = await ledger.commitTransaction({
      transaction: {
        transactionId: txId,
        entityId: 'ent-cedar-db',
        type: 'x402',
        description: 'cedar persistence probe',
        status: 'settled',
        policyEngine: decision.engine,
        policyVersionHash: decision.policyVersionHash,
        determiningPolicies: decision.determiningPolicies,
      },
      entries: [
        { transactionId: txId, entityId: 'ent-cedar-db', direction: 'debit', amountMicro: 1, idempotencyKey: `${txId}-d` },
        { transactionId: txId, entityId: 'ent-cedar-db', direction: 'credit', amountMicro: 1, idempotencyKey: `${txId}-c` },
      ],
    });
    expect(result.committed).toBe(true);

    const row = await pool!.query(
      'SELECT policy_engine, policy_version_hash, determining_policies FROM ledger_transactions WHERE transaction_id = $1',
      [txId]
    );
    expect(row.rows[0].policy_engine).toBe('cedar-wasm@4.15.0');
    expect(row.rows[0].policy_version_hash).toBe(decision.policyVersionHash);
    expect(row.rows[0].determining_policies).toEqual(['forbid_kill_switch']);
  });

  it('forwards the engine decision to the database row', async () => {
    const bank = AbundanceBankEngine.withDemoState();
    const policy = bank.evaluateOutboundPolicy(bank.getEntity(HELIOS), 1_000, VOLTDOCK);
    expect(policy.allowed).toBe(true);
    const txId = `tx-cedar-engine-${Date.now()}`;

    await (bank as unknown as {
      recordLedgerTx: (input: Record<string, unknown>) => Promise<void>;
    }).recordLedgerTx({
      transactionId: txId,
      entityId: 'ent-helios-aic',
      type: 'x402',
      description: 'engine forwarding probe',
      debitEntityId: 'ent-helios-aic',
      debitAmountMicro: 1_000,
      creditEntityId: 'ent-cedar-seller',
      creditAmountMicro: 1_000,
      idempotencyKey: txId,
      policy,
    });

    const row = await pool!.query(
      'SELECT policy_version_hash, determining_policies FROM ledger_transactions WHERE transaction_id = $1',
      [txId]
    );
    expect(row.rows[0]?.policy_version_hash).toBe(policy.policyVersionHash);
    expect(row.rows[0]?.determining_policies).toEqual(['permit_entity_spend']);
  });
});
