import { describe, expect, it } from 'vitest';
import type { Hex, PublicClient } from 'viem';
import { OnchainPaymentVerifier } from '../../src/payments/onchain-verifier.js';

const USDC_BASE: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TRANSFER_TOPIC: Hex =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const FROM: Hex = '0x1111111111111111111111111111111111111111';
const TO: Hex = '0x2222222222222222222222222222222222222222';
const TX: Hex = '0x0000000000000000000000000000000000000000000000000000000000000001';

function topic(address: Hex): Hex {
  return `0x000000000000000000000000${address.slice(2)}` as Hex;
}

function transferReceipt(blockNumber: bigint) {
  return {
    status: 'success' as const,
    blockNumber,
    transactionHash: TX,
    logs: [
      {
        address: USDC_BASE,
        topics: [TRANSFER_TOPIC, topic(FROM), topic(TO)],
        data: `0x${(1000000).toString(16).padStart(64, '0')}` as Hex,
      },
    ],
  };
}

function stubClient(receiptBlock: bigint, finalizedBlock: bigint | null | Error): PublicClient {
  return {
    getTransactionReceipt: async () => transferReceipt(receiptBlock),
    getBlock: async (args: { blockTag?: string }) => {
      if (args.blockTag !== 'finalized') throw new Error('stub: unexpected blockTag');
      if (finalizedBlock instanceof Error) throw finalizedBlock;
      return { number: finalizedBlock } as never;
    },
  } as unknown as PublicClient;
}

function verifyWith(client: PublicClient) {
  const verifier = new OnchainPaymentVerifier({ chain: 'base', publicClients: { base: client } });
  return verifier.verifyPayment({
    txHash: TX,
    expectedFrom: FROM,
    expectedTo: TO,
    expectedValueMicro: 1000000,
    paymentId: 'pay-finality',
  });
}

describe('OnchainPaymentVerifier — finality tag', () => {
  it('credits a transfer whose block is below the finalized head', async () => {
    const result = await verifyWith(stubClient(100n, 120n));
    expect(result.verified).toBe(true);
    expect(result.confirmedBy).toEqual(['mainnet.base.org']);
  });

  it('credits a transfer that sits exactly at the finalized head', async () => {
    const result = await verifyWith(stubClient(120n, 120n));
    expect(result.verified).toBe(true);
  });

  it('refuses a transfer above the finalized head even when deeply buried', async () => {
    const result = await verifyWith(stubClient(121n, 120n));
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/above the finalized block/);
  });

  it('fails closed when the RPC cannot report a finalized block', async () => {
    const result = await verifyWith(
      stubClient(100n, new Error('the method eth_getBlockByNumber does not exist'))
    );
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/Could not read the finalized block/);
  });

  it('fails closed when the finalized block has no number', async () => {
    const result = await verifyWith(stubClient(100n, null));
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/has no number/);
  });
});
