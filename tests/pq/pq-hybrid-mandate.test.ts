import { describe, expect, it } from 'vitest';
import type { Ap2Mandate } from '../../src/payments/ap2-mandate.js';
import {
  HYBRID_PQ_SCHEME,
  MandateReplayGuard,
  generateHybridKeyPair,
  signEd25519Only,
  signHybrid,
  signPqMandate,
  signPqReceipt,
  verifyHybrid,
  verifyPqMandate,
  verifyPqReceipt,
  type HybridSignature,
  type PqMandateEnvelope,
  type SettlementReceipt,
} from '../../src/security/pq-hybrid.js';
import {
  L1_CONSENSUS_DISCLAIMER,
  PQ_AUDIT_SCHEMA,
  auditWalletExposure,
  auditWalletExposureJson,
} from '../../src/security/pq-wallet-audit.js';

const SEED = new Uint8Array(32).fill(7);
const keys = generateHybridKeyPair(SEED);
const mandate: Ap2Mandate = {
  version: 'ap2/0.2',
  mandateId: 'mandate-bess-0001',
  entityId: 'entity-grid-ops',
  issuer: '0x1111111111111111111111111111111111111111',
  agentId: 'agent-bess-dispatcher',
  subject: '0x2222222222222222222222222222222222222222',
  payee: '0x3333333333333333333333333333333333333333',
  asset: 'tUSD8',
  chainId: 8453,
  maxAmountMicro: 2_500_000,
  escrow: '0x4444444444444444444444444444444444444444',
  purpose: 'Flexibility settlement for a 1,000-command battery dispatch window',
  issuedAt: 1_800_000_000,
  expiresAt: 1_800_003_600,
  nonce: `0x${'ab'.repeat(32)}`,
};
const receipt: SettlementReceipt = {
  version: 'pq-receipt/1',
  receiptId: 'receipt-0001',
  mandateId: mandate.mandateId,
  paymentId: 'payment-0001',
  payer: mandate.subject,
  payee: mandate.payee,
  asset: mandate.asset,
  chainId: mandate.chainId,
  amountMicro: 1_250_000,
  settledAt: 1_800_000_120,
  settlementRef: '0xfeedface',
};

function flipBase64Byte(value: string): string {
  const raw = Buffer.from(value, 'base64');
  raw[0] ^= 0x01;
  return raw.toString('base64');
}

describe('hybrid Ed25519 + ML-DSA-44 authorization', () => {
  it('generates deterministic keys and real FIPS 204 signature sizes', () => {
    expect(generateHybridKeyPair(SEED).publicKey).toEqual(keys.publicKey);
    expect(Buffer.from(keys.publicKey.ed25519, 'base64')).toHaveLength(32);
    expect(Buffer.from(keys.publicKey.mlDsa44, 'base64')).toHaveLength(1312);
    const envelope = signPqMandate(mandate, keys.privateKey);
    expect(envelope.signature.scheme).toBe(HYBRID_PQ_SCHEME);
    expect(Buffer.from(envelope.signature.ed25519, 'base64')).toHaveLength(64);
    expect(Buffer.from(envelope.signature.mlDsa44, 'base64')).toHaveLength(2420);
    expect(verifyPqMandate(envelope, keys.publicKey, { now: 1_800_000_600 })).toMatchObject({
      valid: true,
      schemeVerified: HYBRID_PQ_SCHEME,
      postQuantum: true,
      reason: 'ok_hybrid',
    });
  });

  it('rejects a mandate mutated after signing', () => {
    const envelope = signPqMandate(mandate, keys.privateKey);
    const tampered: PqMandateEnvelope = { ...envelope, mandate: { ...mandate, maxAmountMicro: 99_000_000 } };
    const result = verifyPqMandate(tampered, keys.publicKey, { now: 1_800_000_600 });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('payload_hash_mismatch');
  });

  it('rejects tampering in either signature component', () => {
    const envelope = signPqMandate(mandate, keys.privateKey);
    const badEd: HybridSignature = { ...envelope.signature, ed25519: flipBase64Byte(envelope.signature.ed25519) };
    const badMl: HybridSignature = { ...envelope.signature, mlDsa44: flipBase64Byte(envelope.signature.mlDsa44) };
    expect(verifyPqMandate({ ...envelope, signature: badEd }, keys.publicKey).reason).toBe('ed25519_signature_invalid');
    expect(verifyPqMandate({ ...envelope, signature: badMl }, keys.publicKey).reason).toBe('ml_dsa44_signature_invalid');
  });

  it('rejects a stripped ML-DSA half and an Ed25519-only downgrade when requirePq is true', () => {
    const stripped = signPqMandate(mandate, keys.privateKey).signature as unknown as Record<string, unknown>;
    delete stripped.mlDsa44;
    expect(verifyHybrid(keys.publicKey, 'spend-mandate', mandate, stripped)).toMatchObject({
      valid: false,
      reason: 'ml_dsa44_signature_missing',
    });
    const classical = signEd25519Only(keys.privateKey, 'spend-mandate', mandate);
    const downgraded = verifyHybrid(keys.publicKey, 'spend-mandate', mandate, classical);
    expect(downgraded.valid).toBe(false);
    expect(downgraded.postQuantum).toBe(false);
    expect(downgraded.reason).toContain('pq_downgrade_rejected');
    expect(verifyHybrid(keys.publicKey, 'spend-mandate', mandate, classical, { requirePq: false })).toMatchObject({
      valid: true,
      schemeVerified: 'ed25519',
      postQuantum: false,
      reason: 'ok_classical_only',
    });
  });

  it('rejects a wrong key, an expired mandate and a not-yet-valid mandate', () => {
    const other = generateHybridKeyPair(new Uint8Array(32).fill(9));
    const envelope = signPqMandate(mandate, keys.privateKey);
    expect(verifyPqMandate(envelope, other.publicKey).valid).toBe(false);
    expect(verifyPqMandate(envelope, keys.publicKey, { now: 1_800_003_601 }).reason).toBe('mandate_expired');
    expect(verifyPqMandate(envelope, keys.publicKey, { now: 1_799_999_999 }).reason).toBe('mandate_not_yet_valid');
  });

  it('signs and verifies settlement receipts, refuses a tampered amount and blocks cross-scope replay', () => {
    const envelope = signPqReceipt(receipt, keys.privateKey);
    expect(verifyPqReceipt(envelope, keys.publicKey).valid).toBe(true);
    expect(verifyPqReceipt({ ...envelope, receipt: { ...receipt, amountMicro: 9_999_999 } }, keys.publicKey).valid).toBe(false);
    const crossScope = signHybrid(keys.privateKey, 'spend-mandate', receipt);
    expect(verifyHybrid(keys.publicKey, 'settlement-receipt', receipt, crossScope).valid).toBe(false);
  });

  it('consumes a mandate nonce exactly once in the replay guard', () => {
    const guard = new MandateReplayGuard();
    expect(guard.consume(mandate.nonce)).toEqual({ ok: true });
    expect(guard.consume(mandate.nonce)).toEqual({ ok: false, reason: 'replay' });
    expect(guard.has(mandate.nonce)).toBe(true);
  });
});

describe('wallet quantum-exposure auditor', () => {
  it('flags an exposed secp256k1 wallet as critical and emits parseable deterministic JSON', () => {
    const input = { address: mandate.subject, chain: 'evm' as const, signatureScheme: 'secp256k1-ecdsa' as const, publicKeyExposed: true };
    const report = auditWalletExposure(input);
    expect(report.schema).toBe(PQ_AUDIT_SCHEMA);
    expect(report.quantumExposure).toBe('critical');
    expect(report.l1ConsensusQuantumSecure).toBe(false);
    expect(report.findings.map((f) => f.code)).toContain('L1_SECP256K1_PUBLIC_KEY_EXPOSED');
    expect(report.findings.map((f) => f.code)).toContain('OFFCHAIN_MANDATES_NOT_PQ');
    expect(report.disclaimer).toBe(L1_CONSENSUS_DISCLAIMER);
    expect(report.disclaimer).toContain('do not alter the consensus security');
    expect(report.pqAuthorization.offchainAuthorizationExposure).toBe('classical');
    const json = auditWalletExposureJson(input);
    expect(JSON.parse(json)).toEqual(report);
    expect(auditWalletExposureJson(input)).toBe(json);
  });

  it('never lets off-chain hybrid mandates lower on-chain L1 exposure', () => {
    const report = auditWalletExposure({
      address: mandate.subject,
      chain: 'bitcoin',
      signatureScheme: 'secp256k1-schnorr',
      publicKeyExposed: true,
      pqMandate: { enabled: true, receiptsHybrid: true, replayPosture: 'durable' },
      auditedAt: '2027-01-02T00:00:00Z',
    });
    expect(report.quantumExposure).toBe('critical');
    expect(report.l1ConsensusQuantumSecure).toBe(false);
    expect(report.pqAuthorization).toMatchObject({
      mandatesHybrid: true,
      receiptsHybrid: true,
      replayPosture: 'durable',
      offchainAuthorizationExposure: 'hybrid-post-quantum',
    });
    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain('OFFCHAIN_PQ_SCOPE_LIMIT');
    expect(codes).toContain('MANDATE_REPLAY_DURABLE');
    expect(codes).not.toContain('OFFCHAIN_MANDATES_NOT_PQ');
    expect(report.auditedAt).toBe('2027-01-02T00:00:00Z');
  });

  it('reports hidden-pubkey, in-memory replay and native PQ-chain cases honestly', () => {
    const hidden = auditWalletExposure({
      address: mandate.issuer,
      chain: 'bitcoin',
      signatureScheme: 'secp256k1-ecdsa',
      publicKeyExposed: false,
      pqMandate: { enabled: true, receiptsHybrid: false, replayPosture: 'in-memory' },
    });
    expect(hidden.quantumExposure).toBe('high');
    expect(hidden.findings.map((f) => f.code)).toEqual(
      expect.arrayContaining(['L1_SECP256K1_PUBLIC_KEY_HIDDEN', 'SETTLEMENT_RECEIPTS_NOT_PQ', 'MANDATE_REPLAY_IN_MEMORY'])
    );
    const native = auditWalletExposure({
      address: 'pq1native',
      chain: 'other',
      signatureScheme: 'hybrid-ml-dsa-44',
      publicKeyExposed: true,
      l1VerifiesPostQuantum: true,
      pqMandate: { enabled: true, receiptsHybrid: true, replayPosture: 'durable' },
    });
    expect(native.quantumExposure).toBe('low');
    expect(native.l1ConsensusQuantumSecure).toBe(true);
    expect(native.findings.map((f) => f.code)).toContain('L1_NATIVE_PQ_SIGNATURE');
    const claimed = auditWalletExposure({
      address: '0x5555555555555555555555555555555555555555',
      chain: 'evm',
      signatureScheme: 'hybrid-ml-dsa-44',
      publicKeyExposed: true,
    });
    expect(claimed.quantumExposure).toBe('critical');
    expect(claimed.l1ConsensusQuantumSecure).toBe(false);
    expect(claimed.findings.map((f) => f.code)).toContain('L1_HYBRID_NOT_NATIVE');
  });
});
