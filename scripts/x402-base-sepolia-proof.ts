/**
 * A2.4 — a real x402 v2 settlement on Base Sepolia, or the exact reason it cannot happen.
 *
 * Run:  npx tsx scripts/x402-base-sepolia-proof.ts
 *
 * It exercises the production code path (`X402V2Adapter`), not a copy of it: the same
 * `acceptsFor` requirements, the same SDK verify, the same facilitator settle. What it cannot
 * manufacture is money: the payer needs Base Sepolia USDC and the facilitator needs Base Sepolia
 * ETH for gas. Without those keys it prints what is missing and exits 2 rather than claiming a
 * settlement.
 *
 * Env:
 *   BASE_SEPOLIA_RPC_URL          RPC for chain 84532 (default: https://sepolia.base.org)
 *   X402_PAYER_PRIVATE_KEY        key holding Base Sepolia USDC — signs the EIP-3009 authorization
 *   X402_FACILITATOR_PRIVATE_KEY  key holding Base Sepolia ETH — broadcasts the settlement
 *   X402_PROOF_PAYEE              recipient (default: the facilitator address)
 *   X402_PROOF_AMOUNT             amount in 6-decimal units (default: 10000 = 0.01 USDC)
 */

import { createPublicClient, createWalletClient, formatUnits, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import type { PaymentPayload } from '@x402/core/types';
import { getChain, resolveRpcUrl } from '../src/config/chains.js';
import { X402V2Adapter } from '../src/payments/x402-v2.js';
import type { X402Challenge } from '../src/bank/types.js';

const CHAIN_KEY = 'base-sepolia';
const TRANSFER_WITH_AUTHORIZATION = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const ERC20_BALANCE_ABI = parseAbi(['function balanceOf(address owner) view returns (uint256)']);

function line(label: string, value: string) {
  console.log(`  ${label.padEnd(28)} ${value}`);
}

function keyFromEnv(name: string): Hex | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${name} is not a 0x-prefixed 32-byte key`);
  return raw as Hex;
}

async function main() {
  const chain = getChain(CHAIN_KEY);
  const rpcUrl = resolveRpcUrl(chain);
  const usdc = chain.tokens.USDC.address as Address;
  const amount = BigInt(process.env.X402_PROOF_AMOUNT ?? '10000');

  const publicClient = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });
  const payerKey = keyFromEnv('X402_PAYER_PRIVATE_KEY');
  const facilitatorKey = keyFromEnv('X402_FACILITATOR_PRIVATE_KEY');
  const payer = payerKey ? privateKeyToAccount(payerKey) : undefined;
  const facilitator = facilitatorKey ? privateKeyToAccount(facilitatorKey) : undefined;

  const walletClient = facilitator
    ? createWalletClient({ account: facilitator, chain: baseSepolia, transport: http(rpcUrl) })
    : undefined;

  console.log(`x402 v2 settlement proof — ${chain.name} (chain id ${chain.chainId})`);
  line('rpc', rpcUrl);
  line('settlement token', usdc);

  // 1. The chain answers, and it is the chain we think it is.
  const chainId = await publicClient.getChainId();
  line('rpc reports chain id', String(chainId));
  if (chainId !== chain.chainId) {
    throw new Error(`RPC answered for chain ${chainId}, expected ${chain.chainId}: ${rpcUrl}`);
  }

  const tokenCode = await publicClient.getCode({ address: usdc });
  line('USDC bytecode', tokenCode && tokenCode !== '0x' ? `${(tokenCode.length - 2) / 2} bytes` : 'MISSING');
  if (!tokenCode || tokenCode === '0x') throw new Error(`No contract at ${usdc} on chain ${chainId}`);

  // 2. The real adapter: same requirements, same EIP-712 domain, same verify and settle.
  const adapter = new X402V2Adapter({
    chain: CHAIN_KEY,
    publicClient,
    walletClient,
    rpcUrl,
    accepts: [{ chain: CHAIN_KEY, symbol: 'USDC' }],
  });

  const capability = await adapter.assertSupported();
  line('EIP-3009 support', capability.evidence);
  line('facilitator can broadcast', adapter.canSettleOnchain() ? 'yes' : 'no (no key)');

  const payee = (process.env.X402_PROOF_PAYEE ?? facilitator?.address ?? payer?.address) as Address | undefined;
  if (!payee) throw new Error('Set X402_PROOF_PAYEE (or a key) so there is a recipient');

  const challenge = {
    protocol: 'x402-aevum/1.0',
    paymentId: `pay-proof-${Date.now()}`,
    resourceId: 'a2.4-base-sepolia-proof',
    resourceTitle: 'A2.4 Base Sepolia settlement proof',
    chainId: chain.chainId,
    network: chain.caip2,
    tokenSymbol: 'tUSD8',
    tokenContract: usdc,
    decimals: chain.tokens.USDC.decimals,
    amountMicro: Number(amount),
    amountFormatted: formatUnits(amount, 6),
    payeeName: 'A2.4 proof payee',
    payeeAddress: payee,
    payeeErc8004Id: 'proof',
  } as unknown as X402Challenge;

  const [requirements] = await adapter.acceptsFor(challenge);
  console.log('  requirements advertised by acceptsFor:');
  console.log(
    JSON.stringify(
      { network: requirements.network, asset: requirements.asset, payTo: requirements.payTo, amount: requirements.amount, extra: requirements.extra },
      null,
      2
    )
      .split('\n')
      .map((l) => `    ${l}`)
      .join('\n')
  );

  // 3. Balances: the part no script can conjure.
  const usdcBalance = async (owner?: Address) =>
    owner ? publicClient.readContract({ address: usdc, abi: ERC20_BALANCE_ABI, functionName: 'balanceOf', args: [owner] }) : BigInt(0);
  const payerUsdc = await usdcBalance(payer?.address);
  const facilitatorUsdc = await usdcBalance(facilitator?.address);
  const facilitatorGas = facilitator ? await publicClient.getBalance({ address: facilitator.address }) : BigInt(0);

  if (payer) line('payer', `${payer.address} — ${formatUnits(payerUsdc, 6)} USDC`);
  if (facilitator) line('facilitator', `${facilitator.address} — ${formatUnits(facilitatorGas, 18)} ETH gas`);

  const missing: string[] = [];
  if (!payerKey) missing.push('X402_PAYER_PRIVATE_KEY (a key holding Base Sepolia USDC)');
  if (!facilitatorKey) missing.push('X402_FACILITATOR_PRIVATE_KEY (a key holding Base Sepolia ETH for gas)');
  if (payer && payerUsdc < amount) missing.push(`${formatUnits(amount, 6)} USDC on the payer (has ${formatUnits(payerUsdc, 6)})`);
  if (facilitator && facilitatorGas === BigInt(0)) missing.push('Base Sepolia ETH on the facilitator for gas');

  if (missing.length) {
    console.error('\nBLOCKED — no settlement was attempted. Missing:');
    for (const item of missing) console.error(`  - ${item}`);
    console.error('\nGet them from:');
    console.error('  Base Sepolia ETH (gas)   https://portal.cdp.coinbase.com/products/faucet  (Base Sepolia)');
    console.error('  Base Sepolia USDC        https://faucet.circle.com  (network: Base Sepolia)');
    console.error('\nThen rerun: npx tsx scripts/x402-base-sepolia-proof.ts');
    process.exit(2);
  }

  // 4. Sign the EIP-3009 authorization exactly as a client would.
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: payer!.address,
    to: requirements.payTo as Address,
    value: String(requirements.amount),
    validAfter: String(now - 60),
    validBefore: String(now + 600),
    nonce: (`0x${Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')}`) as Hex,
  };

  const signature = await payer!.signTypedData({
    domain: {
      name: String(requirements.extra.name),
      version: String(requirements.extra.version),
      chainId: chain.chainId,
      verifyingContract: requirements.asset as Address,
    },
    types: TRANSFER_WITH_AUTHORIZATION,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });

  const payload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { signature, authorization },
  };

  // 5. Verify, then settle — both through the production adapter.
  const verification = await adapter.verifyPayment(payload, requirements);
  line('verified', verification.valid ? `yes (payer ${verification.payer})` : `no — ${verification.reason}`);
  if (!verification.valid) process.exit(1);

  const settlement = await adapter.settlePayment(payload, requirements);
  if (!settlement.success || !settlement.txHash) {
    line('settled', `no — ${settlement.reason ?? 'no transaction hash'}`);
    process.exit(1);
  }

  const receipt = await publicClient.waitForTransactionReceipt({ hash: settlement.txHash as Hex });
  line('settled', `yes, block ${receipt.blockNumber}, status ${receipt.status}`);
  line('tx', settlement.txHash);
  line('explorer', `${chain.explorer}/tx/${settlement.txHash}`);
  process.exit(receipt.status === 'success' ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(`\nFAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
