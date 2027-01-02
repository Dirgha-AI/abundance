/**
 * Agent / EVM wallet quantum-exposure auditor.
 *
 * Reports deterministic JSON on what a wallet's on-chain signature scheme exposes
 * it to and what its off-chain PQ posture does — and does not — protect. The
 * boundary is stated in every report: hybrid ML-DSA-44 mandates and receipts
 * protect off-chain agent authorization, receipt integrity and audit evidence;
 * they do NOT alter EVM or Bitcoin L1 consensus security or on-chain keys.
 */
export const PQ_AUDIT_SCHEMA = 'abundance.pq-wallet-audit/v1' as const;

export const L1_CONSENSUS_DISCLAIMER =
  'Hybrid ML-DSA-44 spend mandates and settlement receipts protect off-chain agent authorization, ' +
  'receipt integrity and audit evidence only. They do not alter the consensus security, signature ' +
  'verification or address derivation of the underlying EVM or Bitcoin L1: an on-chain key remains ' +
  'quantum-exposed to Shor against secp256k1/Ed25519 until the chain natively verifies post-quantum ' +
  'signatures or funds are moved to a PQ-secure chain.';

export type WalletChain = 'evm' | 'bitcoin' | 'other';
export type OnchainSignatureScheme = 'secp256k1-ecdsa' | 'secp256k1-schnorr' | 'ed25519' | 'hybrid-ml-dsa-44';
export type MandateReplayPosture = 'durable' | 'in-memory' | 'none';
export type QuantumExposure = 'critical' | 'high' | 'medium' | 'low';
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface PqMandatePosture {
  enabled: boolean;
  receiptsHybrid: boolean;
  replayPosture: MandateReplayPosture;
}
export interface WalletExposureInput {
  address: string;
  chain: WalletChain;
  /** The signature scheme the L1 actually verifies for this wallet today. */
  signatureScheme: OnchainSignatureScheme;
  /** True when the public key is visible (EVM sender, spent P2PKH, Taproot key, nonce reuse). */
  publicKeyExposed: boolean;
  /** True only when the L1 natively verifies ML-DSA (no current EVM/Bitcoin L1 does). */
  l1VerifiesPostQuantum?: boolean;
  pqMandate?: PqMandatePosture;
  /** Optional caller timestamp; omitted for byte-reproducible reports. */
  auditedAt?: string;
}
export interface WalletAuditFinding {
  code: string;
  severity: FindingSeverity;
  detail: string;
}
export interface WalletExposureAudit {
  schema: typeof PQ_AUDIT_SCHEMA;
  address: string;
  chain: WalletChain;
  onchainSignatureScheme: OnchainSignatureScheme;
  publicKeyExposed: boolean;
  quantumExposure: QuantumExposure;
  /** Whether the L1 key itself is quantum-safe; off-chain PQ mandates never change this. */
  l1ConsensusQuantumSecure: boolean;
  pqAuthorization: {
    mandatesHybrid: boolean;
    receiptsHybrid: boolean;
    replayPosture: MandateReplayPosture;
    offchainAuthorizationExposure: 'hybrid-post-quantum' | 'classical';
    protects: string[];
    doesNotProtect: string[];
  };
  findings: WalletAuditFinding[];
  disclaimer: string;
  auditedAt?: string;
}

function finding(code: string, severity: FindingSeverity, detail: string): WalletAuditFinding {
  return { code, severity, detail };
}

function auditOnchainExposure(
  input: WalletExposureInput,
  findings: WalletAuditFinding[]
): { exposure: QuantumExposure; l1QuantumSecure: boolean } {
  const scheme = input.signatureScheme;
  if (scheme === 'hybrid-ml-dsa-44') {
    if (input.l1VerifiesPostQuantum === true) {
      findings.push(finding('L1_NATIVE_PQ_SIGNATURE', 'info', 'The L1 natively verifies ML-DSA-44 for this wallet.'));
      return { exposure: 'low', l1QuantumSecure: true };
    }
    findings.push(
      finding('L1_HYBRID_NOT_NATIVE', 'high', 'The L1 does not natively verify ML-DSA-44; the on-chain signature remains classical and quantum-exposed.')
    );
    return { exposure: input.publicKeyExposed ? 'critical' : 'high', l1QuantumSecure: false };
  }
  if (scheme === 'secp256k1-ecdsa' || scheme === 'secp256k1-schnorr') {
    if (input.publicKeyExposed) {
      findings.push(
        finding('L1_SECP256K1_PUBLIC_KEY_EXPOSED', 'critical', 'A revealed secp256k1 public key can be forged with Shor. Migrate funds or move to a PQ-verifying chain.')
      );
      return { exposure: 'critical', l1QuantumSecure: false };
    }
    findings.push(
      finding('L1_SECP256K1_PUBLIC_KEY_HIDDEN', 'high', 'The public key is not exposed yet, but a future spend reveals it; long-lived wallets should plan migration.')
    );
    return { exposure: 'high', l1QuantumSecure: false };
  }
  if (input.publicKeyExposed) {
    findings.push(
      finding('L1_ED25519_PUBLIC_KEY_EXPOSED', 'critical', 'A revealed Ed25519 public key can be forged with Shor; account-model chains expose it by default.')
    );
    return { exposure: 'critical', l1QuantumSecure: false };
  }
  findings.push(finding('L1_ED25519_PUBLIC_KEY_HIDDEN', 'high', 'Ed25519 is a classical signature scheme; a revealed key is forgeable with Shor.'));
  return { exposure: 'high', l1QuantumSecure: false };
}

/** Deterministic exposure report; off-chain PQ posture never lowers the on-chain score. */
export function auditWalletExposure(input: WalletExposureInput): WalletExposureAudit {
  const findings: WalletAuditFinding[] = [];
  const { exposure, l1QuantumSecure } = auditOnchainExposure(input, findings);
  const posture = input.pqMandate;
  const mandatesHybrid = posture?.enabled === true;
  const receiptsHybrid = posture?.enabled === true && posture.receiptsHybrid === true;
  const replayPosture: MandateReplayPosture = posture?.enabled ? posture.replayPosture : 'none';

  if (!mandatesHybrid) {
    findings.push(finding('OFFCHAIN_MANDATES_NOT_PQ', 'medium', 'Agent spend mandates are not hybrid-signed; authorization evidence is classical-only.'));
  }
  if (mandatesHybrid && !receiptsHybrid) {
    findings.push(finding('SETTLEMENT_RECEIPTS_NOT_PQ', 'medium', 'Settlement receipts are not hybrid-signed, so the audit trail does not bind ML-DSA-44.'));
  }
  if (mandatesHybrid && receiptsHybrid) {
    findings.push(finding('OFFCHAIN_PQ_SCOPE_LIMIT', 'info', L1_CONSENSUS_DISCLAIMER));
  }
  if (replayPosture === 'none') {
    findings.push(
      finding('MANDATE_REPLAY_UNPROTECTED', mandatesHybrid ? 'high' : 'medium', 'No mandate nonce replay store is configured; a captured mandate could be replayed.')
    );
  } else if (replayPosture === 'in-memory') {
    findings.push(finding('MANDATE_REPLAY_IN_MEMORY', 'medium', 'Replay protection lives in process memory and is lost on restart; use the durable mandate store.'));
  } else {
    findings.push(finding('MANDATE_REPLAY_DURABLE', 'info', 'Consumed mandate nonces are recorded in durable storage.'));
  }

  const report: WalletExposureAudit = {
    schema: PQ_AUDIT_SCHEMA,
    address: input.address,
    chain: input.chain,
    onchainSignatureScheme: input.signatureScheme,
    publicKeyExposed: input.publicKeyExposed,
    quantumExposure: exposure,
    l1ConsensusQuantumSecure: l1QuantumSecure,
    pqAuthorization: {
      mandatesHybrid,
      receiptsHybrid,
      replayPosture,
      offchainAuthorizationExposure: mandatesHybrid && receiptsHybrid ? 'hybrid-post-quantum' : 'classical',
      protects: [
        'off-chain agent spend mandate authorization',
        'settlement receipt integrity and non-repudiation',
        'off-chain audit evidence bound to ML-DSA-44 + Ed25519',
      ],
      doesNotProtect: [
        'EVM L1 consensus or on-chain transaction signatures',
        'Bitcoin L1 consensus or UTXO ownership proofs',
        'address derivation or funds already held on a classical L1',
      ],
    },
    findings,
    disclaimer: L1_CONSENSUS_DISCLAIMER,
  };
  if (input.auditedAt !== undefined) report.auditedAt = input.auditedAt;
  return report;
}

/** Stable pretty JSON output for CLI piping and signed audit attachments. */
export function auditWalletExposureJson(input: WalletExposureInput): string {
  return JSON.stringify(auditWalletExposure(input), null, 2);
}

/** `pq_audit` entry point for tooling that names the auditor explicitly. */
export const pq_audit = auditWalletExposure;
export const pq_audit_json = auditWalletExposureJson;
