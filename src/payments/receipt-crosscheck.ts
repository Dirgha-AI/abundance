import type { Hex } from 'viem';

/**
 * Receipt reconciliation across independent RPC providers.
 *
 * A single RPC is a single point of trust: the operator can answer with a receipt
 * that never existed, or hide one that did. Verification therefore asks two
 * independent providers the same question and refuses when they disagree. This
 * module is deliberately pure so the disagreement cases are easy to test — the
 * network plumbing stays in the verifier.
 */

export interface ComparableLog {
  address: string;
  topics: string[];
  data: string;
}

export interface ComparableReceipt {
  status: 'success' | 'reverted' | string;
  blockNumber: bigint;
  transactionHash: string;
  logs: ComparableLog[];
}

export type ReconcileVerdict =
  | { agreed: true }
  | { agreed: false; reason: string };

function logKey(log: ComparableLog): string {
  return `${log.address.toLowerCase()}:${log.topics.map((t) => t.toLowerCase()).join(',')}:${log.data.toLowerCase()}`;
}

/**
 * Do two providers agree on the same transaction?
 *
 * Compares status, block, hash and the full log set. Any difference is a
 * disagreement, because a verifier that "picks the friendlier answer" is not
 * verifying anything.
 */
export function reconcileReceipts(
  primary: ComparableReceipt,
  secondary: ComparableReceipt
): ReconcileVerdict {
  if (primary.transactionHash.toLowerCase() !== secondary.transactionHash.toLowerCase()) {
    return { agreed: false, reason: 'Providers returned receipts for different transactions' };
  }
  if (primary.status !== secondary.status) {
    return {
      agreed: false,
      reason: `Providers disagree on status (${primary.status} vs ${secondary.status})`,
    };
  }
  if (primary.blockNumber !== secondary.blockNumber) {
    return {
      agreed: false,
      reason: `Providers disagree on block (${primary.blockNumber} vs ${secondary.blockNumber})`,
    };
  }

  const primaryLogs = primary.logs.map(logKey).sort();
  const secondaryLogs = secondary.logs.map(logKey).sort();
  if (primaryLogs.length !== secondaryLogs.length) {
    return {
      agreed: false,
      reason: `Providers disagree on log count (${primaryLogs.length} vs ${secondaryLogs.length})`,
    };
  }
  for (let i = 0; i < primaryLogs.length; i++) {
    if (primaryLogs[i] !== secondaryLogs[i]) {
      return { agreed: false, reason: 'Providers disagree on the event log set' };
    }
  }

  return { agreed: true };
}

/** Human-readable identity for a provider, for the audit trail. */
export function providerLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export type CrossCheckOutcome =
  | { ok: true; confirmedBy: string[] }
  | { ok: false; reason: string };

/**
 * Decide whether a verification may proceed, given which independent providers
 * confirmed it and how many the policy requires.
 */
export function requireIndependentConfirmations(
  confirmedBy: string[],
  minConfirmations: number
): CrossCheckOutcome {
  const distinct: string[] = [];
  const seen = new Set<string>();
  for (const label of confirmedBy) {
    const normalized = label.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    distinct.push(label);
  }
  if (distinct.length >= minConfirmations) {
    return { ok: true, confirmedBy: distinct };
  }
  return {
    ok: false,
    reason:
      `Only ${distinct.length} independent RPC(s) confirmed this transaction; ` +
      `policy requires ${minConfirmations}`,
  };
}

export interface CrossCheckInput {
  primary: ComparableReceipt;
  /** Omitted when no second provider is configured for the chain. */
  secondary?: { receipt: ComparableReceipt } | { error: string };
  labels: { primary: string; secondary?: string };
  minConfirmations: number;
}

/**
 * The whole decision, in one place: which providers confirmed this transaction,
 * and does that satisfy policy. Pure, so every branch is testable without a network.
 */
export function crossCheckOutcome(input: CrossCheckInput): CrossCheckOutcome {
  const confirmedBy = [input.labels.primary];

  if (input.secondary) {
    const secondaryLabel = input.labels.secondary ?? 'secondary';
    if (secondaryLabel.trim().toLowerCase() === input.labels.primary.trim().toLowerCase()) {
      return {
        ok: false,
        reason: `Primary and secondary RPC labels must be distinct independent providers (${input.labels.primary})`,
      };
    }
    if ('error' in input.secondary) {
      return {
        ok: false,
        reason: `Secondary RPC ${secondaryLabel} could not confirm the transaction: ${input.secondary.error}`,
      };
    }
    const verdict = reconcileReceipts(input.primary, input.secondary.receipt);
    if (!verdict.agreed) {
      return { ok: false, reason: verdict.reason };
    }
    confirmedBy.push(secondaryLabel);
  }

  return requireIndependentConfirmations(confirmedBy, input.minConfirmations);
}

/** The subset of a viem receipt this module needs. */
export function toComparableReceipt(receipt: {
  status: string;
  blockNumber: bigint;
  transactionHash: string;
  logs: Array<{ address: string; topics: readonly string[]; data: string }>;
}): ComparableReceipt {
  return {
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    transactionHash: receipt.transactionHash as Hex,
    logs: receipt.logs.map((log) => ({
      address: log.address,
      topics: [...log.topics],
      data: log.data,
    })),
  };
}
