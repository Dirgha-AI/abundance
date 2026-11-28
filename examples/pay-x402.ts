/**
 * A3.4 — the payer's side, as a runnable example.
 *
 * Usage:
 *   npx tsx --tsconfig tsconfig.runtime.json examples/pay-x402.ts \
 *     --url http://127.0.0.1:3000/api/x402/resource/<id> \
 *     --token <bearer> --key 0x<32-byte key>
 *
 * What it does, in order:
 *   1. GET the resource and read the 402 challenge (`PAYMENT-REQUIRED` header).
 *   2. Pick the requirement for the chain the key's address is meant to pay on.
 *   3. Sign an EIP-3009 `TransferWithAuthorization` with the SDK's exact-EVM client
 *      scheme (the payer needs no gas and no funded account; the facilitator pays).
 *   4. Repeat the GET with `PAYMENT-SIGNATURE` and print the settlement, or the
 *      server's exact refusal and why it refused.
 *
 * `--sandbox` makes step 4 fall back to the ledger's sandbox settlement when the
 * daemon has no chain configured, which is how you see a settlement on a fresh
 * clone. Without it, the example exits 2 on a refusal — a verified authorization
 * is not a settled payment, and this script never pretends otherwise.
 */
import { privateKeyToAccount } from 'viem/accounts';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';

const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function fail(detail: string): never {
  console.error(`\nFAILED — ${detail}`);
  process.exit(2);
}

function decodeRequired(header: string): PaymentRequired {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as PaymentRequired;
}

async function main(): Promise<void> {
  const url = arg('url') ?? process.env.X402_URL;
  const token = arg('token') ?? process.env.X402_TOKEN;
  const key = (arg('key') ?? process.env.X402_PAYER_KEY) as `0x${string}` | undefined;
  const sandbox = process.argv.includes('--sandbox');

  if (!url) fail('pass --url, or set X402_URL (see docs/X402.md)');
  if (!key) fail('pass --key, or set X402_PAYER_KEY; the payer only signs, it needs no funds');
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail('the payer key must be 0x-prefixed 32 bytes');

  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;

  // 1 — the challenge
  const first = await fetch(url, { headers });
  if (first.status !== 402) {
    fail(`expected 402 from ${url}, got ${first.status}: ${(await first.text()).slice(0, 200)}`);
  }
  const requiredHeader = first.headers.get(PAYMENT_REQUIRED_HEADER);
  const body = (await first.json()) as {
    v2Unavailable?: string;
    challenge?: { paymentId?: string; amountMicro?: number };
  };

  const sandboxSettle = async (paymentId: string): Promise<void> => {
    const fallback = await fetch(url, {
      headers: {
        ...headers,
        'x-payment': JSON.stringify({
          paymentId,
          entityId: arg('entity'),
          agentId: arg('agent'),
          settlementMode: 'sandbox',
        }),
      },
    });
    const fallbackBody = (await fallback.json()) as Record<string, unknown>;
    if (fallback.status !== 200) fail(`sandbox settlement refused: ${fallbackBody.error ?? fallback.status}`);
    console.log('\nsettled in sandbox mode (ledger only):');
    console.log(JSON.stringify(fallbackBody, null, 2));
  };

  if (!requiredHeader) {
    if (!body.v2Unavailable) fail('the 402 carried neither PAYMENT-REQUIRED nor a reason');
    console.log(`402 for ${url}`);
    console.log(`    server note: ${body.v2Unavailable}`);
    if (!sandbox) {
      fail(
        'x402 v2 is not available on this daemon (no chain configured), so there is nothing to sign ' +
          'against. Pass --sandbox to settle the same challenge in the ledger.'
      );
    }
    const paymentId = body.challenge?.paymentId;
    if (!paymentId) fail('the 402 carried no challenge paymentId to settle');
    await sandboxSettle(paymentId);
    return;
  }

  const required = decodeRequired(requiredHeader);
  console.log(`402 for ${required.resource?.url ?? url}`);
  for (const option of required.accepts) {
    console.log(`    accepts ${option.network} ${option.asset} ${option.maxAmountRequired} to ${option.payTo}`);
  }
  if (body.v2Unavailable) console.log(`    server note: ${body.v2Unavailable}`);

  // 2 — the requirement this payer will honour: the first on its own chain
  const account = privateKeyToAccount(key);
  const requirement: PaymentRequirements | undefined = required.accepts[0];
  if (!requirement) fail('the challenge lists no acceptable payment');

  // 3 — sign the authorization
  const scheme = new ExactEvmScheme({
    address: account.address,
    signTypedData: (message) => account.signTypedData(message as never),
  });
  const created = await scheme.createPaymentPayload(required.x402Version ?? 2, requirement);
  const payload = {
    x402Version: 2,
    scheme: 'exact',
    network: requirement.network,
    payload: created.payload,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  console.log(`\nsigned EIP-3009 authorization as ${account.address} for ${requirement.maxAmountRequired} on ${requirement.network}`);

  // 4 — pay
  const paid = await fetch(url, {
    headers: { ...headers, [PAYMENT_SIGNATURE_HEADER]: encoded },
  });
  const receiptHeader = paid.headers.get(PAYMENT_RESPONSE_HEADER);
  const paidBody = (await paid.json()) as Record<string, unknown>;

  if (paid.status === 200) {
    console.log(`\nsettled: ${paid.status}`);
    console.log(JSON.stringify(paidBody, null, 2));
    return;
  }

  const reason = (paidBody.error as string | undefined) ?? 'no reason given';
  console.log(`\nnot settled (${paid.status}): ${reason}`);

  if (sandbox && body.v2Unavailable) {
    const challenge = (paidBody as { challenge?: { paymentId?: string } }).challenge;
    const paymentId = challenge?.paymentId;
    if (!paymentId) fail('the refusal carried no challenge paymentId to settle in sandbox mode');
    await sandboxSettle(paymentId);
    return;
  }

  fail(
    `the server refused a valid authorization: ${reason}. ` +
      'A verified authorization is not a settled payment; fund the facilitator or use --sandbox.'
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
