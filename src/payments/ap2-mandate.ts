/**
 * S5 — the AP2 mandate: the signed artifact that says *why* a payment is
 * authorised, not only that a signature was made.
 *
 * A 2-of-3 approval (or an EIP-712 x402 authorization) proves someone holding a
 * key agreed to a payment. It does not carry the principal's intent: a payee, a
 * ceiling, an expiry, and a stated purpose. AP2's autonomous mandate is that
 * artifact, and it is what an enterprise auditor accepts as authorization
 * evidence. This module defines it, binds it to the chain and escrow exactly as
 * the custody approvals are bound, and refuses a payment the mandate does not
 * cover with a machine-readable reason.
 *
 * The mandate is signed with EIP-712 over the same domain shape as every other
 * approval in this repository, so a mandate for one escrow deployment or one
 * chain cannot be replayed on another. `MandateStore` consumes its nonce once,
 * in PostgreSQL, so a replay fails on a second daemon too.
 */

import { createHash } from 'node:crypto';
import { isAddress, verifyTypedData, type Hex, type TypedData } from 'viem';

/** The mandate version this module implements. */
export const AP2_MANDATE_VERSION = 'ap2/0.2' as const;

export type Ap2MandateVersion = typeof AP2_MANDATE_VERSION;

/**
 * The principal's grant of spending authority to one agent.
 *
 * `issuer` is the entity's treasury (the principal), `subject` the agent wallet
 * that will spend. `purpose` is prose the principal wrote and the agent cannot
 * change without invalidating the signature; it is the "why" the ledger shows.
 */
export interface Ap2Mandate {
  version: Ap2MandateVersion;
  /** Unique id the principal chooses; the store refuses a second use. */
  mandateId: string;
  /** Entity granting the authority. */
  entityId: string;
  /** Principal wallet — the signature must recover to this address. */
  issuer: `0x${string}`;
  /** Agent acting under the mandate. */
  agentId: string;
  /** Agent wallet the mandate authorises to spend. */
  subject: `0x${string}`;
  /** Payee the authority is limited to. */
  payee: `0x${string}`;
  /** Asset symbol the authority covers, e.g. `tUSD8`. */
  asset: string;
  /** Chain the authority is valid on. */
  chainId: number;
  /** Ceiling for a single payment, in the asset's micro units. */
  maxAmountMicro: number;
  /** Escrow deployment the authority is bound to (EIP-712 verifying contract). */
  escrow: `0x${string}`;
  /** Why the principal granted this authority. Part of the signed payload. */
  purpose: string;
  /** Unix seconds from which the mandate is valid. */
  issuedAt: number;
  /** Unix seconds after which it is not. */
  expiresAt: number;
  /** 32-byte unique value; consumed once, across every daemon. */
  nonce: `0x${string}`;
}

export const AP2_MANDATE_DOMAIN_NAME = 'Abundance AP2 Mandate';
export const AP2_MANDATE_DOMAIN_VERSION = '1';

/** EIP-712 types: flat, so the struct hash is unambiguous and easy to audit. */
export const AP2_MANDATE_TYPES: TypedData = {
  Ap2Mandate: [
    { name: 'version', type: 'string' },
    { name: 'mandateId', type: 'string' },
    { name: 'entityId', type: 'string' },
    { name: 'issuer', type: 'address' },
    { name: 'agentId', type: 'string' },
    { name: 'subject', type: 'address' },
    { name: 'payee', type: 'address' },
    { name: 'asset', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'maxAmountMicro', type: 'uint256' },
    { name: 'escrow', type: 'address' },
    { name: 'purpose', type: 'string' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'expiresAt', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export interface Ap2MandateDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: `0x${string}`;
}

/** Bind a mandate to one chain and one escrow deployment. */
export function ap2MandateDomain(input: {
  chainId: number;
  escrow: `0x${string}`;
}): Ap2MandateDomain {
  return {
    name: AP2_MANDATE_DOMAIN_NAME,
    version: AP2_MANDATE_DOMAIN_VERSION,
    chainId: input.chainId,
    verifyingContract: input.escrow,
  };
}

/** The typed data a principal signs. */
export function ap2MandateTypedData(
  mandate: Ap2Mandate
): { domain: Ap2MandateDomain; types: TypedData; primaryType: 'Ap2Mandate'; message: Record<string, unknown> } {
  return {
    domain: ap2MandateDomain({ chainId: mandate.chainId, escrow: mandate.escrow }),
    types: AP2_MANDATE_TYPES,
    primaryType: 'Ap2Mandate',
    message: {
      version: mandate.version,
      mandateId: mandate.mandateId,
      entityId: mandate.entityId,
      issuer: mandate.issuer,
      agentId: mandate.agentId,
      subject: mandate.subject,
      payee: mandate.payee,
      asset: mandate.asset,
      chainId: BigInt(mandate.chainId),
      maxAmountMicro: BigInt(mandate.maxAmountMicro),
      escrow: mandate.escrow,
      purpose: mandate.purpose,
      issuedAt: BigInt(mandate.issuedAt),
      expiresAt: BigInt(mandate.expiresAt),
      nonce: mandate.nonce,
    },
  };
}

/**
 * `keccak`-free content fingerprint: sha256 over the canonical (key-sorted) JSON.
 * This is what the ledger and audit log carry, so a row can be traced back to the
 * exact mandate bytes even after the mandate table is archived.
 */
export function mandateFingerprint(mandate: Ap2Mandate): string {
  const canonical = Object.fromEntries(
    Object.keys(mandate)
      .sort()
      .map((key) => [key, mandate[key as keyof Ap2Mandate]])
  );
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical)).digest('hex')}`;
}

/** True when the signature was made by `mandate.issuer` over this exact mandate. */
export async function verifyMandateSignature(input: {
  mandate: Ap2Mandate;
  signature: Hex;
}): Promise<boolean> {
  const { domain, types, primaryType, message } = ap2MandateTypedData(input.mandate);
  try {
    return await verifyTypedData({
      address: input.mandate.issuer,
      domain,
      types,
      primaryType,
      message,
      signature: input.signature,
    });
  } catch {
    return false;
  }
}

export type MandateRefusalCode =
  | 'malformed'
  | 'mandate-required'
  | 'not-yet-valid'
  | 'expired'
  | 'entity-mismatch'
  | 'issuer-mismatch'
  | 'agent-mismatch'
  | 'payee-mismatch'
  | 'amount-exceeds-mandate'
  | 'amount-invalid'
  | 'asset-mismatch'
  | 'chain-mismatch'
  | 'escrow-mismatch'
  | 'signature'
  | 'nonce-reused';

export class MandateRefusedError extends Error {
  readonly code: MandateRefusalCode;

  constructor(code: MandateRefusalCode, detail: string) {
    super(`AP2 mandate refused (${code}): ${detail}`);
    this.name = 'MandateRefusedError';
    this.code = code;
  }
}

/** The payment the mandate has to cover. */
export interface MandateCoverageQuery {
  entityId: string;
  /** The principal's wallet for the entity; the mandate must be *their* grant. */
  issuer: `0x${string}`;
  agentId: string;
  payee: `0x${string}`;
  amountMicro: number;
  asset: string;
  chainId: number;
  escrow: `0x${string}`;
}

/** The fields a well-formed mandate must have. Checked before anything is signed. */
export function assertMandateShape(mandate: Ap2Mandate): void {
  const fail = (detail: string) => {
    throw new MandateRefusedError('malformed', detail);
  };
  if (mandate.version !== AP2_MANDATE_VERSION) fail(`version ${String(mandate.version)} is not ${AP2_MANDATE_VERSION}`);
  if (!mandate.mandateId) fail('mandateId is empty');
  if (!mandate.entityId) fail('entityId is empty');
  if (!mandate.agentId) fail('agentId is empty');
  if (!mandate.asset) fail('asset is empty');
  if (!mandate.purpose || !mandate.purpose.trim()) {
    fail('purpose is empty — a mandate without a stated purpose is not authorization evidence');
  }
  if (!isAddress(mandate.issuer)) fail(`issuer ${mandate.issuer} is not an address`);
  if (!isAddress(mandate.subject)) fail(`subject ${mandate.subject} is not an address`);
  if (!isAddress(mandate.payee)) fail(`payee ${mandate.payee} is not an address`);
  if (!isAddress(mandate.escrow)) fail(`escrow ${mandate.escrow} is not an address`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(mandate.nonce)) fail('nonce must be 32 bytes of hex');
  if (!Number.isInteger(mandate.chainId) || mandate.chainId <= 0) fail('chainId must be a positive integer');
  if (!Number.isInteger(mandate.maxAmountMicro) || mandate.maxAmountMicro <= 0) {
    fail('maxAmountMicro must be a positive integer');
  }
  if (!Number.isInteger(mandate.issuedAt) || !Number.isInteger(mandate.expiresAt)) {
    fail('issuedAt and expiresAt are unix seconds');
  }
  if (mandate.expiresAt <= mandate.issuedAt) fail('expiresAt is not after issuedAt');
}

/**
 * Refuse a payment the mandate does not cover. Every refusal names the reason,
 * because "the policy blocked it" is not authorization evidence either.
 *
 * `nowSeconds` is a parameter so tests and replay tooling can evaluate the
 * mandate at the time of the payment rather than the time of the check.
 */
export function assertMandateCovers(
  mandate: Ap2Mandate,
  payment: MandateCoverageQuery,
  nowSeconds: number,
  options: { clockSkewSeconds?: number } = {}
): void {
  assertMandateShape(mandate);
  const skew = options.clockSkewSeconds ?? 60;

  // A payment amount that is not a positive integer cannot be judged by a
  // ceiling comparison: `NaN > maxAmountMicro` and `-Infinity > maxAmountMicro`
  // are both false, so a naive check silently *covers* them. Refuse before
  // comparing rather than authorise an amount nobody can price.
  if (!Number.isInteger(payment.amountMicro) || payment.amountMicro <= 0) {
    throw new MandateRefusedError(
      'amount-invalid',
      `${String(payment.amountMicro)} is not a positive integer amount; no ceiling can authorise it`
    );
  }

  if (mandate.issuedAt > nowSeconds + skew) {
    throw new MandateRefusedError('not-yet-valid', `issuedAt ${mandate.issuedAt} is in the future`);
  }
  if (mandate.expiresAt <= nowSeconds) {
    throw new MandateRefusedError('expired', `expired at ${mandate.expiresAt}, now ${nowSeconds}`);
  }
  if (mandate.entityId !== payment.entityId) {
    throw new MandateRefusedError('entity-mismatch', `${mandate.entityId} does not grant ${payment.entityId}`);
  }
  if (mandate.issuer.toLowerCase() !== payment.issuer.toLowerCase()) {
    throw new MandateRefusedError(
      'issuer-mismatch',
      `${mandate.issuer} is not the principal wallet ${payment.issuer} for ${payment.entityId}`
    );
  }
  if (mandate.agentId !== payment.agentId) {
    throw new MandateRefusedError('agent-mismatch', `${mandate.agentId} does not authorise ${payment.agentId}`);
  }
  if (mandate.payee.toLowerCase() !== payment.payee.toLowerCase()) {
    throw new MandateRefusedError('payee-mismatch', `${payment.payee} is not the mandated payee ${mandate.payee}`);
  }
  if (payment.amountMicro > mandate.maxAmountMicro) {
    throw new MandateRefusedError(
      'amount-exceeds-mandate',
      `${payment.amountMicro} exceeds the mandated ceiling ${mandate.maxAmountMicro}`
    );
  }
  if (mandate.asset !== payment.asset) {
    throw new MandateRefusedError('asset-mismatch', `${payment.asset} is not the mandated asset ${mandate.asset}`);
  }
  if (mandate.chainId !== payment.chainId) {
    throw new MandateRefusedError('chain-mismatch', `chain ${payment.chainId} is not the mandated ${mandate.chainId}`);
  }
  if (mandate.escrow.toLowerCase() !== payment.escrow.toLowerCase()) {
    throw new MandateRefusedError(
      'escrow-mismatch',
      `${payment.escrow} is not the mandated escrow ${mandate.escrow}`
    );
  }
}
