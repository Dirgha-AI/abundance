/**
 * x402 `offer-receipt` extension — server-side signed offers and receipts.
 *
 * A signed offer is a cryptographic commitment by the resource server to the
 * payment terms in `accepts[]`; a signed receipt confirms payment and delivery
 * after settlement. Both use EIP-712 with a fixed domain (`name: "x402 offer"`
 * or `"x402 receipt"`, `version: "1"`, `chainId: 1`) so the signature is
 * portable across payment networks.
 *
 * Offers travel in `PaymentRequired.extensions["offer-receipt"].info.offers[]`
 * and receipts in `SettlementResponse.extensions["offer-receipt"].info.receipt`.
 * Signing is enabled by setting `X402_OFFER_RECEIPT_PRIVATE_KEY`; without a key
 * the extension is not declared and no offers or receipts are produced.
 *
 * Signer authorization: the treasury signs with the configured key and
 * publishes the signer address in `GET /api/x402/supported` (`signers`), so a
 * verifier can confirm the recovered signer is the treasury's offer/receipt
 * key. Verifiers MUST check authorization separately from signature validity
 * (spec §4.5.1) — a valid signature alone does not bind the key to the service.
 */

import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import {
  OFFER_RECEIPT,
  createEIP712OfferReceiptIssuer,
  createOfferReceiptExtension,
  type OfferReceiptIssuer,
  type SignedReceipt,
} from '@x402/extensions/offer-receipt';

export const OFFER_RECEIPT_PRIVATE_KEY_ENV = 'X402_OFFER_RECEIPT_PRIVATE_KEY';
export const OFFER_RECEIPT_INCLUDE_TX_ENV = 'X402_OFFER_RECEIPT_INCLUDE_TX';

export interface OfferReceiptConfig {
  issuer: OfferReceiptIssuer;
  signerAddress: Hex;
  /** Include the settlement transaction hash in receipts (default: privacy-minimal). */
  includeTxHash: boolean;
  offerValiditySeconds?: number;
}

/**
 * Build the issuer from `X402_OFFER_RECEIPT_PRIVATE_KEY`. Returns undefined
 * when unset so the extension stays off; throws on a malformed key rather than
 * silently serving unsigned offers.
 */
export function offerReceiptConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): OfferReceiptConfig | undefined {
  const raw = env[OFFER_RECEIPT_PRIVATE_KEY_ENV]?.trim();
  if (!raw) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${OFFER_RECEIPT_PRIVATE_KEY_ENV} must be a 32-byte hex private key`);
  }
  const account = privateKeyToAccount(raw as Hex);
  const issuer = createEIP712OfferReceiptIssuer(`did:pkh:eip155:1:${account.address}`, (params) =>
    account.signTypedData(params as never)
  );
  const includeTx = env[OFFER_RECEIPT_INCLUDE_TX_ENV]?.trim().toLowerCase();
  return {
    issuer,
    signerAddress: account.address,
    includeTxHash: includeTx === '1' || includeTx === 'true',
  };
}

export interface OfferReceiptChallengeInput {
  resourceUrl: string;
  paymentRequired: PaymentRequired;
  requirements: PaymentRequirements[];
}

/**
 * Signed offers for every `accepts[]` entry, shaped as the
 * `extensions["offer-receipt"]` object. Returns undefined when no offer could
 * be signed (the challenge still goes out, just without offers).
 */
export async function offerReceiptExtensionForChallenge(
  config: OfferReceiptConfig,
  input: OfferReceiptChallengeInput
): Promise<Record<string, unknown> | undefined> {
  const extension = createOfferReceiptExtension(config.issuer);
  const enriched = await extension.enrichPaymentRequiredResponse?.(
    {
      includeTxHash: config.includeTxHash,
      ...(config.offerValiditySeconds !== undefined
        ? { offerValiditySeconds: config.offerValiditySeconds }
        : {}),
    },
    {
      requirements: input.requirements,
      resourceInfo: input.paymentRequired.resource,
      paymentRequiredResponse: input.paymentRequired,
      transportContext: {
        request: { adapter: { getUrl: () => input.resourceUrl } },
      },
    }
  );
  return enriched ? { [OFFER_RECEIPT]: enriched } : undefined;
}

export interface OfferReceiptSettlementInput {
  resourceUrl: string;
  paymentPayload: PaymentPayload;
  requirements: PaymentRequirements;
  result: SettleResponse;
}

/**
 * Signed receipt for a successful settlement, shaped as the
 * `extensions["offer-receipt"]` object for `SettlementResponse.extensions`.
 */
export async function offerReceiptExtensionForSettlement(
  config: OfferReceiptConfig,
  input: OfferReceiptSettlementInput
): Promise<Record<string, unknown> | undefined> {
  const extension = createOfferReceiptExtension(config.issuer);
  const enriched = await extension.enrichSettlementResponse?.(
    { includeTxHash: config.includeTxHash },
    {
      paymentPayload: input.paymentPayload,
      requirements: input.requirements,
      declaredExtensions: {},
      phase: 'after-handler',
      result: input.result,
      transportContext: {
        request: { adapter: { getUrl: () => input.resourceUrl } },
      },
    }
  );
  return enriched ? { [OFFER_RECEIPT]: enriched } : undefined;
}

/** Issue a receipt directly (used by the resource route after a settled payment). */
export async function issueOfferReceipt(
  config: OfferReceiptConfig,
  input: { resourceUrl: string; payer: string; network: string; transaction?: string }
): Promise<SignedReceipt> {
  return config.issuer.issueReceipt(
    input.resourceUrl,
    input.payer,
    input.network,
    config.includeTxHash ? input.transaction : undefined
  );
}
