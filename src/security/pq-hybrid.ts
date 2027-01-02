/**
 * Hybrid post-quantum authorization for agent spend mandates and settlement receipts.
 *
 * Each envelope is signed twice over the same domain-separated SHA-256 digest:
 * Ed25519 (64-byte signature) and ML-DSA-44 (NIST FIPS 204, 2420-byte signature,
 * @noble/post-quantum 0.8.2, MIT). Verification is fail-closed: `requirePq` defaults
 * to true, so Ed25519-only or stripped signatures are refused as downgrades and a
 * hybrid envelope passes only when both signatures verify.
 *
 * Scope: this protects off-chain agent authorization and audit proofs. It does not
 * change the signature scheme or consensus security of any EVM or Bitcoin L1.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import type { Ap2Mandate } from '../payments/ap2-mandate.js';

export const HYBRID_PQ_SCHEME = 'hybrid-ed25519-ml-dsa-44' as const;
export const CLASSICAL_ED25519_SCHEME = 'ed25519' as const;
export type PqSigningScope = 'spend-mandate' | 'settlement-receipt';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const ML_DSA_44_PUBLIC_KEY_BYTES = 1312;
const ML_DSA_44_SIGNATURE_BYTES = 2420;

/** Key-sorted JSON so the signed bytes never depend on property insertion order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(',')}}`;
}

/** The exact digest both signatures cover. */
export function pqSigningDigest(scope: PqSigningScope, payload: unknown): Uint8Array {
  const preimage = `abundance-pq-v1|${scope}|${canonicalJson(payload)}`;
  return new Uint8Array(createHash('sha256').update(preimage).digest());
}

export interface HybridPublicKey {
  ed25519: string;
  mlDsa44: string;
}
export interface HybridPrivateKey {
  ed25519Seed: string;
  mlDsa44Seed: string;
}
export interface HybridKeyPair {
  publicKey: HybridPublicKey;
  privateKey: HybridPrivateKey;
}

function deriveSeed(base: Uint8Array, label: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(base).update(label).digest());
}

function ed25519PrivateKey(seedBase64: string) {
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seedBase64, 'base64')]),
    format: 'der',
    type: 'pkcs8',
  });
}

function ed25519PublicKey(raw: Buffer) {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/** Generate a hybrid key pair; a seed of at least 16 bytes makes it deterministic. */
export function generateHybridKeyPair(seed?: Uint8Array): HybridKeyPair {
  const base = seed ? Buffer.from(seed) : randomBytes(32);
  if (base.length < 16) throw new RangeError('seed must be at least 16 bytes');
  const edSeed = deriveSeed(base, '|ed25519');
  const mlSeed = deriveSeed(base, '|ml-dsa-44');
  const edPrivate = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(edSeed)]),
    format: 'der',
    type: 'pkcs8',
  });
  const edPublicRaw = createPublicKey(edPrivate)
    .export({ format: 'der', type: 'spki' })
    .subarray(ED25519_SPKI_PREFIX.length);
  const { publicKey } = ml_dsa44.keygen(new Uint8Array(mlSeed));
  if (edPublicRaw.length !== ED25519_PUBLIC_KEY_BYTES) throw new Error('unexpected Ed25519 public key length');
  if (publicKey.length !== ML_DSA_44_PUBLIC_KEY_BYTES) throw new Error('unexpected ML-DSA-44 public key length');
  return {
    publicKey: { ed25519: edPublicRaw.toString('base64'), mlDsa44: Buffer.from(publicKey).toString('base64') },
    privateKey: { ed25519Seed: Buffer.from(edSeed).toString('base64'), mlDsa44Seed: Buffer.from(mlSeed).toString('base64') },
  };
}

export interface HybridSignature {
  scheme: typeof HYBRID_PQ_SCHEME;
  payloadSha256: string;
  ed25519: string;
  mlDsa44: string;
}
export interface ClassicalEd25519Signature {
  scheme: typeof CLASSICAL_ED25519_SCHEME;
  payloadSha256: string;
  ed25519: string;
}
export type PqSignature = HybridSignature | ClassicalEd25519Signature;

function payloadHex(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

function signEd25519Digest(privateKey: HybridPrivateKey, digest: Uint8Array): string {
  return cryptoSign(null, digest, ed25519PrivateKey(privateKey.ed25519Seed)).toString('base64');
}

/** Sign with both Ed25519 and ML-DSA-44 over the same digest. */
export function signHybrid(privateKey: HybridPrivateKey, scope: PqSigningScope, payload: unknown): HybridSignature {
  const digest = pqSigningDigest(scope, payload);
  const { secretKey } = ml_dsa44.keygen(new Uint8Array(Buffer.from(privateKey.mlDsa44Seed, 'base64')));
  const mlDsaSignature = ml_dsa44.sign(digest, secretKey);
  if (mlDsaSignature.length !== ML_DSA_44_SIGNATURE_BYTES) throw new Error('unexpected ML-DSA-44 signature length');
  return {
    scheme: HYBRID_PQ_SCHEME,
    payloadSha256: payloadHex(payload),
    ed25519: signEd25519Digest(privateKey, digest),
    mlDsa44: Buffer.from(mlDsaSignature).toString('base64'),
  };
}

/** Ed25519-only signature, used to prove fail-closed downgrade rejection. */
export function signEd25519Only(privateKey: HybridPrivateKey, scope: PqSigningScope, payload: unknown): ClassicalEd25519Signature {
  return { scheme: CLASSICAL_ED25519_SCHEME, payloadSha256: payloadHex(payload), ed25519: signEd25519Digest(privateKey, pqSigningDigest(scope, payload)) };
}

export interface HybridVerifyResult {
  valid: boolean;
  schemeVerified: typeof HYBRID_PQ_SCHEME | typeof CLASSICAL_ED25519_SCHEME | null;
  postQuantum: boolean;
  reason: string;
}

function reject(reason: string): HybridVerifyResult {
  return { valid: false, schemeVerified: null, postQuantum: false, reason };
}

function verifyEd25519Digest(publicKeyRaw: Buffer, digest: Uint8Array, signatureBase64: unknown): boolean {
  if (typeof signatureBase64 !== 'string') return false;
  const signature = Buffer.from(signatureBase64, 'base64');
  if (signature.length !== ED25519_SIGNATURE_BYTES) return false;
  try {
    return cryptoVerify(null, digest, ed25519PublicKey(publicKeyRaw), signature);
  } catch {
    return false;
  }
}

/** Verify a hybrid signature; classical-only is accepted only when `requirePq: false`. */
export function verifyHybrid(
  publicKey: HybridPublicKey,
  scope: PqSigningScope,
  payload: unknown,
  signature: unknown,
  opts: { requirePq?: boolean } = {}
): HybridVerifyResult {
  const requirePq = opts.requirePq ?? true;
  if (!publicKey || typeof publicKey.ed25519 !== 'string' || typeof publicKey.mlDsa44 !== 'string') return reject('public_key_invalid');
  if (typeof signature !== 'object' || signature === null) return reject('signature_malformed');
  const sig = signature as Record<string, unknown>;
  if (sig.payloadSha256 !== payloadHex(payload)) return reject('payload_hash_mismatch');

  const edPublicRaw = Buffer.from(publicKey.ed25519, 'base64');
  const mlPublicRaw = Buffer.from(publicKey.mlDsa44, 'base64');
  if (edPublicRaw.length !== ED25519_PUBLIC_KEY_BYTES || mlPublicRaw.length !== ML_DSA_44_PUBLIC_KEY_BYTES) {
    return reject('public_key_invalid');
  }
  const digest = pqSigningDigest(scope, payload);
  if (sig.scheme === CLASSICAL_ED25519_SCHEME) {
    if (requirePq) return reject('pq_downgrade_rejected: ed25519-only signature refused while require_pq=true');
    return verifyEd25519Digest(edPublicRaw, digest, sig.ed25519)
      ? { valid: true, schemeVerified: CLASSICAL_ED25519_SCHEME, postQuantum: false, reason: 'ok_classical_only' }
      : reject('ed25519_signature_invalid');
  }
  if (sig.scheme !== HYBRID_PQ_SCHEME) return reject(`unsupported_scheme:${String(sig.scheme)}`);
  if (!verifyEd25519Digest(edPublicRaw, digest, sig.ed25519)) return reject('ed25519_signature_invalid');
  if (typeof sig.mlDsa44 !== 'string') return reject('ml_dsa44_signature_missing');
  const mlSignature = Buffer.from(sig.mlDsa44, 'base64');
  if (mlSignature.length !== ML_DSA_44_SIGNATURE_BYTES) return reject('ml_dsa44_signature_invalid');
  let mlValid = false;
  try {
    mlValid = ml_dsa44.verify(new Uint8Array(mlSignature), digest, new Uint8Array(mlPublicRaw));
  } catch {
    mlValid = false;
  }
  if (!mlValid) return reject('ml_dsa44_signature_invalid');
  return { valid: true, schemeVerified: HYBRID_PQ_SCHEME, postQuantum: true, reason: 'ok_hybrid' };
}

/** A spend mandate (the repo's AP2 mandate) with a hybrid PQ signature. */
export interface PqMandateEnvelope {
  mandate: Ap2Mandate;
  signature: HybridSignature;
}
export function signPqMandate(mandate: Ap2Mandate, privateKey: HybridPrivateKey): PqMandateEnvelope {
  return { mandate, signature: signHybrid(privateKey, 'spend-mandate', mandate) };
}
export function verifyPqMandate(
  envelope: PqMandateEnvelope,
  publicKey: HybridPublicKey,
  opts: { requirePq?: boolean; now?: number } = {}
): HybridVerifyResult {
  if (!envelope || typeof envelope !== 'object') return reject('mandate_malformed');
  const result = verifyHybrid(publicKey, 'spend-mandate', envelope.mandate, envelope.signature, opts);
  if (!result.valid) return result;
  const { issuedAt, expiresAt } = envelope.mandate;
  if (typeof issuedAt !== 'number' || typeof expiresAt !== 'number') return reject('mandate_timing_invalid');
  if (opts.now !== undefined && opts.now < issuedAt) return reject('mandate_not_yet_valid');
  if (opts.now !== undefined && opts.now > expiresAt) return reject('mandate_expired');
  return result;
}

/** An off-chain settlement receipt issued under a spend mandate. */
export interface SettlementReceipt {
  version: 'pq-receipt/1';
  receiptId: string;
  mandateId: string;
  paymentId: string;
  payer: string;
  payee: string;
  asset: string;
  chainId: number;
  amountMicro: number;
  settledAt: number;
  settlementRef: string;
}
export interface PqReceiptEnvelope {
  receipt: SettlementReceipt;
  signature: HybridSignature;
}
export function signPqReceipt(receipt: SettlementReceipt, privateKey: HybridPrivateKey): PqReceiptEnvelope {
  return { receipt, signature: signHybrid(privateKey, 'settlement-receipt', receipt) };
}
export function verifyPqReceipt(
  envelope: PqReceiptEnvelope,
  publicKey: HybridPublicKey,
  opts: { requirePq?: boolean } = {}
): HybridVerifyResult {
  if (!envelope || typeof envelope !== 'object') return reject('receipt_malformed');
  return verifyHybrid(publicKey, 'settlement-receipt', envelope.receipt, envelope.signature, opts);
}

/**
 * In-process mandate nonce guard. Production deployments should record consumed
 * nonces durably (mandate store / x402_payment_claims) instead of process memory.
 */
export class MandateReplayGuard {
  private readonly consumed = new Set<string>();
  consume(nonce: string): { ok: true } | { ok: false; reason: 'replay' } {
    if (this.consumed.has(nonce)) return { ok: false, reason: 'replay' };
    this.consumed.add(nonce);
    return { ok: true };
  }
  has(nonce: string): boolean {
    return this.consumed.has(nonce);
  }
}
