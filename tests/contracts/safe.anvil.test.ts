/**
 * A5.2 — the custody Safe on a real chain (anvil).
 *
 * Deploys the 2-of-3 Safe through `scripts/deploy-safe.ts`, then proves the
 * property the card asks for at the chain: nothing moves with one owner's
 * confirmation, and the same transaction executes once a second owner has
 * confirmed. Skipped when Foundry or anvil is not installed.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEther,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvil, baseSepolia } from 'viem/chains';
import Safe from '@safe-global/protocol-kit';
import { deploySafe } from '../../scripts/deploy-safe.js';

const OWNER_1 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const OWNER_2 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const OWNER_3 = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;

function hasAnvil(): boolean {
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

const anvilAvailable = hasAnvil();
const FORK_URL = process.env.SAFE_ANVIL_FORK_URL ?? 'https://sepolia.base.org';

async function forkReachable(): Promise<boolean> {
  try {
    const res = await fetch(FORK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const reachable = anvilAvailable ? await forkReachable() : false;

describe.skipIf(!reachable)('A5.2 custody Safe on an anvil fork of Base Sepolia', () => {
  let nodeProc: ChildProcess | undefined;
  let rpcUrl: string;
  let safeAddress: Address;
  let publicClient: ReturnType<typeof createPublicClient>;
  const owner1 = privateKeyToAccount(OWNER_1);
  const owner2 = privateKeyToAccount(OWNER_2);
  const owner3 = privateKeyToAccount(OWNER_3);

  beforeAll(async () => {
    void resolve(dirname(fileURLToPath(import.meta.url)));
    const port = await freePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    nodeProc = spawn(
      'anvil',
      ['--fork-url', FORK_URL, '--chain-id', '84532', '--port', String(port), '--silent'],
      { stdio: 'ignore' }
    );
    publicClient = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });

    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await publicClient.getBlockNumber();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const deployed = await deploySafe({
      rpcUrl,
      owners: [owner1.address, owner2.address, owner3.address],
      deployerPrivateKey: OWNER_1,
    });
    safeAddress = deployed.address;

    // Fund the Safe itself: this Anvil fork runs anvil's default (pre-funded)
    // accounts, so a transfer out of the Safe proves the threshold, not a loan.
    const funder = createWalletClient({ account: owner1, chain: baseSepolia, transport: http(rpcUrl) });
    const fundTx = await funder.sendTransaction({
      to: safeAddress,
      value: parseEther('1'),
    });
    await publicClient.waitForTransactionReceipt({ hash: fundTx });
  }, 120_000);

  afterAll(() => {
    nodeProc?.kill('SIGKILL');
  });

  it('deploys 3 owners with threshold 2 and real bytecode', async () => {
    const code = await publicClient.getBytecode({ address: safeAddress });
    expect(code && code.length > 2).toBe(true);

    const safe = await Safe.init({ provider: rpcUrl, safeAddress });
    const owners = (await safe.getOwners()).map((o) => o.toLowerCase());
    expect(owners.sort()).toEqual([owner1.address, owner2.address, owner3.address].map((o) => o.toLowerCase()).sort());
    expect(await safe.getThreshold()).toBe(2);
  });

  it('needs two confirmations before a cap change executes', async () => {
    const recipient = '0x00000000000000000000000000000000000000e1' as Address;
    const amount = parseEther('0.25');
    const before = await publicClient.getBalance({ address: recipient });

    const safe1 = await Safe.init({ provider: rpcUrl, signer: OWNER_1, safeAddress });
    const safe2 = await Safe.init({ provider: rpcUrl, signer: OWNER_2, safeAddress });

    const tx = await safe1.createTransaction({
      transactions: [{ to: recipient, value: amount.toString(), data: '0x' }],
    });

    // One owner is not enough: the Safe refuses to execute a 1-of-2 signature.
    const signedOnce = await safe1.signTransaction(tx);
    await expect(safe1.executeTransaction(signedOnce)).rejects.toThrow();

    // The second owner's confirmation makes the same transaction executable.
    // `executeTransaction` resolves with the transaction hash, not a receipt, so
    // waiting for it is what makes the balance below deterministic under load.
    const signedTwice = await safe2.signTransaction(signedOnce);
    const submitted = await safe1.executeTransaction(signedTwice);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: submitted.hash as Hex });
    expect(receipt.status).toBe('success');

    const after = await publicClient.getBalance({ address: recipient });
    expect(after - before).toBe(amount);
  }, 120_000);
});
