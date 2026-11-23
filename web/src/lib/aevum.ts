import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  formatUnits,
  http,
  parseUnits,
} from 'viem';

export const AEVUM_CONFIG = {
  chainId: 44005,
  chainIdHex: '0xabe5',
  name: 'QDay Aevum',
  rpcUrl: 'https://rpc-test.qday.info',
  explorerUrl: 'https://explorer-test.qday.info',
  faucetUrl: 'https://faucet.qday.info/en',
  tusd8Contract: '0x456569838f1d43009A91ebA4263147Afd7233483' as `0x${string}`,
  tusd8Decimals: 6,
} as const;

export const qdayAevumChain = defineChain({
  id: AEVUM_CONFIG.chainId,
  name: AEVUM_CONFIG.name,
  nativeCurrency: {
    name: 'Test QDAY',
    symbol: 'tQDAY',
    decimals: 18,
  },
  rpcUrls: {
    default: { http: [AEVUM_CONFIG.rpcUrl] },
  },
  blockExplorers: {
    default: { name: 'QDay Aevum Explorer', url: AEVUM_CONFIG.explorerUrl },
  },
  testnet: true,
});

export const ERC20_TUSD8_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
] as const;

interface EthereumProvider {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

function getInjectedProvider(): EthereumProvider | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { ethereum?: EthereumProvider };
  return w.ethereum ?? null;
}

export function hasInjectedWallet(): boolean {
  return getInjectedProvider() !== null;
}

export const aevumPublicClient = createPublicClient({
  chain: qdayAevumChain,
  transport: http(AEVUM_CONFIG.rpcUrl),
});

export async function switchOrAddAevumNetwork(): Promise<void> {
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error('No EVM wallet detected. Install MetaMask or continue in Instant Sandbox Mode.');
  }
  try {
    await provider.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: AEVUM_CONFIG.chainIdHex }],
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 4902 || String(err).includes('4902') || String(err).includes('Unrecognized chain')) {
      await provider.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: AEVUM_CONFIG.chainIdHex,
            chainName: AEVUM_CONFIG.name,
            nativeCurrency: { name: 'Test QDAY', symbol: 'tQDAY', decimals: 18 },
            rpcUrls: [AEVUM_CONFIG.rpcUrl],
            blockExplorerUrls: [AEVUM_CONFIG.explorerUrl],
          },
        ],
      });
    } else {
      throw err;
    }
  }
}

export async function fetchAevumBalances(address: `0x${string}`): Promise<{
  tqdayBalance: string;
  tusd8Balance: string;
}> {
  try {
    const [nativeWei, tusd8Raw] = await Promise.all([
      aevumPublicClient.getBalance({ address }),
      aevumPublicClient.readContract({
        address: AEVUM_CONFIG.tusd8Contract,
        abi: ERC20_TUSD8_ABI,
        functionName: 'balanceOf',
        args: [address],
      }),
    ]);
    return {
      tqdayBalance: Number(formatUnits(nativeWei, 18)).toFixed(4),
      tusd8Balance: Number(formatUnits(tusd8Raw, AEVUM_CONFIG.tusd8Decimals)).toFixed(2),
    };
  } catch {
    return { tqdayBalance: '0.0000', tusd8Balance: '0.00' };
  }
}

export async function connectAevumWallet(): Promise<{
  address: `0x${string}`;
  chainId: number;
  tqdayBalance: string;
  tusd8Balance: string;
}> {
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error('No browser wallet found. Use Instant Sandbox Mode or install MetaMask.');
  }
  const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as string[];
  if (!accounts || accounts.length === 0) {
    throw new Error('Wallet connection cancelled.');
  }
  await switchOrAddAevumNetwork();
  const address = accounts[0] as `0x${string}`;
  const balances = await fetchAevumBalances(address);
  return {
    address,
    chainId: AEVUM_CONFIG.chainId,
    ...balances,
  };
}

export async function sendLiveTusd8Transfer(
  from: `0x${string}`,
  to: `0x${string}`,
  amountTusd8: string
): Promise<`0x${string}`> {
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error('No injected EVM wallet available for live tUSD8 settlement.');
  }
  await switchOrAddAevumNetwork();
  const walletClient = createWalletClient({
    account: from,
    chain: qdayAevumChain,
    transport: custom(provider),
  });
  const units = parseUnits(amountTusd8, AEVUM_CONFIG.tusd8Decimals);
  return walletClient.writeContract({
    address: AEVUM_CONFIG.tusd8Contract,
    abi: ERC20_TUSD8_ABI,
    functionName: 'transfer',
    args: [to, units],
    chain: qdayAevumChain,
    account: from,
  });
}

export async function signWalletLoginMessage(
  address: `0x${string}`,
  message: string
): Promise<`0x${string}`> {
  const provider = getInjectedProvider();
  if (!provider) {
    throw new Error('No browser wallet found. Install MetaMask or use Sandbox Access.');
  }
  const signature = (await provider.request({
    method: 'personal_sign',
    params: [message, address],
  })) as `0x${string}`;
  if (!signature) {
    throw new Error('Wallet signature was declined.');
  }
  return signature;
}

export function explorerTxUrl(txHash: string): string {
  return `${AEVUM_CONFIG.explorerUrl}/tx/${txHash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${AEVUM_CONFIG.explorerUrl}/address/${address}`;
}
