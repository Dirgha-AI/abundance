# Hybrid post-quantum agent authorization (Ed25519 + ML-DSA-44)

Abundance can bind an agent spend mandate (`Ap2Mandate`) and its settlement
receipt with a **hybrid** signature: Ed25519 (classical) plus **NIST FIPS 204
ML-DSA-44** (`@noble/post-quantum` 0.8.2, MIT). Both signatures cover the same
domain-separated SHA-256 digest of the canonical JSON payload.

- `src/security/pq-hybrid.ts` — key generation, signing, fail-closed
  verification, replay guard.
- `src/security/pq-wallet-audit.ts` — wallet quantum-exposure auditor.

## Enforced behavior

- **Hybrid by default.** `verifyHybrid` / `verifyPqMandate` / `verifyPqReceipt`
  default to `requirePq: true`. A hybrid envelope is accepted only when both
  Ed25519 and ML-DSA-44 verify against the same payload digest and public key.
- **Fail-closed downgrade rejection.** Ed25519-only signatures, envelopes with
  the ML-DSA-44 half stripped, and tampered payloads fail with machine-readable
  reasons (`pq_downgrade_rejected`, `ml_dsa44_signature_missing`,
  `payload_hash_mismatch`, …). Classical-only verification happens only when a
  caller explicitly passes `requirePq: false`, and reports `postQuantum: false`.
- **Scope separation.** `spend-mandate` and `settlement-receipt` digests carry
  different domain prefixes, so a mandate signature cannot be replayed as a
  receipt and vice versa.
- **Replay posture is visible.** `MandateReplayGuard` is an in-process guard;
  production deployments should record consumed nonces durably (mandate store /
  `x402_payment_claims`).

## What this does NOT do

Hybrid off-chain PQ mandates protect **agent authorization, settlement receipt
integrity, and the off-chain audit trail**. They do **not** alter the consensus
security, signature verification, or address derivation of any EVM or Bitcoin
L1. On-chain keys remain classical secp256k1/Ed25519 and quantum-exposed to
Shor until the L1 natively verifies post-quantum signatures or funds move to a
PQ-secure chain. `auditWalletExposure` reports on-chain exposure and off-chain
posture separately and never lets off-chain PQ settings lower the on-chain
exposure score.

## Wallet audit

`pq_audit` (alias of `auditWalletExposure(input)`) returns deterministic JSON (`abundance.pq-wallet-audit/v1`)
with `quantumExposure`, `l1ConsensusQuantumSecure`, findings, the off-chain
`pqAuthorization` posture, and the L1-scope disclaimer. `auditWalletExposureJson`
returns pretty-printed JSON for CLI piping and audit attachments.
