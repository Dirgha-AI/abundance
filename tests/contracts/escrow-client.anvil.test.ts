/**
 * A3.1 — the typed escrow client against a real chain.
 *
 * Starts `anvil`, deploys `MockTusd8` and `AbundanceTreasuryEscrow` from the
 * Foundry artifacts, then drives the client over JSON-RPC: a policy read, the
 * one-key x402 settlement, a refusal that carries the contract's reason, the
 * dual-signed settlement (digest agreement, success, nonce replay), the
 * chain binding, and the task escrow lock/settle split. Skipped when Foundry
 * is not installed.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  hashTypedData,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import { createEscrowClient, EscrowWriteError, type EscrowClient } from '../../src/contracts/escrow-client.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ESCROW_ARTIFACT = 'out/AbundanceTreasuryEscrow.sol/AbundanceTreasuryEscrow.json';
const TOKEN_ARTIFACT = 'out/AbundanceTreasuryEscrow.t.sol/MockTusd8.json';

const SPONSOR_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const MANAGER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const WORKER_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;
const BENEFICIARY_PK = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' as const;

const ENTITY_ID = keccak256(toHex('entity-anvil'));
const JOB_ID = keccak256(toHex('job-anvil'));
const PER_TX_CAP = 10_000_000n;
const UTC_DAY_CAP = 100_000_000n;

const ALLOWLIST_TYPES = {
  PayeeAllowlistChange: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'allowed', type: 'bool' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

function hasFoundry(): boolean {
  try {
    execFileSync('anvil', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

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

const foundry = hasFoundry();

describe.skipIf(!foundry)('A3.1 typed escrow client on anvil', () => {
  let nodeProc: ChildProcess | undefined;
  let rpcUrl: string;
  let escrowAddress: Address;
  let tokenAddress: Address;
  let escrowAbi: Abi;
  let tokenAbi: Abi;
  let publicClient: ReturnType<typeof createPublicClient>;
  let chain: typeof anvil;
  let client: EscrowClient;
  let managerWallet: WalletClient;

  const sponsor = privateKeyToAccount(SPONSOR_PK);
  const manager = privateKeyToAccount(MANAGER_PK);
  const worker = privateKeyToAccount(WORKER_PK);
  const beneficiary = privateKeyToAccount(BENEFICIARY_PK);

  const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));
  const walletFor = (account: ReturnType<typeof privateKeyToAccount>) =>
    createWalletClient({ account, chain, transport: http(rpcUrl) });

  async function tokenBalance(who: Address): Promise<bigint> {
    return (await publicClient.readContract({
      address: tokenAddress,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [who],
    })) as bigint;
  }

  /** The allowlist can only be widened by both control keys, so sign with each. */
  async function allowlistWorker(): Promise<void> {
    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrowAddress,
    } as const;
    const message = {
      entityId: ENTITY_ID,
      payee: worker.address,
      allowed: true,
      nonce: 1n,
      deadline: nowSeconds() + 3600n,
    };
    const sponsorSignature = await sponsor.signTypedData({
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message,
    });
    const managerSignature = await managerWallet.signTypedData({
      account: manager,
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message,
    });
    const sponsorWallet = walletFor(sponsor);
    const hash = await sponsorWallet.writeContract({
      address: escrowAddress,
      abi: escrowAbi,
      functionName: 'setPayeeAllowlist',
      args: [
        ENTITY_ID,
        worker.address,
        true,
        message.nonce,
        message.deadline,
        sponsorSignature,
        managerSignature,
      ],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash });
  }

  beforeAll(async () => {
    const port = await freePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    chain = { ...anvil, rpcUrls: { default: { http: [rpcUrl] } } };
    nodeProc = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });

    publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
    let up = false;
    for (let i = 0; i < 100 && !up; i += 1) {
      try {
        await publicClient.getBlockNumber();
        up = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!up) throw new Error('anvil did not answer on ' + rpcUrl);

    const token = readArtifact(TOKEN_ARTIFACT);
    tokenAbi = token.abi;
    const escrowArtifact = readArtifact(ESCROW_ARTIFACT);
    escrowAbi = escrowArtifact.abi;
    const sponsorWallet = walletFor(sponsor);

    const tokenHash = await sponsorWallet.deployContract({
      abi: tokenAbi,
      bytecode: token.bytecode,
      args: [],
      chain,
      account: sponsor,
    });
    tokenAddress = (await publicClient.waitForTransactionReceipt({ hash: tokenHash })).contractAddress as Address;

    const escrowHash = await sponsorWallet.deployContract({
      abi: escrowAbi,
      bytecode: escrowArtifact.bytecode,
      args: [tokenAddress, beneficiary.address, beneficiary.address],
      chain,
      account: sponsor,
    });
    escrowAddress = (await publicClient.waitForTransactionReceipt({ hash: escrowHash })).contractAddress as Address;

    const incorporate = await sponsorWallet.writeContract({
      address: escrowAddress,
      abi: escrowAbi,
      functionName: 'incorporateEntity',
      args: [ENTITY_ID, manager.address, beneficiary.address, PER_TX_CAP, UTC_DAY_CAP],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: incorporate });

    const fund = await sponsorWallet.writeContract({
      address: tokenAddress,
      abi: tokenAbi,
      functionName: 'mint',
      args: [sponsor.address, 1_000_000_000n],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: fund });

    const approve = await sponsorWallet.writeContract({
      address: tokenAddress,
      abi: tokenAbi,
      functionName: 'approve',
      args: [escrowAddress, 1_000_000_000n],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: approve });

    managerWallet = walletFor(manager);
    client = createEscrowClient({
      address: escrowAddress,
      chainId: chain.id,
      chain,
      publicClient,
      walletClient: sponsorWallet,
    });

    await allowlistWorker();
  }, 120_000);

  afterAll(() => {
    nodeProc?.kill('SIGTERM');
  });

  it('reads the policy the escrow stores', async () => {
    const policy = await client.getPolicy(ENTITY_ID);
    expect(policy.exists).toBe(true);
    expect(policy.sponsoringMember).toBe(sponsor.address);
    expect(policy.managerAgent).toBe(manager.address);
    expect(policy.perTxCap).toBe(PER_TX_CAP);
    expect(policy.utcDayCap).toBe(UTC_DAY_CAP);
    expect(policy.killSwitchActive).toBe(false);
  });

  it('settles a one-key x402 payment and records the spend', async () => {
    const before = await tokenBalance(worker.address);
    const receipt = await client.settleX402Payment({
      entityId: ENTITY_ID,
      paymentId: keccak256(toHex('payment-hot')),
      payee: worker.address,
      amount: 1_000_000n,
    });
    expect(receipt.receipt.status).toBe('success');
    expect((await tokenBalance(worker.address)) - before).toBe(1_000_000n);
    expect((await client.getPolicy(ENTITY_ID)).utcDaySpent).toBe(1_000_000n);
  });

  it('refuses a payee that is not allowlisted, naming the escrow reason', async () => {
    const stranger = keccak256(toHex('stranger'));
    const strangerAddress = `0x${stranger.slice(-40)}` as Address;
    const error = await client
      .settleX402Payment({
        entityId: ENTITY_ID,
        paymentId: keccak256(toHex('payment-stranger')),
        payee: strangerAddress,
        amount: 1_000n,
      })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(EscrowWriteError);
    expect((error as EscrowWriteError).reason).toBe('PAYEE_NOT_ALLOWLISTED');
  });

  it('signs the same approval digest the escrow verifies, then refuses the replay', async () => {
    const approval = {
      entityId: ENTITY_ID,
      paymentId: keccak256(toHex('payment-approval')),
      payee: worker.address,
      amount: 2_000_000n,
      nonce: 7n,
      deadline: nowSeconds() + 3600n,
    };
    const typedData = client.approvalTypedData(approval);
    const localDigest = hashTypedData({
      domain: typedData.domain,
      types: typedData.types,
      primaryType: typedData.primaryType,
      message: typedData.message,
    });
    const onchainDigest = (await publicClient.readContract({
      address: escrowAddress,
      abi: escrowAbi,
      functionName: 'paymentApprovalDigest',
      args: [approval.entityId, approval.paymentId, approval.payee, approval.amount, approval.nonce, approval.deadline],
    })) as Hex;
    expect(localDigest).toBe(onchainDigest);

    const sponsorSignature = await client.signPaymentApproval(approval);
    const managerSignature = await managerWallet.signTypedData({
      account: manager,
      domain: typedData.domain,
      types: typedData.types,
      primaryType: typedData.primaryType,
      message: typedData.message,
    });

    const before = await tokenBalance(worker.address);
    const receipt = await client.settleX402PaymentWithApproval({
      ...approval,
      sponsorSignature,
      managerSignature,
    });
    expect(receipt.receipt.status).toBe('success');
    expect((await tokenBalance(worker.address)) - before).toBe(2_000_000n);

    const replay = await client
      .settleX402PaymentWithApproval({ ...approval, sponsorSignature, managerSignature })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect((replay as EscrowWriteError).reason).toBe('NONCE_USED');
  });

  it('refuses a wallet on another chain instead of signing for the wrong one', async () => {
    const wrongChain = createEscrowClient({
      address: escrowAddress,
      chainId: chain.id + 1,
      chain,
      publicClient,
      walletClient: walletFor(sponsor),
    });
    const error = await wrongChain
      .settleX402Payment({
        entityId: ENTITY_ID,
        paymentId: keccak256(toHex('payment-wrong-chain')),
        payee: worker.address,
        amount: 1_000n,
      })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(error).toBeInstanceOf(EscrowWriteError);
    expect((error as Error).message).toContain('chain');
  });

  it('locks a task escrow and settles it 70/20/10', async () => {
    const lock = await client.lockTaskEscrow({
      jobId: JOB_ID,
      entityId: ENTITY_ID,
      worker: worker.address,
      amount: 3_000_000n,
      deadline: nowSeconds() + 3600n,
    });
    expect(lock.receipt.status).toBe('success');

    const workerBefore = await tokenBalance(worker.address);
    const beneficiaryBefore = await tokenBalance(beneficiary.address);
    const commitment = keccak256(toHex('output-anvil'));
    const settle = await client.settleTaskEscrow({ jobId: JOB_ID, outputCommitment: commitment });
    expect(settle.receipt.status).toBe('success');
    expect((await tokenBalance(worker.address)) - workerBefore).toBe(2_100_000n);
    expect((await tokenBalance(beneficiary.address)) - beneficiaryBefore).toBe(900_000n);
  });
});
