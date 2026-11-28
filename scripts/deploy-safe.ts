/**
 * A5.2 — deploy the 2-of-3 Safe that holds an entity's custody authority.
 *
 * The Safe is v1.4.1, has three owners and `threshold` 2, and is deployed to
 * whichever chain the RPC names. This script does the deploy only; moving an
 * escrow's control keys behind the Safe is a separate, reviewed transaction
 * (see docs/CUSTODY.md — the escrow exposes no admin role today).
 *
 * Usage:
 *   SAFE_OWNERS=0x..,0x..,0x.. \
 *   BASE_SEPOLIA_RPC_URL=https://sepolia.base.org \
 *   DEPLOYER_PRIVATE_KEY=0x.. \
 *   node --experimental-strip-types scripts/deploy-safe.ts
 *
 * Prints the Safe address and the confirmation receipt hash as JSON.
 */
import Safe from '@safe-global/protocol-kit';
import {
  createPublicClient,
  createWalletClient,
  http,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export interface DeploySafeOptions {
  rpcUrl: string;
  owners: Address[];
  threshold?: number;
  deployerPrivateKey: Hex;
}

export interface DeployedSafe {
  address: Address;
  owners: Address[];
  threshold: number;
  transactionHash: Hex;
}

export async function deploySafe(options: DeploySafeOptions): Promise<DeployedSafe> {
  const threshold = options.threshold ?? 2;
  if (options.owners.length !== 3) {
    throw new Error(`A custody Safe has exactly three owners, got ${options.owners.length}`);
  }
  if (threshold !== 2) {
    throw new Error(`A custody Safe has threshold 2 of 3, got ${threshold}`);
  }

  const account = privateKeyToAccount(options.deployerPrivateKey);
  const protocolKit = await Safe.init({
    provider: options.rpcUrl,
    signer: options.deployerPrivateKey,
    predictedSafe: {
      safeAccountConfig: {
        owners: options.owners,
        threshold,
      },
    },
  });

  const deployment = await protocolKit.createSafeDeploymentTransaction();
  const publicClient = createPublicClient({ transport: http(options.rpcUrl) });
  const walletClient = createWalletClient({
    account,
    transport: http(options.rpcUrl),
  });

  const chainId = await publicClient.getChainId();
  const transactionHash = await walletClient.sendTransaction({
    to: deployment.to as Address,
    value: BigInt(deployment.value),
    data: deployment.data as Hex,
    chain: {
      id: chainId,
      name: `chain-${chainId}`,
      nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [options.rpcUrl] } },
    },
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: transactionHash });
  if (receipt.status !== 'success') {
    throw new Error(`Safe deployment reverted: ${transactionHash}`);
  }

  const deployed = await Safe.init({ provider: options.rpcUrl, safeAddress: await protocolKit.getAddress() });
  return {
    address: (await deployed.getAddress()) as Address,
    owners: (await deployed.getOwners()) as Address[],
    threshold: await deployed.getThreshold(),
    transactionHash,
  };
}

const isMain = process.argv[1] && process.argv[1].endsWith('deploy-safe.ts');
if (isMain) {
  const owners = (process.env.SAFE_OWNERS ?? '')
    .split(',')
    .map((owner) => owner.trim())
    .filter(Boolean) as Address[];
  const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL ?? process.env.BASE_RPC_URL;
  const deployerPrivateKey = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
  if (!rpcUrl || !deployerPrivateKey) {
    console.error('Set BASE_SEPOLIA_RPC_URL (or BASE_RPC_URL) and DEPLOYER_PRIVATE_KEY, plus SAFE_OWNERS.');
    process.exit(2);
  }
  deploySafe({ rpcUrl, owners, deployerPrivateKey })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
