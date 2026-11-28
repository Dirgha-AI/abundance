/**
 * S7 — invariants 2 and 3 in `AGENTS.md` § Security-critical invariants are
 * properties of `AbundanceTreasuryEscrow`, so they are proven against a real EVM
 * by the Foundry suites, not against a TypeScript double. This file runs those
 * suites and fails if the named test that protects each invariant stops existing
 * or stops passing.
 *
 * - Invariant 2, dual-control kill switch: `test/AbundanceTreasuryEscrow.t.sol`
 * - Invariant 3, custody signatures (EIP-712, chain id, signer set, deadline,
 *   nonce): `test/EscrowApproval.t.sol`
 *
 * Skipped when Foundry is not installed, exactly like the anvil client suite:
 * the contract proofs need a compiler and an EVM.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

interface ForgeResult {
  status: string;
  reason: string | null;
}

type ForgeJson = Record<string, { test_results?: Record<string, ForgeResult> }>;

/** `forge` from PATH, else Foundry's default install location, else none. */
function resolveForge(): string | null {
  const home = process.env.HOME;
  const candidates = [
    'forge',
    ...(home ? [`${home}/.foundry/bin/forge`] : []),
    '/usr/local/bin/forge',
  ];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

const forgeBin = resolveForge();

/** Run a forge selection and return `test name → status`, across all contracts. */
function forgeResults(args: string[]): Map<string, ForgeResult> {
  const stdout = execFileSync(forgeBin!, ['test', ...args, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.slice(stdout.indexOf('{'))) as ForgeJson;
  const results = new Map<string, ForgeResult>();
  for (const contract of Object.values(parsed)) {
    for (const [name, result] of Object.entries(contract.test_results ?? {})) {
      results.set(name, result);
    }
  }
  return results;
}

function expectAllPass(results: Map<string, ForgeResult>, names: string[]): void {
  // A filter that matches nothing would otherwise "pass" by proving nothing.
  expect(results.size).toBeGreaterThan(0);
  for (const name of names) {
    const result = results.get(name);
    expect(result, `${name} must exist in the Foundry suite`).toBeDefined();
    expect(result!.status, `${name} (${result!.reason ?? 'no reason'})`).toBe('Success');
  }
}

describe.skipIf(!forgeBin)('invariant 2 — dual-control kill switch', () => {
  it('needs the sponsor and the manager, and refuses either one alone', { timeout: 600_000 }, () => {
    const results = forgeResults([
      '--match-contract',
      'AbundanceTreasuryEscrowTest',
      '--match-test',
      'KillSwitch',
    ]);
    expectAllPass(results, [
      'testKillSwitchRequiresBothSponsorAndManager()',
      'testSponsorAloneCannotActivateKillSwitch()',
    ]);
  });
});

describe.skipIf(!forgeBin)('invariant 3 — custody signatures bound to chain, escrow and nonce', () => {
  it('refuses a duplicated signer, a stranger, a replay, another chain and an expired approval', { timeout: 600_000 }, () => {
    const results = forgeResults(['--match-contract', 'EscrowApprovalTest']);
    expectAllPass(results, [
      'testSponsorAndManagerSettleAndNonceIsConsumed()',
      'testSameSignerTwiceIsRefused()',
      'testStrangerSignatureIsRefused()',
      'testNonceCannotBeReplayed()',
      'testApprovalSignedForAnotherChainIsRefused()',
      'testExpiredApprovalIsRefused()',
    ]);
  });
});
