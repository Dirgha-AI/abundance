/**
 * The ERC-8004 TypeScript client against the real contracts on a chain.
 *
 * Deploys `contracts/erc8004/*` from their Foundry artifacts onto anvil, then
 * drives them the way a client would: register an agent, read its identity,
 * leave feedback from two clients, read the summary through `ERC8004Client`,
 * open a validation request and read its average. This is what catches an ABI
 * drift between the contract and `src/erc8004/abis.ts`; a stubbed test cannot.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { anvil } from 'viem/chains';
import { ERC8004Client } from '../../src/erc8004/client.js';

const OWNER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const CLIENT_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const SECOND_CLIENT_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;

function artifact(name: string): { abi: unknown[]; bytecode: Hex } {
  const path = fileURLToPath(new URL(`../../out/${name}.sol/${name}.json`, import.meta.url));
  const json = JSON.parse(readFileSync(path, 'utf8')) as { abi: unknown[]; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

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

const available = hasAnvil();

describe.skipIf(!available)('ERC-8004 client against deployed registries', () => {
  let nodeProc: ChildProcess | undefined;
  let rpcUrl: string;
  let identity: Address;
  let reputation: Address;
  let validation: Address;
  let sdk: ERC8004Client;
  let agentId: bigint;
  const owner = privateKeyToAccount(OWNER_PK);
  const client = privateKeyToAccount(CLIENT_PK);
  const secondClient = privateKeyToAccount(SECOND_CLIENT_PK);

  beforeAll(async () => {
    const port = await freePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    nodeProc = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
    const publicClient = createPublicClient({ chain: anvil, transport: http(rpcUrl) });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await publicClient.getBlockNumber();
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    const wallet = createWalletClient({ account: owner, chain: anvil, transport: http(rpcUrl) });
    const deploy = async (name: string, args: unknown[] = []): Promise<Address> => {
      const { abi, bytecode } = artifact(name);
      const hash = await wallet.deployContract({ abi, bytecode, args } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (!receipt.contractAddress) throw new Error(`deploy ${name} failed`);
      return receipt.contractAddress;
    };

    identity = await deploy('IdentityRegistry');
    reputation = await deploy('ReputationRegistry', [identity]);
    validation = await deploy('ValidationRegistry', [identity]);

    sdk = new ERC8004Client({ identityRegistry: identity, reputationRegistry: reputation, validationRegistry: validation }, { rpcUrl });
  }, 120_000);

  afterAll(() => {
    nodeProc?.kill('SIGKILL');
  });

  it('registers an agent and reads it back through the client', async () => {
    const publicClient = createPublicClient({ chain: anvil, transport: http(rpcUrl) });
    const wallet = createWalletClient({ account: owner, chain: anvil, transport: http(rpcUrl) });
    const { abi } = artifact('IdentityRegistry');

    const hash = await wallet.writeContract({
      address: identity,
      abi,
      functionName: 'register',
      args: ['ipfs://agent-0.json'],
    } as never);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const log = receipt.logs
      .map((entry) => {
        try {
          return decodeEventLog({ abi: abi as never, data: entry.data, topics: entry.topics });
        } catch {
          return null;
        }
      })
      .find((decoded) => decoded?.eventName === 'Registered');
    agentId = (log!.args as { agentId: bigint }).agentId;
    expect(agentId).toBe(0n);

    const agent = await sdk.getAgent(agentId);
    expect(agent).not.toBeNull();
    expect(agent!.owner.toLowerCase()).toBe(owner.address.toLowerCase());
    expect(agent!.agentURI).toBe('ipfs://agent-0.json');
    expect(agent!.agentWallet.toLowerCase()).toBe(owner.address.toLowerCase());

    expect(await sdk.getAgent(999n)).toBeNull();
  });

  it('reads a reputation summary over an explicit client set', async () => {
    const { abi } = artifact('ReputationRegistry');
    const publicClient = createPublicClient({ chain: anvil, transport: http(rpcUrl) });

    for (const [account, value, decimals] of [
      [client, 80n, 0],
      [secondClient, 9000n, 2],
    ] as const) {
      const wallet = createWalletClient({ account, chain: anvil, transport: http(rpcUrl) });
      const hash = await wallet.writeContract({
        address: reputation,
        abi,
        functionName: 'giveFeedback',
        args: [agentId, value, decimals, 'quality', '', '', '', keccak256(toBytes('feedback'))],
      } as never);
      await publicClient.waitForTransactionReceipt({ hash });
    }

    const clients = await sdk.getClients(agentId);
    expect(clients.map((address) => address.toLowerCase()).sort()).toEqual(
      [client.address, secondClient.address].map((address) => address.toLowerCase()).sort()
    );

    const summary = await sdk.reputationSummary(agentId, clients);
    expect(summary.count).toBe(2);
    expect(summary.value).toBe(85);
    expect(summary.decimals).toBe(0);

    await expect(sdk.reputationSummary(agentId, [])).rejects.toThrow(/at least one client/);
  });

  it('opens a validation request and reads its average', async () => {
    const { abi } = artifact('ValidationRegistry');
    const publicClient = createPublicClient({ chain: anvil, transport: http(rpcUrl) });
    const ownerWallet = createWalletClient({ account: owner, chain: anvil, transport: http(rpcUrl) });
    const validator = secondClient;
    const requestHash = keccak256(toBytes('validation-1'));

    const requestTx = await ownerWallet.writeContract({
      address: validation,
      abi,
      functionName: 'validationRequest',
      args: [validator.address, agentId, 'ipfs://request.json', requestHash],
    } as never);
    await publicClient.waitForTransactionReceipt({ hash: requestTx });

    const validatorWallet = createWalletClient({ account: validator, chain: anvil, transport: http(rpcUrl) });
    const respondTx = await validatorWallet.writeContract({
      address: validation,
      abi,
      functionName: 'validationResponse',
      args: [requestHash, 90, 'ipfs://response.json', keccak256(toBytes('response')), 'tee'],
    } as never);
    await publicClient.waitForTransactionReceipt({ hash: respondTx });

    const summary = await sdk.validationSummary(agentId, { validators: [validator.address], tag: 'tee' });
    expect(summary.count).toBe(1);
    expect(summary.avgResponse).toBe(90);
  });
});
