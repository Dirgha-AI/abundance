/**
 * A3.2 — the first run, end to end, in one command.
 *
 * Run:  npm run demo:first-run            (with the Anvil leg when Foundry is installed)
 *       npm run demo:first-run -- --no-anvil
 *
 * Boots the real bank router in-process, then walks a new developer's five
 * steps: create an entity, fund it, register an agent session key with caps,
 * publish an x402 resource, and pay it. Every step goes through the HTTP routes
 * with a bearer token, prints what it produced, and asserts the precondition it
 * needs. The payment settles in the sandbox ledger; when Foundry is present the
 * same amount is also settled on a local Anvil chain through the typed escrow
 * client (`src/contracts/escrow-client.ts`), so the balance delta is shown for
 * both books. Exits non-zero at the first step that fails, naming it.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import { AbundanceBankEngine } from '../src/bank/engine.js';
import { BankAuthService } from '../src/bank/auth.js';
import { ComplianceService } from '../src/compliance/service.js';
import { createBankRouter } from '../src/routes/bank.js';
import { createEscrowClient } from '../src/contracts/escrow-client.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRICE_TUSD8 = 25;
const PRICE_MICRO = BigInt(PRICE_TUSD8) * 1_000_000n;

const withAnvil = !process.argv.includes('--no-anvil');

function step(n: number, title: string): void {
  console.log(`\n[${n}/5] ${title}`);
}

function ok(detail: string): void {
  console.log(`      ok  ${detail}`);
}

function fail(n: number, title: string, detail: string): never {
  console.error(`\nFAILED at step ${n} — ${title}\n      ${detail}`);
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* Anvil leg                                                           */
/* ------------------------------------------------------------------ */

const SPONSOR_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const MANAGER_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const SELLER_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;
const BENEFICIARY_PK = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' as const;

const ALLOWLIST_TYPES = {
  PayeeAllowlistChange: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'allowed', type: 'bool' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

function foundryAvailable(): boolean {
  try {
    execFileSync('anvil', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function artifact(path: string): { abi: Abi; bytecode: Hex } {
  if (!existsSync(resolve(repoRoot, path))) {
    execFileSync('forge', ['build'], { cwd: repoRoot, stdio: 'ignore', timeout: 300_000 });
  }
  const json = JSON.parse(readFileSync(resolve(repoRoot, path), 'utf8')) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

interface AnvilResult {
  sellerGainMicro: bigint;
  stop: () => void;
}

async function runAnvilLeg(sponsorMember: string): Promise<AnvilResult> {
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const chain = { ...anvil, rpcUrls: { default: { http: [rpcUrl] } } };
  let proc: ChildProcess | undefined = spawn('anvil', ['--port', String(port), '--silent'], {
    stdio: 'ignore',
  });

  const sponsor = privateKeyToAccount(SPONSOR_PK);
  const manager = privateKeyToAccount(MANAGER_PK);
  const seller = privateKeyToAccount(SELLER_PK);
  const beneficiary = privateKeyToAccount(BENEFICIARY_PK);
  const walletFor = (account: ReturnType<typeof privateKeyToAccount>) =>
    createWalletClient({ account, chain, transport: http(rpcUrl) });

  try {
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
    let up = false;
    for (let i = 0; i < 100 && !up; i += 1) {
      try {
        await publicClient.getBlockNumber();
        up = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!up) throw new Error(`anvil did not answer on ${rpcUrl}`);
    ok(`anvil chain ${await publicClient.getChainId()} on ${rpcUrl}`);

    const token = artifact('out/AbundanceTreasuryEscrow.t.sol/MockTusd8.json');
    const escrowArtifact = artifact('out/AbundanceTreasuryEscrow.sol/AbundanceTreasuryEscrow.json');
    const sponsorWallet = walletFor(sponsor);

    const tokenHash = await sponsorWallet.deployContract({
      abi: token.abi,
      bytecode: token.bytecode,
      args: [],
      chain,
      account: sponsor,
    });
    const tokenAddress = (await publicClient.waitForTransactionReceipt({ hash: tokenHash }))
      .contractAddress as Address;

    const escrowHash = await sponsorWallet.deployContract({
      abi: escrowArtifact.abi,
      bytecode: escrowArtifact.bytecode,
      args: [tokenAddress, beneficiary.address, beneficiary.address],
      chain,
      account: sponsor,
    });
    const escrowAddress = (await publicClient.waitForTransactionReceipt({ hash: escrowHash }))
      .contractAddress as Address;
    ok(`escrow ${escrowAddress}, mock tUSD8 ${tokenAddress}`);

    const entityId = keccak256(toHex(`smoke-${sponsorMember}`));
    const incorporate = await sponsorWallet.writeContract({
      address: escrowAddress,
      abi: escrowArtifact.abi,
      functionName: 'incorporateEntity',
      args: [entityId, manager.address, beneficiary.address, 100_000_000n, 1_000_000_000n],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: incorporate });

    const mint = await sponsorWallet.writeContract({
      address: tokenAddress,
      abi: token.abi,
      functionName: 'mint',
      args: [sponsor.address, 1_000_000_000n],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: mint });
    const approve = await sponsorWallet.writeContract({
      address: tokenAddress,
      abi: token.abi,
      functionName: 'approve',
      args: [escrowAddress, 1_000_000_000n],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: approve });

    const domain = {
      name: 'Abundance Treasury Escrow',
      version: '1',
      chainId: chain.id,
      verifyingContract: escrowAddress,
    } as const;
    const message = {
      entityId,
      payee: seller.address,
      allowed: true,
      nonce: 1n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
    };
    const sponsorSignature = await sponsor.signTypedData({
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message,
    });
    const managerSignature = await manager.signTypedData({
      domain,
      types: ALLOWLIST_TYPES,
      primaryType: 'PayeeAllowlistChange',
      message,
    });
    const allowlist = await sponsorWallet.writeContract({
      address: escrowAddress,
      abi: escrowArtifact.abi,
      functionName: 'setPayeeAllowlist',
      args: [entityId, seller.address, true, 1n, message.deadline, sponsorSignature, managerSignature],
      chain,
      account: sponsor,
    });
    await publicClient.waitForTransactionReceipt({ hash: allowlist });

    const client = createEscrowClient({
      address: escrowAddress,
      chainId: chain.id,
      chain,
      publicClient,
      walletClient: sponsorWallet,
    });

    const sellerBefore = (await publicClient.readContract({
      address: tokenAddress,
      abi: token.abi,
      functionName: 'balanceOf',
      args: [seller.address],
    })) as bigint;
    const receipt = await client.settleX402Payment({
      entityId,
      paymentId: keccak256(toHex(`smoke-${Date.now()}`)),
      payee: seller.address,
      amount: PRICE_MICRO,
    });
    const sellerAfter = (await publicClient.readContract({
      address: tokenAddress,
      abi: token.abi,
      functionName: 'balanceOf',
      args: [seller.address],
    })) as bigint;
    ok(`on-chain settlement ${receipt.hash}`);
    return {
      sellerGainMicro: sellerAfter - sellerBefore,
      stop: () => {
        proc?.kill('SIGTERM');
        proc = undefined;
      },
    };
  } catch (error) {
    proc?.kill('SIGTERM');
    proc = undefined;
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* The five steps                                                      */
/* ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const bank = new AbundanceBankEngine();
  const auth = new BankAuthService();
  const comp = new ComplianceService(null as never);
  const app = createBankRouter(bank, auth, undefined, comp, { allowClientSandbox: true });

  const setup = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'first-run@abundance.local',
      password: 'first-run-password',
      displayName: 'First Run',
    }),
  });
  if (setup.status !== 201) fail(0, 'boot the daemon', `auth setup returned ${setup.status}`);
  const { token } = (await setup.json()) as { token: string };
  const csrfToken = setup.headers.get('X-CSRF-Token') ?? '';
  const authHeaders = {
    authorization: `Bearer ${token}`,
    'x-csrf-token': csrfToken,
    'content-type': 'application/json',
  };
  ok('daemon router booted, admin session issued');

  // 1 — create the entity
  step(1, 'Create an entity (the payer)');
  const created = await app.request('/api/bank/entities', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      legalName: 'First Run Robotics AIC',
      sponsoringMember: 'First Run Sponsor',
      managerAgentName: 'First Run Operator',
      initialCapitalTusd8: 100,
      perTxLimitTusd8: 50,
      dailySpendLimitTusd8: 200,
    }),
  });
  if (created.status !== 201) fail(1, 'Create an entity', await created.text());
  const payer = (await created.json()) as {
    entity: { id: string; tusd8BalanceMicro: number };
    managerAgent: { agentId: string; walletAddress: string };
  };
  const payerId = payer.entity.id;
  const payerAgentId = payer.managerAgent.agentId;
  ok(`entity ${payerId}`);
  ok(`agent ${payerAgentId} (${payer.managerAgent.walletAddress})`);
  ok(`balance ${(payer.entity.tusd8BalanceMicro / 1e6).toFixed(2)} tUSD8`);

  // 2 — fund it
  step(2, 'Fund the entity');
  const funded = await app.request(`/api/bank/entities/${payerId}/policy`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ depositTusd8: 150 }),
  });
  if (funded.status !== 200) fail(2, 'Fund the entity', await funded.text());
  const fundedEntity = (await funded.json()) as { entity: { tusd8BalanceMicro: number } };
  const payerBalance = fundedEntity.entity.tusd8BalanceMicro;
  if (payerBalance < Number(PRICE_MICRO) * 2) fail(2, 'Fund the entity', `balance ${payerBalance} too low`);
  ok(`balance ${(payerBalance / 1e6).toFixed(2)} tUSD8 after a 150 tUSD8 top-up`);

  // 3 — register an agent session key with caps
  step(3, 'Register an agent session key with caps');
  const sessionKey = await app.request('/api/bank/session-keys', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      entityId: payerId,
      agentId: payerAgentId,
      sessionSigner: payer.managerAgent.walletAddress,
      smartAccountAddress: payer.managerAgent.walletAddress,
      maxPerTxMicro: 30_000_000,
      dailyLimitMicro: 100_000_000,
      expiresAt: Date.now() + 86_400_000,
      approvedTargets: [],
    }),
  });
  if (sessionKey.status !== 201) fail(3, 'Register an agent session key', await sessionKey.text());
  const key = (await sessionKey.json()) as { key: { id: string; maxPerTxMicro: number } };
  ok(`session key ${key.key.id}, max ${(key.key.maxPerTxMicro / 1e6).toFixed(2)} tUSD8 per tx`);

  // 4 — publish an x402 resource from a second entity (the seller)
  step(4, 'Publish an x402 resource');
  const sellerCreated = await app.request('/api/bank/entities', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      legalName: 'First Run Sensor Co',
      sponsoringMember: 'Sensor Sponsor',
      managerAgentName: 'Sensor Seller',
      initialCapitalTusd8: 0,
      perTxLimitTusd8: 10,
      dailySpendLimitTusd8: 100,
    }),
  });
  if (sellerCreated.status !== 201) fail(4, 'Publish an x402 resource', await sellerCreated.text());
  const seller = (await sellerCreated.json()) as {
    entity: { id: string };
    managerAgent: { agentId: string; walletAddress: string };
  };
  const listing = await app.request('/api/bank/market/listings', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      entityId: seller.entity.id,
      agentId: seller.managerAgent.agentId,
      title: 'Stereo depth frame',
      description: 'One calibrated depth frame per job',
      category: 'robotics',
      priceTusd8: PRICE_TUSD8,
      unit: 'per frame',
    }),
  });
  if (listing.status !== 201) fail(4, 'Publish an x402 resource', await listing.text());
  const published = (await listing.json()) as { listing: { id: string; endpointPath: string; priceMicro: number } };
  ok(`listing ${published.listing.id} at ${PRICE_TUSD8} tUSD8, sold at ${published.listing.endpointPath}`);

  // 5 — the agent pays it
  step(5, 'The agent pays for the resource');
  const allowlisted = await app.request(`/api/bank/entities/${payerId}/policy`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ addAllowlistPayee: seller.managerAgent.walletAddress }),
  });
  if (allowlisted.status !== 200) fail(5, 'Pay the resource', await allowlisted.text());
  ok(`payee ${seller.managerAgent.walletAddress} allowlisted (the escrow refuses strangers)`);

  const firstTry = await app.request(published.listing.endpointPath, { headers: authHeaders });
  if (firstTry.status !== 402) fail(5, 'Pay the resource', `expected 402, got ${firstTry.status}`);
  const challenge = (await firstTry.json()) as { challenge: { paymentId: string; amountMicro: number } };
  ok(`402 challenge ${challenge.challenge.paymentId} for ${(challenge.challenge.amountMicro / 1e6).toFixed(2)} tUSD8`);

  const paid = await app.request(published.listing.endpointPath, {
    method: 'GET',
    headers: {
      ...authHeaders,
      'x-payment': JSON.stringify({
        paymentId: challenge.challenge.paymentId,
        entityId: payerId,
        agentId: payerAgentId,
        settlementMode: 'sandbox',
      }),
    },
  });
  if (paid.status !== 200) fail(5, 'Pay the resource', await paid.text());
  const receipt = (await paid.json()) as {
    receipt: { protocol: string; amountFormatted: string };
    transaction: { txHash: string };
  };
  ok(`settled ${receipt.receipt.amountFormatted} tUSD8 (${receipt.receipt.protocol}), tx ${receipt.transaction.txHash}`);

  const after = bank.getSnapshot().entities.find((entity) => entity.id === payerId);
  const ledgerDelta = payerBalance - (after?.tusd8BalanceMicro ?? payerBalance);
  if (ledgerDelta !== Number(PRICE_MICRO)) {
    fail(5, 'Pay the resource', `ledger debited ${ledgerDelta}, expected ${PRICE_MICRO}`);
  }

  let anvilDelta: bigint | undefined;
  let stopAnvil: (() => void) | undefined;
  if (withAnvil && foundryAvailable()) {
    console.log('\n[on-chain leg] Settling the same 25 tUSD8 through the escrow on Anvil');
    const result = await runAnvilLeg(payer.managerAgent.walletAddress);
    anvilDelta = result.sellerGainMicro;
    stopAnvil = result.stop;
  }
  stopAnvil?.();

  console.log('\nFirst run complete.');
  console.log(`  ledger:   payer debited ${(Number(ledgerDelta) / 1e6).toFixed(2)} tUSD8 for a ${PRICE_TUSD8} tUSD8 resource`);
  if (anvilDelta !== undefined) {
    console.log(`  on-chain: seller gained ${(Number(anvilDelta) / 1e6).toFixed(2)} tUSD8 on Anvil (escrow settlement)`);
  } else {
    console.log('  on-chain: skipped (Foundry not installed; run with Foundry for the Anvil leg)');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
