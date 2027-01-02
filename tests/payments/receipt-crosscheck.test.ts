/**
 * Receipt cross-check — the rule that one RPC is not evidence.
 *
 * A compromised or lying provider can invent a receipt or hide one. These tests
 * pin the disagreement handling, because the failure mode that matters is a
 * verifier that quietly picks the friendlier answer.
 */

import { describe, it, expect } from 'vitest';
import {
  crossCheckOutcome,
  providerLabel,
  reconcileReceipts,
  requireIndependentConfirmations,
  toComparableReceipt,
  type ComparableReceipt,
} from '../../src/payments/receipt-crosscheck.js';

const TX = '0xd48db5d3ac5a132807fdc6881102060605ca7102d39beb891769f92cb7f35722';

function receipt(overrides: Partial<ComparableReceipt> = {}): ComparableReceipt {
  return {
    status: 'success',
    blockNumber: 4_243_337n,
    transactionHash: TX,
    logs: [
      {
        address: '0x456569838f1d43009A91ebA4263147Afd7233483',
        topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
        data: '0x00000000000000000000000000000000000000000000000000000000000f4240',
      },
    ],
    ...overrides,
  };
}

describe('reconcileReceipts', () => {
  it('agrees when two providers describe the same transaction', () => {
    expect(reconcileReceipts(receipt(), receipt())).toEqual({ agreed: true });
  });

  it('agrees when logs arrive in a different order', () => {
    const a = receipt();
    const b = receipt({
      logs: [...a.logs, { address: '0xabc', topics: ['0x1'], data: '0x02' }, { address: '0xdef', topics: ['0x2'], data: '0x03' }],
    });
    const a2 = receipt({
      logs: [{ address: '0xdef', topics: ['0x2'], data: '0x03' }, ...a.logs, { address: '0xabc', topics: ['0x1'], data: '0x02' }],
    });
    expect(reconcileReceipts(a2, b)).toEqual({ agreed: true });
  });

  it('refuses when the providers disagree on status', () => {
    const verdict = reconcileReceipts(receipt(), receipt({ status: 'reverted' }));
    expect(verdict.agreed).toBe(false);
    expect(verdict).toHaveProperty('reason', expect.stringContaining('status'));
  });

  it('refuses when the providers disagree on the block', () => {
    const verdict = reconcileReceipts(receipt(), receipt({ blockNumber: 4_243_338n }));
    expect(verdict.agreed).toBe(false);
    expect(verdict).toHaveProperty('reason', expect.stringContaining('block'));
  });

  it('refuses a receipt for a different transaction', () => {
    const verdict = reconcileReceipts(receipt(), receipt({ transactionHash: `0x${'11'.repeat(32)}` }));
    expect(verdict.agreed).toBe(false);
  });

  it('refuses when one provider hides a log', () => {
    const verdict = reconcileReceipts(receipt(), receipt({ logs: [] }));
    expect(verdict.agreed).toBe(false);
    expect(verdict).toHaveProperty('reason', expect.stringContaining('log count'));
  });

  it('refuses when the log contents differ', () => {
    const tampered = receipt();
    tampered.logs[0].data = '0x0000000000000000000000000000000000000000000000000000000000989680';
    const verdict = reconcileReceipts(receipt(), tampered);
    expect(verdict.agreed).toBe(false);
    expect(verdict).toHaveProperty('reason', expect.stringContaining('event log set'));
  });
});

describe('requireIndependentConfirmations', () => {
  it('accepts one provider when policy asks for one', () => {
    expect(requireIndependentConfirmations(['a.example'], 1)).toEqual({
      ok: true,
      confirmedBy: ['a.example'],
    });
  });

  it('refuses one provider when policy asks for two', () => {
    const outcome = requireIndependentConfirmations(['a.example'], 2);
    expect(outcome.ok).toBe(false);
    expect(outcome).toHaveProperty('reason', expect.stringContaining('requires 2'));
  });
});

describe('crossCheckOutcome', () => {
  const labels = { primary: 'primary.example', secondary: 'secondary.example' };

  it('confirms with one provider when none is configured', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      labels,
      minConfirmations: 1,
    });
    expect(outcome).toEqual({ ok: true, confirmedBy: ['primary.example'] });
  });

  it('refuses when policy needs two and no second provider is configured', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      labels,
      minConfirmations: 2,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome).toHaveProperty('reason', expect.stringContaining('requires 2'));
  });

  it('confirms with two when both agree', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      secondary: { receipt: receipt() },
      labels,
      minConfirmations: 2,
    });
    expect(outcome).toEqual({
      ok: true,
      confirmedBy: ['primary.example', 'secondary.example'],
    });
  });

  it('refuses when the second provider disagrees', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      secondary: { receipt: receipt({ status: 'reverted' }) },
      labels,
      minConfirmations: 1,
    });
    expect(outcome.ok).toBe(false);
  });

  it('refuses when the second provider cannot answer', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      secondary: { error: 'ECONNREFUSED' },
      labels,
      minConfirmations: 1,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome).toHaveProperty('reason', expect.stringContaining('ECONNREFUSED'));
  });
});

describe('provider labels', () => {
  it('reduces an RPC URL to its host for the audit trail', () => {
    expect(providerLabel('https://base.llamarpc.com/v1/secret-key')).toBe('base.llamarpc.com');
    expect(providerLabel('not a url')).toBe('not a url');
  });

  it('normalises a viem receipt into the comparable shape', () => {
    const comparable = toComparableReceipt({
      status: 'success',
      blockNumber: 1n,
      transactionHash: TX,
      logs: [{ address: '0xabc', topics: ['0x1'], data: '0x02' }],
    });
    expect(comparable.logs).toHaveLength(1);
    expect(comparable.blockNumber).toBe(1n);
  });
});


describe('receipt reconciliation hardening', () => {
  it('normalises hex case in event log topics', () => {
    const upper = receipt({
      logs: [{
        address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        topics: ['0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF'],
        data: '0x0000000000000000000000000000000000000000000000000000000000989680',
      }],
    });
    const lower = receipt({
      logs: [{
        address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
        topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
        data: '0x0000000000000000000000000000000000000000000000000000000000989680',
      }],
    });
    expect(reconcileReceipts(upper, lower)).toEqual({ agreed: true });
  });

  it('refuses duplicate provider labels masquerading as independent confirmations', () => {
    const outcome = crossCheckOutcome({
      primary: receipt(),
      secondary: { receipt: receipt() },
      labels: { primary: 'rpc.base.org', secondary: 'RPC.BASE.ORG' },
      minConfirmations: 2,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome).toHaveProperty('reason', expect.stringContaining('distinct independent providers'));

    const dedup = requireIndependentConfirmations(['rpc.base.org', 'rpc.base.org'], 2);
    expect(dedup.ok).toBe(false);
    expect(dedup).toHaveProperty('reason', expect.stringContaining('Only 1 independent RPC'));
  });
});
