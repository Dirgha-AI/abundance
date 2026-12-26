/**
 * Abundance orders module — Phase 0–1 order-and-payment system of record.
 *
 * Public surface:
 *   - canonical JSON / digests / signatures (canonical.ts)
 *   - pinned `dirgha.job.v1` validator and order records (schema.ts)
 *   - lifecycle state machine and invariants (transitions.ts)
 *   - event-sourced store with hash-chained events (store.ts)
 *   - escrow reservation/release/refund over the existing wallet ledger (escrow.ts)
 *   - typed application service (service.ts)
 *   - HTTP router (../routes/orders.ts)
 */

export {
  CanonicalJsonError,
  GENESIS_HASH,
  UNICODE_NORMALIZATION_POLICY,
  canonicalBytes,
  canonicalDigest,
  canonicalDigestHex,
  canonicalEqual,
  canonicalize,
  generateSigningKeyPair,
  isDigestRef,
  normalizeTimestamp,
  parseJsonStrict,
  signCanonical,
  verifyCanonicalSignature,
  type SigningKeyPair,
} from './canonical.js';
export * from './schema.js';
export * from './transitions.js';
export * from './store.js';
export * from './escrow.js';
export * from './service.js';
