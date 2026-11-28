/**
 * Cedar authorization at the bank's policy call site.
 *
 * Until now `AbundanceBankEngine.evaluateOutboundPolicy` was a hand-written
 * list of if-statements. That is fine for explaining a refusal, but it cannot
 * answer the two questions an auditor asks: *which* policy set decided this
 * payment, and was the decision reproducible? This module turns the entity's
 * guardrails into a Cedar policy set (https://www.cedarpolicy.com, Apache-2.0
 * engine via `@cedar-policy/cedar-wasm`), evaluates one spend against it, and
 * returns:
 *
 *   - `decision`            allow / deny
 *   - `determiningPolicies` the policy ids that produced the decision, from
 *                           Cedar's own diagnostics (not from our narration)
 *   - `policyVersionHash`   sha256 over the exact policy set that was compiled,
 *                           so a stored decision can be replayed against the
 *                           same rules later
 *
 * Fail-closed: if the engine throws, returns a failure, or the policy set does
 * not compile, the decision is `deny` with `determiningPolicies:
 * ['engine-error']`. It is never "allow because we could not evaluate".
 *
 * The policy set is generated per decision because Cedar policies carry the
 * entity's limits, approver set membership and per-budget ceilings as literals.
 * Generating text per call is cheap (microseconds) and makes the hash a true
 * fingerprint of the rules that applied at that moment.
 */

import { createHash } from 'crypto';
import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';
import type { CedarValueJson } from '@cedar-policy/cedar-wasm/nodejs';

export const CEDAR_ENGINE = 'cedar-wasm@4.15.0';

/** An approver set: who may approve, how many of them, above what amount. */
export interface ApproverSetRule {
  id: string;
  /** Approver identifiers (user ids, signer addresses, wallet labels). */
  members: string[];
  /** Distinct members required above `thresholdMicro`. */
  quorum: number;
  thresholdMicro: number;
}

/** A cumulative budget: ceiling on what may be committed in a window. */
export interface CumulativeBudgetRule {
  id: string;
  capMicro: number;
  /** Already committed inside the current window. */
  committedMicro: number;
}

/** Everything the policy set needs to know about one spend attempt. */
export interface SpendPolicyFacts {
  entityId: string;
  amountMicro: number;
  perTxLimitMicro: number;
  dailyLimitMicro: number;
  dailySpentMicro: number;
  balanceMicro: number;
  killSwitchActive: boolean;
  payeeTrusted: boolean;
  enforceAllowlist: boolean;
  payeeAllowlisted: boolean;
  /** Distinct approvers who approved this spend (empty when none were asked). */
  approvers?: string[];
  approverSets?: ApproverSetRule[];
  budgets?: CumulativeBudgetRule[];
}

export interface CedarPolicy {
  id: string;
  description: string;
  source: string;
}

export interface CompiledPolicySet {
  engine: string;
  policies: CedarPolicy[];
  policyVersionHash: string;
}

export interface PolicyDecision {
  decision: 'allow' | 'deny';
  /** Policy ids Cedar reported as determining; `['engine-error']` on failure. */
  determiningPolicies: string[];
  policyVersionHash: string;
  engine: string;
  /** Human-readable explanation, safe to store in an audit detail. */
  detail: string;
}

function hashPolicies(policies: CedarPolicy[]): string {
  const canonical = JSON.stringify({
    engine: CEDAR_ENGINE,
    policies: [...policies]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p) => ({ id: p.id, source: p.source })),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

function policyId(prefix: string, index?: number): string {
  return index === undefined ? prefix : `${prefix}_${index}`;
}

/**
 * Approver ids are plain strings in Cedar, not entity references: membership is
 * compared against the ids in `context.approvers`, which the caller supplies as
 * strings from the approval records. Entity literals here would be a different
 * type and `containsAll` would compare them as unequal forever.
 */
function stringSet(values: string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(', ')}]`;
}

/**
 * Build the policy set a spend is judged by.
 *
 * One baseline `permit`, then one `forbid` per guardrail. A refusal therefore
 * names the guardrail that refused, which is what `determiningPolicies`
 * carries back to the ledger row and the audit chain.
 */
export function buildSpendPolicySet(facts: SpendPolicyFacts): CompiledPolicySet {
  const policies: CedarPolicy[] = [];

  policies.push({
    id: 'permit_entity_spend',
    description: 'Entity treasuries may spend through their manager agent',
    source: `permit (
    principal,
    action == Action::"spend",
    resource
);`,
  });

  policies.push({
    id: 'forbid_kill_switch',
    description: 'The emergency kill switch freezes every outbound flow',
    source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.killSwitchActive };`,
  });

  policies.push({
    id: 'forbid_per_tx_cap',
    description: `Single payment above the entity's per-transaction cap (${facts.perTxLimitMicro} micro-tUSD8)`,
    source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.amount <= 0 || context.amount > ${facts.perTxLimitMicro} };`,
  });

  policies.push({
    id: 'forbid_daily_cap',
    description: `Payment would put the entity above its daily spend cap (${facts.dailyLimitMicro} micro-tUSD8)`,
    source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.dailySpent + context.amount > ${facts.dailyLimitMicro} };`,
  });

  policies.push({
    id: 'forbid_insufficient_balance',
    description: 'Payment exceeds the treasury balance',
    source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.amount > context.balance };`,
  });

  policies.push({
    id: 'forbid_untrusted_payee',
    description: 'Payee has no allowlist entry and no settled outbound history',
    source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { !context.payeeTrusted };`,
  });

  if (facts.enforceAllowlist) {
    policies.push({
      id: 'forbid_payee_not_allowlisted',
      description: 'Entity enforces a strict payee allowlist and the payee is absent',
      source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { !context.payeeAllowlisted };`,
    });
  }

  const budgets = facts.budgets ?? [];
  budgets.forEach((budget, index) => {
    const key = budget.id.replace(/["\\]/g, '');
    policies.push({
      id: policyId('forbid_budget', index),
      description: `Cumulative budget "${budget.id}" would be exceeded (cap ${budget.capMicro}, committed ${budget.committedMicro} micro-tUSD8)`,
      source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.budgets["${key}"].committed + context.amount > context.budgets["${key}"].cap };`,
    });
  });

  const approverSets = facts.approverSets ?? [];
  approverSets.forEach((set, index) => {
    const quorumClause = [`context.approverCount < ${set.quorum}`];
    if (set.members.length > 0) {
      // Every approval must come from a member: an outsider's signature is not
      // a quorum, it is an anomaly.
      quorumClause.push(`!${stringSet(set.members)}.containsAll(context.approvers)`);
    }
    policies.push({
      id: policyId('forbid_approver_quorum', index),
      description: `Spend of ${facts.amountMicro} micro-tUSD8 above the "${set.id}" threshold needs ${set.quorum} distinct approver(s) from a set of ${set.members.length}`,
      source: `forbid (
    principal,
    action == Action::"spend",
    resource
)
when { context.amount > ${set.thresholdMicro} && (${quorumClause.join(' || ')}) };`,
    });
  });

  return { engine: CEDAR_ENGINE, policies, policyVersionHash: hashPolicies(policies) };
}

function contextValue(facts: SpendPolicyFacts): Record<string, CedarValueJson> {
  const budgets: Record<string, CedarValueJson> = {};
  for (const budget of facts.budgets ?? []) {
    budgets[budget.id.replace(/["\\]/g, '')] = { committed: budget.committedMicro, cap: budget.capMicro };
  }
  return {
    amount: facts.amountMicro,
    dailySpent: facts.dailySpentMicro,
    balance: facts.balanceMicro,
    killSwitchActive: facts.killSwitchActive,
    payeeTrusted: facts.payeeTrusted,
    payeeAllowlisted: facts.payeeAllowlisted,
    approverCount: [...new Set(facts.approvers ?? [])].length,
    approvers: [...new Set(facts.approvers ?? [])],
    budgets,
  };
}

function describe(decision: 'allow' | 'deny', determining: string[], byId: Map<string, string>): string {
  if (decision === 'allow') {
    return `allow — Cedar permit(s): ${determining.join(', ') || 'none'}`;
  }
  const named = determining
    .map((id) => (byId.has(id) ? `${byId.get(id)} [${id}]` : id))
    .join('; ');
  return `deny — Cedar determining polic${determining.length === 1 ? 'y' : 'ies'}: ${named}`;
}

/**
 * Evaluate one spend. Never throws: an engine failure is a denial.
 */
export function authorizeSpend(facts: SpendPolicyFacts): PolicyDecision {
  const compiled = buildSpendPolicySet(facts);
  const byId = new Map(compiled.policies.map((p) => [p.id, p.description]));

  try {
    const answer = isAuthorized({
      principal: { type: 'Agent', id: `entity:${facts.entityId}` },
      action: { type: 'Action', id: 'spend' },
      resource: { type: 'Treasury', id: facts.entityId },
      context: contextValue(facts),
      policies: {
        staticPolicies: Object.fromEntries(compiled.policies.map((p) => [p.id, p.source])),
      },
      entities: [],
    });

    if (answer.type !== 'success') {
      const errors = answer.errors.map((e) => e.message).join('; ') || 'authorization failure';
      return {
        decision: 'deny',
        determiningPolicies: ['engine-error'],
        policyVersionHash: compiled.policyVersionHash,
        engine: CEDAR_ENGINE,
        detail: `deny — Cedar could not evaluate (fail closed): ${errors}`,
      };
    }

    const decision = answer.response.decision === 'allow' ? 'allow' : 'deny';
    const determining = [...answer.response.diagnostics.reason].sort();
    return {
      decision,
      determiningPolicies: determining.length > 0 ? determining : ['engine-error'],
      policyVersionHash: compiled.policyVersionHash,
      engine: CEDAR_ENGINE,
      detail: describe(decision, determining, byId),
    };
  } catch (err) {
    return {
      decision: 'deny',
      determiningPolicies: ['engine-error'],
      policyVersionHash: compiled.policyVersionHash,
      engine: CEDAR_ENGINE,
      detail: `deny — Cedar engine threw (fail closed): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Compact evidence line for audit records and ledger rows. */
export function policyEvidence(decision: Pick<PolicyDecision, 'policyVersionHash' | 'determiningPolicies'>): string {
  return `policy=${decision.policyVersionHash} determining=[${decision.determiningPolicies.join(',')}]`;
}
