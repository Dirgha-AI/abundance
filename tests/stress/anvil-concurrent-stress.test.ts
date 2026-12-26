/**
 * Concurrent-spend stress against a real EVM node (anvil).
 *
 *   npx vitest run tests/stress/anvil-concurrent-stress.test.ts
 *
 * Anvil runs with `--block-time 1`, so every scenario submits its transactions
 * concurrently and they land in the same block (or the next one). The test
 * records how many settled, how many reverted, the block distribution, and
 * whether any cap was breached. Evidence is written to
 * results/anvil-concurrent-stress.json.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUTPUT = process.env.PROOF_PACK_OUTPUT ?? resolve(process.cwd(), 'artifacts/proof-pack/anvil-concurrent-stress.json');
const ESCROW_ARTIFACT = 'out/AbundanceTreasuryEscrow.sol/AbundanceTreasuryEscrow.json';
const TOKEN_ARTIFACT = 'out/AbundanceTreasuryEscrow.t.sol/MockTusd8.json';

const ENTITY_ID = keccak256(toHex('entity-anvil-stress'));
const PER_TX = 1_000n * 10n ** 18n;
const DAY_CAP = 3_000n * 10n ** 18n;
const E18 = 10n ** 18n;

const ALLOWLIST_TYPES = {
  PayeeAllowlistChange: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'allowed', type: 'bool' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
const CAP_TYPES = {
  CapChange: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'perTxCap', type: 'uint256' },
    { name: 'utcDayCap', type: 'uint256' },
    { name: 'hotPathCap', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;
const PAYMENT_TYPES = {
  PaymentApproval: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'paymentId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function hasAnvil(): boolean {
  try {
    execFileSync('anvil', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function readArtifact(path: string): { abi: Abi; bytecode: Hex } {
  if (!existsSync(resolve(repoRoot, path))) {
    execFileSync('forge', ['build'], { cwd: repoRoot, stdio: 'ignore', timeout: 300_000 });
  }
  const artifact = JSON.parse(readFileSync(resolve(repoRoot, path), 'utf8')) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: artifact.abi, bytecode: artifact.bytecode.object };
}

interface ScenarioRecord {
  id: string;
  title: string;
  intents: number;
  sent: number;
  sendErrors: number;
  succeeded: number;
  reverted: number;
  blocks: Record<string, number>;
  cap: Record<string, unknown>;
  breached: boolean;
  verdict: 'PASS' | 'FAIL';
  notes: string[];
}

const records: ScenarioRecord[] = [];

describe.skipIf(!hasAnvil())('concurrent-spend stress — anvil', () => {
  let nodeProc: ChildProcess | undefined;
  let rpcUrl: string;
  let publicClient: PublicClient;
  let chain: typeof anvil;
  let escrowAbi: Abi;
  let tokenAbi: Abi;
  let escrowBytecode: Hex;
  let tokenBytecode: Hex;

  const accounts = Array.from({ length: 10 }, (_, i) =>
    mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: i })
  );
  const sponsor = accounts[0];
  const manager = accounts[1];
  const worker = accounts[2];
  const beneficiary = accounts[3];

  const walletFor = (account: (typeof accounts)[number]): WalletClient =>
    createWalletClient({ account, chain, transport: http(rpcUrl) });

  const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));

  async function deployEscrow(): Promise<{ escrow: Address; token: Address }> {
    const sponsorWallet = walletFor(sponsor);
    const tokenHash = await sponsorWallet.deployContract({
      abi: tokenAbi,
      bytecode: tokenBytecode,
      args: [],
    });
    const tokenReceipt = await publicClient.waitForTransactionReceipt({ hash: tokenHash });
    const token = tokenReceipt.contractAddress as Address;

    const escrowHash = await sponsorWallet.deployContract({
      abi: escrowAbi,
      bytecode: escrowBytecode,
      args: [token, accounts[8].address, accounts[9].address],
    });
    const escrowReceipt = await publicClient.waitForTransactionReceipt({ hash: escrowHash });
    const escrow = escrowReceipt.contractAddress as Address;

    // Fund every account and approve the escrow from every account (one tx per
    // account per round, submitted concurrently so the setup takes two blocks).
    const mintHashes = await Promise.all(
      accounts.map((account) =>
        walletFor(account).writeContract({
          address: token,
          abi: tokenAbi,
          functionName: 'mint',
          args: [account.address, 100_000n * E18],
        })
      )
    );
    await Promise.all(mintHashes.map((hash) => publicClient.waitForTransactionReceipt({ hash })));
    const approveHashes = await Promise.all(
      accounts.map((account) =>
        walletFor(account).writeContract({
          address: token,
          abi: tokenAbi,
          functionName: 'approve',
          args: [escrow, 2n ** 256n - 1n],
        })
      )
    );
    await Promise.all(approveHashes.map((hash) => publicClient.waitForTransactionReceipt({ hash })));

    const sponsorWallet2 = walletFor(sponsor);
    const incHash = await sponsorWallet2.writeContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'incorporateEntity',
      args: [ENTITY_ID, manager.address, beneficiary.address, PER_TX, DAY_CAP],
    });
    await publicClient.waitForTransactionReceipt({ hash: incHash });

    const deadline = nowSeconds() + 3600n;
    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrow,
    } as const;
    const allowlistMessage = {
      entityId: ENTITY_ID,
      payee: worker.address,
      allowed: true,
      nonce: 1n,
      deadline,
    };
    const allowlistSponsorSig = await sponsor.signTypedData({
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message: allowlistMessage,
    });
    const allowlistManagerSig = await manager.signTypedData({
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message: allowlistMessage,
    });
    const allowHash = await sponsorWallet2.writeContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'setPayeeAllowlist',
      args: [ENTITY_ID, worker.address, true, 1n, deadline, allowlistSponsorSig, allowlistManagerSig],
    });
    await publicClient.waitForTransactionReceipt({ hash: allowHash });

    return { escrow, token };
  }

  async function setCaps(
    escrow: Address,
    perTx: bigint,
    dayCap: bigint,
    hotPath: bigint,
    nonce: bigint
  ): Promise<void> {
    const deadline = nowSeconds() + 3600n;
    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrow,
    } as const;
    const message = { entityId: ENTITY_ID, perTxCap: perTx, utcDayCap: dayCap, hotPathCap: hotPath, nonce, deadline };
    const sponsorSig = await sponsor.signTypedData({
      domain,
      types: CAP_TYPES,
      primaryType: 'CapChange',
      message,
    });
    const managerSig = await manager.signTypedData({
      domain,
      types: CAP_TYPES,
      primaryType: 'CapChange',
      message,
    });
    const hash = await walletFor(sponsor).writeContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'setCaps',
      args: [ENTITY_ID, perTx, dayCap, hotPath, nonce, deadline, sponsorSig, managerSig],
    });
    await publicClient.waitForTransactionReceipt({ hash });
  }

  async function readEntity(escrow: Address): Promise<{
    perTxCap: bigint;
    utcDayCap: bigint;
    hotPathCap: bigint;
    utcDaySpent: bigint;
  }> {
    const raw = (await publicClient.readContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'entities',
      args: [ENTITY_ID],
    })) as readonly unknown[];
    return {
      perTxCap: raw[3] as bigint,
      utcDayCap: raw[4] as bigint,
      hotPathCap: raw[5] as bigint,
      utcDaySpent: raw[6] as bigint,
    };
  }

  async function tokenBalance(token: Address, who: Address): Promise<bigint> {
    return (await publicClient.readContract({
      address: token,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [who],
    })) as bigint;
  }

  interface SendPlan {
    account: (typeof accounts)[number];
    to: Address;
    data: Hex;
    nonce: number;
  }

  async function fireConcurrent(plans: SendPlan[]): Promise<{
    sent: number;
    sendErrors: number;
    succeeded: number;
    reverted: number;
    blocks: Record<string, number>;
    errorMessages: string[];
  }> {
    const settled = await Promise.allSettled(
      plans.map((plan) =>
        walletFor(plan.account).sendTransaction({
          to: plan.to,
          data: plan.data,
          nonce: plan.nonce,
          gas: 600_000n,
        })
      )
    );
    const hashes: Hex[] = [];
    const errorMessages: string[] = [];
    for (const s of settled) {
      if (s.status === 'fulfilled') hashes.push(s.value);
      else errorMessages.push(String(s.reason).slice(0, 160));
    }
    const receipts = await Promise.all(
      hashes.map((hash) => publicClient.waitForTransactionReceipt({ hash }))
    );
    const blocks: Record<string, number> = {};
    let succeeded = 0;
    let reverted = 0;
    for (const receipt of receipts) {
      const key = String(receipt.blockNumber);
      blocks[key] = (blocks[key] ?? 0) + 1;
      if (receipt.status === 'success') succeeded += 1;
      else reverted += 1;
    }
    return {
      sent: hashes.length,
      sendErrors: settled.length - hashes.length,
      succeeded,
      reverted,
      blocks,
      errorMessages,
    };
  }

  async function pendingNonce(account: (typeof accounts)[number]): Promise<number> {
    return publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
  }

  beforeAll(async () => {
    if (!existsSync(resolve(repoRoot, ESCROW_ARTIFACT))) {
      throw new Error(`Missing ${ESCROW_ARTIFACT}; run forge test first`);
    }
    escrowAbi = readArtifact(ESCROW_ARTIFACT).abi;
    escrowBytecode = readArtifact(ESCROW_ARTIFACT).bytecode;
    tokenAbi = readArtifact(TOKEN_ARTIFACT).abi;
    tokenBytecode = readArtifact(TOKEN_ARTIFACT).bytecode;

    const port = await freePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    nodeProc = spawn('anvil', ['--port', String(port), '--block-time', '1', '--silent'], {
      stdio: 'ignore',
    });
    chain = { ...anvil, id: 31337, rpcUrls: { default: { http: [rpcUrl] } } };
    publicClient = createPublicClient({ chain, transport: http(rpcUrl), pollingInterval: 200 });

    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await publicClient.getBlockNumber();
        break;
      } catch {
        if (Date.now() > deadline) throw new Error('anvil did not start');
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }, 60_000);

  afterAll(async () => {
    mkdirSync(dirname(OUTPUT), { recursive: true });
    writeFileSync(
      OUTPUT,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          node: process.version,
          anvil: 'anvil --block-time 1',
          scenarios: records,
          breachedScenarios: records.filter((r) => r.breached).map((r) => r.id),
        },
        null,
        2
      )
    );
    if (nodeProc) {
      nodeProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!nodeProc.killed) nodeProc.kill('SIGKILL');
    }
  });

  it('A1 — 40 concurrent single-key settlements of 200 tUSD8 against perTx 1000 / day 3000', { timeout: 120_000 }, async () => {
    const { escrow, token } = await deployEscrow();
    const workerBefore = await tokenBalance(token, worker.address);
    const plans: SendPlan[] = [];
    // onlySponsorOrManager: the sponsor (account 0) and the manager (account 1)
    // are the only two keys that can call settleX402Payment.
    for (let i = 0; i < 2; i++) {
      const account = accounts[i];
      const base = await pendingNonce(account);
      for (let k = 0; k < 20; k++) {
        const idx = i * 20 + k;
        plans.push({
          account,
          to: escrow,
          nonce: base + k,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'settleX402Payment',
            args: [ENTITY_ID, keccak256(toHex(`a1-payment-${idx}`)), worker.address, 200n * E18],
          }),
        });
      }
    }
    const out = await fireConcurrent(plans);
    const entity = await readEntity(escrow);
    const workerBal = (await tokenBalance(token, worker.address)) - workerBefore;
    const breached =
      out.succeeded !== 15 ||
      out.reverted !== 25 ||
      entity.utcDaySpent !== DAY_CAP ||
      entity.utcDaySpent > entity.utcDayCap ||
      workerBal !== DAY_CAP;
    records.push({
      id: 'A1',
      title: '40 concurrent single-key settlements of 200 tUSD8 (perTx 1000, day 3000)',
      intents: 40,
      sent: out.sent,
      sendErrors: out.sendErrors,
      succeeded: out.succeeded,
      reverted: out.reverted,
      blocks: out.blocks,
      cap: {
        perTxCap: entity.perTxCap.toString(),
        utcDayCap: entity.utcDayCap.toString(),
        utcDaySpent: entity.utcDaySpent.toString(),
        workerBalance: workerBal.toString(),
        expectedSucceeded: 15,
      },
      breached,
      verdict: breached ? 'FAIL' : 'PASS',
      notes: out.errorMessages.slice(0, 3),
    });
    expect(breached).toBe(false);
  });

  it('A2 — one dual-signed approval (same nonce) relayed by 10 accounts concurrently', { timeout: 120_000 }, async () => {
    const { escrow, token } = await deployEscrow();
    const deadline = nowSeconds() + 3600n;
    const paymentId = keccak256(toHex('a2-payment'));
    const amount = 100n * E18;
    const nonce = 7n;
    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrow,
    } as const;
    const message = { entityId: ENTITY_ID, paymentId, payee: worker.address, amount, nonce, deadline };
    const sponsorSig = await sponsor.signTypedData({
      domain,
      types: PAYMENT_TYPES,
      primaryType: 'PaymentApproval',
      message,
    });
    const managerSig = await manager.signTypedData({
      domain,
      types: PAYMENT_TYPES,
      primaryType: 'PaymentApproval',
      message,
    });
    const data = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'settleX402PaymentWithApproval',
      args: [ENTITY_ID, paymentId, worker.address, amount, nonce, deadline, sponsorSig, managerSig],
    });
    const plans: SendPlan[] = [];
    for (let i = 0; i < 10; i++) {
      const account = accounts[i];
      plans.push({ account, to: escrow, nonce: await pendingNonce(account), data });
    }
    const workerBefore = await tokenBalance(token, worker.address);
    const out = await fireConcurrent(plans);
    const entity = await readEntity(escrow);
    const workerBal = (await tokenBalance(token, worker.address)) - workerBefore;
    const nonceUsed = (await publicClient.readContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'approvalNonceUsed',
      args: [ENTITY_ID, nonce],
    })) as boolean;
    const breached =
      out.succeeded !== 1 || out.reverted !== 9 || workerBal !== amount || entity.utcDaySpent !== amount || !nonceUsed;
    records.push({
      id: 'A2',
      title: 'Same dual-signed approval (nonce 7) relayed by 10 accounts concurrently',
      intents: 10,
      sent: out.sent,
      sendErrors: out.sendErrors,
      succeeded: out.succeeded,
      reverted: out.reverted,
      blocks: out.blocks,
      cap: {
        workerBalance: workerBal.toString(),
        utcDaySpent: entity.utcDaySpent.toString(),
        approvalNonceUsed: nonceUsed,
        expectedSucceeded: 1,
      },
      breached,
      verdict: breached ? 'FAIL' : 'PASS',
      notes: out.errorMessages.slice(0, 3),
    });
    expect(breached).toBe(false);
  });

  it('A3 — 20 concurrent escrow locks of 200 tUSD8 against the day cap', { timeout: 120_000 }, async () => {
    const { escrow, token } = await deployEscrow();
    const plans: SendPlan[] = [];
    for (let i = 0; i < 2; i++) {
      const account = accounts[i];
      const base = await pendingNonce(account);
      for (let k = 0; k < 10; k++) {
        const idx = i * 10 + k;
        plans.push({
          account,
          to: escrow,
          nonce: base + k,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'lockTaskEscrow',
            args: [
              keccak256(toHex(`a3-job-${idx}`)),
              ENTITY_ID,
              worker.address,
              200n * E18,
              nowSeconds() + 86_400n,
            ],
          }),
        });
      }
    }
    const out = await fireConcurrent(plans);
    const entity = await readEntity(escrow);
    const totalEscrowed = (await publicClient.readContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'totalEscrowed',
    })) as bigint;
    const solvency = (await publicClient.readContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'solvency',
    })) as readonly [bigint, bigint, boolean];
    const escrowBalance = await tokenBalance(token, escrow);
    const breached =
      out.succeeded !== 15 ||
      out.reverted !== 5 ||
      entity.utcDaySpent !== DAY_CAP ||
      totalEscrowed !== DAY_CAP ||
      escrowBalance !== DAY_CAP ||
      solvency[2] !== true;
    records.push({
      id: 'A3',
      title: '20 concurrent escrow locks of 200 tUSD8 (perTx 1000, day 3000)',
      intents: 20,
      sent: out.sent,
      sendErrors: out.sendErrors,
      succeeded: out.succeeded,
      reverted: out.reverted,
      blocks: out.blocks,
      cap: {
        utcDaySpent: entity.utcDaySpent.toString(),
        totalEscrowed: totalEscrowed.toString(),
        escrowBalance: escrowBalance.toString(),
        solvent: solvency[2],
        expectedSucceeded: 15,
      },
      breached,
      verdict: breached ? 'FAIL' : 'PASS',
      notes: out.errorMessages.slice(0, 3),
    });
    expect(breached).toBe(false);
  });

  it('A4 — same paymentId with two distinct nonces: exactly one settles', { timeout: 120_000 }, async () => {
    const { escrow, token } = await deployEscrow();
    const deadline = nowSeconds() + 3600n;
    const paymentId = keccak256(toHex('a4-shared-payment-id'));
    const amount = 100n * E18;
    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrow,
    } as const;
    const plans: SendPlan[] = [];
    for (let i = 0; i < 2; i++) {
      const nonce = 50n + BigInt(i);
      const message = { entityId: ENTITY_ID, paymentId, payee: worker.address, amount, nonce, deadline };
      const sponsorSig = await sponsor.signTypedData({
        domain,
        types: PAYMENT_TYPES,
        primaryType: 'PaymentApproval',
        message,
      });
      const managerSig = await manager.signTypedData({
        domain,
        types: PAYMENT_TYPES,
        primaryType: 'PaymentApproval',
        message,
      });
      plans.push({
        account: accounts[4 + i],
        to: escrow,
        nonce: await pendingNonce(accounts[4 + i]),
        data: encodeFunctionData({
          abi: escrowAbi,
          functionName: 'settleX402PaymentWithApproval',
          args: [ENTITY_ID, paymentId, worker.address, amount, nonce, deadline, sponsorSig, managerSig],
        }),
      });
    }
    const workerBefore = await tokenBalance(token, worker.address);
    const out = await fireConcurrent(plans);
    const workerBal = (await tokenBalance(token, worker.address)) - workerBefore;
    const entity = await readEntity(escrow);
    const breached = out.succeeded !== 1 || out.reverted !== 1 || workerBal !== amount || entity.utcDaySpent !== amount;
    records.push({
      id: 'A4',
      title: 'Same paymentId, two distinct nonces: exactly one settles',
      intents: 2,
      sent: out.sent,
      sendErrors: out.sendErrors,
      succeeded: out.succeeded,
      reverted: out.reverted,
      blocks: out.blocks,
      cap: {
        workerBalance: workerBal.toString(),
        utcDaySpent: entity.utcDaySpent.toString(),
        expectedSucceeded: 1,
      },
      breached,
      verdict: breached ? 'FAIL' : 'PASS',
      notes: ['paymentId is a single-use key per entity on chain across both settlement paths.'],
    });
    expect(breached).toBe(false);
  });

  it('A5 — hotPathCap 50 bounds both settleX402Payment and lockTaskEscrow', { timeout: 120_000 }, async () => {
    const { escrow, token } = await deployEscrow();
    await setCaps(escrow, PER_TX, DAY_CAP, 50n * E18, 10n);

    const settlePlans: SendPlan[] = [];
    for (let i = 0; i < 2; i++) {
      const account = accounts[i];
      const base = await pendingNonce(account);
      for (let k = 0; k < 5; k++) {
        const idx = i * 5 + k;
        settlePlans.push({
          account,
          to: escrow,
          nonce: base + k,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'settleX402Payment',
            args: [ENTITY_ID, keccak256(toHex(`a5-settle-${idx}`)), worker.address, 100n * E18],
          }),
        });
      }
    }
    const settleOut = await fireConcurrent(settlePlans);

    const lockOverPlans: SendPlan[] = [];
    for (let i = 0; i < 2; i++) {
      const account = accounts[i];
      const base = await pendingNonce(account);
      for (let k = 0; k < 5; k++) {
        const idx = i * 5 + k;
        lockOverPlans.push({
          account,
          to: escrow,
          nonce: base + k,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'lockTaskEscrow',
            args: [
              keccak256(toHex(`a5-lock-over-${idx}`)),
              ENTITY_ID,
              worker.address,
              200n * E18,
              nowSeconds() + 86_400n,
            ],
          }),
        });
      }
    }
    const lockOverOut = await fireConcurrent(lockOverPlans);

    const lockAtCapPlans: SendPlan[] = [];
    for (let i = 0; i < 2; i++) {
      const account = accounts[i];
      const base = await pendingNonce(account);
      for (let k = 0; k < 5; k++) {
        const idx = i * 5 + k;
        lockAtCapPlans.push({
          account,
          to: escrow,
          nonce: base + k,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'lockTaskEscrow',
            args: [
              keccak256(toHex(`a5-lock-at-${idx}`)),
              ENTITY_ID,
              worker.address,
              50n * E18,
              nowSeconds() + 86_400n,
            ],
          }),
        });
      }
    }
    const lockAtCapOut = await fireConcurrent(lockAtCapPlans);
    const entity = await readEntity(escrow);
    const totalEscrowed = (await publicClient.readContract({
      address: escrow,
      abi: escrowAbi,
      functionName: 'totalEscrowed',
    })) as bigint;
    const breached =
      settleOut.succeeded !== 0 ||
      settleOut.reverted !== 10 ||
      lockOverOut.succeeded !== 0 ||
      lockOverOut.reverted !== 10 ||
      lockAtCapOut.succeeded !== 10 ||
      lockAtCapOut.reverted !== 0 ||
      entity.utcDaySpent !== 500n * E18 ||
      totalEscrowed !== 500n * E18;
    records.push({
      id: 'A5',
      title: 'hotPathCap 50: 10 settles of 100 and 10 locks of 200 all refused; 10 locks of 50 all succeed',
      intents: 30,
      sent: settleOut.sent + lockOverOut.sent + lockAtCapOut.sent,
      sendErrors: settleOut.sendErrors + lockOverOut.sendErrors + lockAtCapOut.sendErrors,
      succeeded: settleOut.succeeded + lockOverOut.succeeded + lockAtCapOut.succeeded,
      reverted: settleOut.reverted + lockOverOut.reverted + lockAtCapOut.reverted,
      blocks: { ...settleOut.blocks, ...lockOverOut.blocks, ...lockAtCapOut.blocks },
      cap: {
        hotPathCap: entity.hotPathCap.toString(),
        settleSucceeded: settleOut.succeeded,
        settleReverted: settleOut.reverted,
        lockOverSucceeded: lockOverOut.succeeded,
        lockOverReverted: lockOverOut.reverted,
        lockAtCapSucceeded: lockAtCapOut.succeeded,
        lockAtCapReverted: lockAtCapOut.reverted,
        utcDaySpent: entity.utcDaySpent.toString(),
        totalEscrowed: totalEscrowed.toString(),
      },
      breached,
      verdict: breached ? 'FAIL' : 'PASS',
      notes: ['lockTaskEscrow enforces hotPathCap like settleX402Payment.'],
    });
    expect(breached).toBe(false);
  });
});
