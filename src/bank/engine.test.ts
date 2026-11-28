import test from 'node:test';
import assert from 'node:assert/strict';
import { AbundanceBankEngine, compute702010Split, formatTusd8, toMicroTusd8 } from './engine.js';
import { createBankRouter } from '../routes/bank.js';

test('compute702010Split conserves exact 6-decimal tUSD8 total with zero dust loss', () => {
  for (const amount of [100, 333.33, 400, 1.000001, 9999.99]) {
    const micro = toMicroTusd8(amount);
    const split = compute702010Split(micro);
    assert.equal(split.workerMicro + split.protocolMicro + split.treasuryMicro, micro);
    assert.equal(split.workerMicro, Math.floor((micro * 7000) / 10000));
    assert.equal(split.protocolMicro, Math.floor((micro * 2000) / 10000));
  }
  assert.equal(formatTusd8(toMicroTusd8(400)), '400.00');
});

test('Delaware AIC Kill Switch blocks x402 payments and payroll until disarmed', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  bank.updateEntityPolicy('ent-helios-aic', { killSwitchActive: true });

  const blocked = await bank.settleX402Payment({
    resourceId: 'mkt-charge-bay-12',
    entityId: 'ent-helios-aic',
    agentId: 'agt-amr-07',
  });
  assert.equal(blocked.settled, false);
  assert.match(blocked.reason ?? '', /Kill Switch/i);

  const payroll = await bank.runPayrollCycle('ent-helios-aic');
  assert.equal(payroll.executed.length, 0);
  assert.ok(payroll.blocked.length > 0);

  // Disarm and verify settlement succeeds
  bank.updateEntityPolicy('ent-helios-aic', { killSwitchActive: false });
  const settled = await bank.settleX402Payment({
    resourceId: 'mkt-charge-bay-12',
    entityId: 'ent-helios-aic',
    agentId: 'agt-amr-07',
  });
  assert.equal(settled.settled, true);
  assert.ok(settled.transaction.txHash.startsWith('0x'));
});

test('Per-transaction cap rejects oversized escrow locks', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const res = await bank.createEscrowJob({
    entityId: 'ent-helios-aic',
    payerAgentId: 'agt-helios-cfo',
    workerName: 'Mega Cluster',
    workerAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
    description: 'Oversized job',
    amountTusd8: 1500, // exceeds default 1000 perTxLimit
  });
  assert.equal(res.created, false);
  assert.match(res.reason ?? '', /Per-Transaction Cap/i);
});

test('Escrow lifecycle settles 70/20/10 after commit-reveal and supports dispute refunds', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const before = bank.getEntity('ent-helios-aic').tusd8BalanceMicro;

  const locked = await bank.createEscrowJob({
    entityId: 'ent-helios-aic',
    payerAgentId: 'agt-helios-cfo',
    workerName: 'GPU Worker',
    workerAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
    description: 'Model distillation run',
    amountTusd8: 200,
  });
  assert.equal(locked.created, true);
  assert.ok(locked.escrow);
  assert.equal(bank.getEntity('ent-helios-aic').tusd8BalanceMicro, before - toMicroTusd8(200));

  bank.advanceEscrow(locked.escrow.id, 'execute');
  bank.advanceEscrow(locked.escrow.id, 'verify');
  const settled = bank.advanceEscrow(locked.escrow.id, 'settle');
  assert.equal(settled.status, 'settled');
  assert.equal(settled.split.workerMicro, toMicroTusd8(140));
  assert.equal(settled.split.protocolMicro, toMicroTusd8(40));
  assert.equal(settled.split.treasuryMicro, toMicroTusd8(20));

  // Dispute + refund path
  const disputeJob = await bank.createEscrowJob({
    entityId: 'ent-helios-aic',
    payerAgentId: 'agt-helios-cfo',
    workerName: 'Flaky Worker',
    workerAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
    description: 'Unreliable batch',
    amountTusd8: 100,
  });
  assert.ok(disputeJob.escrow);
  const afterLock = bank.getEntity('ent-helios-aic').tusd8BalanceMicro;
  bank.advanceEscrow(disputeJob.escrow.id, 'dispute');
  bank.advanceEscrow(disputeJob.escrow.id, 'refund');
  assert.equal(bank.getEntity('ent-helios-aic').tusd8BalanceMicro, afterLock + toMicroTusd8(100));
});

test('HTTP x402 gateway returns genuine 402 Payment Required then 200 OK with X-PAYMENT', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const app = createBankRouter(bank);

  // Obtain a scoped sandbox_operator token (sandbox settlement requires auth now).
  const sandboxLogin = await app.request('/api/auth/sandbox', { method: 'POST' });
  assert.equal(sandboxLogin.status, 200);
  const { token: sandboxToken } = (await sandboxLogin.json()) as { token: string };

  // Step 1: Unpaid request returns HTTP 402 + challenge header (public, no funds moved)
  const unpaid = await app.request('/api/x402/resource/mkt-charge-bay-12');
  assert.equal(unpaid.status, 402);
  const headerChallenge = unpaid.headers.get('X-PAYMENT-REQUIRED');
  assert.ok(headerChallenge);
  const challenge = JSON.parse(headerChallenge);
  assert.equal(challenge.chainId, 44005);
  assert.equal(challenge.tokenSymbol, 'tUSD8');

  // Step 2: Paid retry with sandbox_operator token returns HTTP 200 + receipt
  const paid = await app.request('/api/x402/resource/mkt-charge-bay-12', {
    headers: {
      Authorization: `Bearer ${sandboxToken}`,
      'X-PAYMENT': JSON.stringify({
        paymentId: challenge.paymentId,
        entityId: 'ent-helios-aic',
        agentId: 'agt-amr-07',
        settlementMode: 'sandbox',
      }),
    },
  });
  assert.equal(paid.status, 200);
  const body = (await paid.json()) as { settled: boolean; receipt: { txHash: string } };
  assert.equal(body.settled, true);
  assert.ok(body.receipt.txHash.startsWith('0x'));
});

test('x402 settlement without authentication is rejected (drain fix)', async () => {
  const bank = AbundanceBankEngine.withDemoState();
  const app = createBankRouter(bank);
  const unpaid = await app.request('/api/x402/resource/mkt-charge-bay-12');
  const challenge = JSON.parse(unpaid.headers.get('X-PAYMENT-REQUIRED')!);

  const before = bank.getEntity('ent-helios-aic').tusd8BalanceMicro;
  const unauth = await app.request('/api/x402/resource/mkt-charge-bay-12', {
    headers: {
      'X-PAYMENT': JSON.stringify({
        paymentId: challenge.paymentId,
        entityId: 'ent-helios-aic',
        agentId: 'agt-amr-07',
        settlementMode: 'sandbox',
      }),
    },
  });
  assert.equal(unauth.status, 401);
  assert.equal(bank.getEntity('ent-helios-aic').tusd8BalanceMicro, before);
});
