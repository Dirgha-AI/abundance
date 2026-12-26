/**
 * Canonical JSON (RFC 8785 JCS), strict parsing, digests, timestamps and
 * Ed25519 signatures. Byte stability is the foundation every signed order
 * document depends on.
 */

import { describe, it, expect } from 'vitest';
import {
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
} from '../../src/orders/canonical.js';

describe('canonical JSON (RFC 8785)', () => {
  it('sorts object keys by UTF-16 code units and emits no whitespace', () => {
    const value = { b: 1, a: 2, Z: 3, '': 4, '\u00e9': 5, '\u{1F600}': 6 };
    expect(canonicalize(value)).toBe('{"":4,"Z":3,"a":2,"b":1,"\u00e9":5,"\u{1F600}":6}');
    expect(canonicalize({ nested: { z: [3, 2, 1], a: { y: true, x: null } } })).toBe(
      '{"nested":{"a":{"x":null,"y":true},"z":[3,2,1]}}'
    );
  });

  it('produces identical bytes for semantically identical documents with different key order', () => {
    const a = { job_id: 'job-1', amount: { currency: 'usd_cents', amount_minor: '100' }, tags: ['x', 'y'] };
    const b = { tags: ['x', 'y'], amount: { amount_minor: '100', currency: 'usd_cents' }, job_id: 'job-1' };
    expect(canonicalBytes(a).equals(canonicalBytes(b))).toBe(true);
    expect(canonicalDigest(a)).toBe(canonicalDigest(b));
    expect(canonicalEqual(a, b)).toBe(true);
  });

  it('serializes numbers per ECMAScript Number::toString and normalizes -0', () => {
    expect(canonicalize({ n: -0 })).toBe('{"n":0}');
    expect(canonicalize({ n: 1e21 })).toBe('{"n":1e+21}');
    expect(canonicalize({ n: 1e-7 })).toBe('{"n":1e-7}');
    expect(canonicalize({ n: 0.1 })).toBe('{"n":0.1}');
    expect(canonicalize({ n: 9007199254740991 })).toBe('{"n":9007199254740991}');
  });

  it('refuses non-finite numbers, BigInt, undefined, functions, class instances, cycles and sparse arrays', () => {
    expect(() => canonicalize({ n: Number.NaN })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize({ n: Number.POSITIVE_INFINITY })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize({ n: 1n })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize({ n: undefined })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize({ f: () => 1 })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize({ d: new Date() })).toThrowError(CanonicalJsonError);
    expect(() => canonicalize(new Map())).toThrowError(CanonicalJsonError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalize(cyclic)).toThrowError(/Cycle/);
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    expect(() => canonicalize(sparse)).toThrowError(/Sparse/);
  });

  it('preserves Unicode code points exactly (no NFC/NFD normalization) and refuses lone surrogates', () => {
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';
    expect(nfc).not.toBe(nfd);
    expect(canonicalize({ s: nfc })).not.toBe(canonicalize({ s: nfd }));
    expect(UNICODE_NORMALIZATION_POLICY).toContain('none');
    expect(() => canonicalize({ s: '\ud800' })).toThrowError(/surrogate/i);
    expect(() => canonicalize({ s: '\udc00' })).toThrowError(/surrogate/i);
    expect(canonicalize({ s: '\u{1F600}' })).toBe('{"s":"\u{1F600}"}');
  });

  it('escapes strings with ECMAScript JSON escaping', () => {
    expect(canonicalize({ s: 'line\nbreak\t"quote"\\slash' })).toBe(
      '{"s":"line\\nbreak\\t\\"quote\\"\\\\slash"}'
    );
    expect(canonicalize({ s: '\u0001' })).toBe('{"s":"\\u0001"}');
  });

  it('digests are sha256 over canonical bytes with a stable prefix', () => {
    const digest = canonicalDigest({ a: 1 });
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digest).toBe(`sha256:${canonicalDigestHex({ a: 1 })}`);
    expect(isDigestRef(digest)).toBe(true);
    expect(isDigestRef('sha256:ABC')).toBe(false);
    expect(GENESIS_HASH).toBe(`sha256:${'0'.repeat(64)}`);
  });
});

describe('parseJsonStrict', () => {
  it('parses valid JSON and rejects duplicate keys, trailing data, leading zeros and non-finite numbers', () => {
    expect(parseJsonStrict('{"a":1,"b":[true,null,"x"]}')).toEqual({ a: 1, b: [true, null, 'x'] });
    expect(() => parseJsonStrict('{"a":1,"a":2}')).toThrowError(/Duplicate object key/);
    expect(() => parseJsonStrict('{"a":1} trailing')).toThrowError(/Trailing/);
    expect(() => parseJsonStrict('{"a":01}')).toThrowError(/Leading zero/);
    expect(() => parseJsonStrict('{"a":1e999}')).toThrowError(/not finite/);
    expect(() => parseJsonStrict('{"a":NaN}')).toThrowError(CanonicalJsonError);
    expect(() => parseJsonStrict('{"a":}')).toThrowError(CanonicalJsonError);
    expect(() => parseJsonStrict('')).toThrowError(CanonicalJsonError);
  });

  it('rejects lone surrogates smuggled through unicode escapes', () => {
    expect(() => parseJsonStrict('{"s":"\\ud800"}')).toThrowError(/surrogate/i);
    expect(parseJsonStrict('{"s":"\\ud83d\\ude00"}')).toEqual({ s: '\u{1F600}' });
  });

  it('enforces byte and depth limits', () => {
    expect(() => parseJsonStrict('{"a":"' + 'x'.repeat(200) + '"}', { maxBytes: 50 })).toThrowError(
      /exceeds/
    );
    expect(() => parseJsonStrict('{"a":{"b":{"c":1}}}', { maxDepth: 2 })).toThrowError(/depth/);
  });
});

describe('normalizeTimestamp', () => {
  it('normalizes RFC 3339 timestamps with timezone to UTC milliseconds', () => {
    expect(normalizeTimestamp('2026-12-26T10:00:00Z')).toBe('2026-12-26T10:00:00.000Z');
    expect(normalizeTimestamp('2026-12-26T15:30:00+05:30')).toBe('2026-12-26T10:00:00.000Z');
    expect(normalizeTimestamp('2026-12-26T05:00:00.123456-05:00')).toBe('2026-12-26T10:00:00.123Z');
  });

  it('rejects timezone-less, impossible and malformed timestamps', () => {
    expect(() => normalizeTimestamp('2026-12-26T10:00:00')).toThrowError(/timezone/);
    expect(() => normalizeTimestamp('2026-02-30T10:00:00Z')).toThrowError(/day out of range/);
    expect(() => normalizeTimestamp('2026-13-01T10:00:00Z')).toThrowError(/month out of range/);
    expect(() => normalizeTimestamp('2026-12-26T25:00:00Z')).toThrowError(/time out of range/);
    expect(() => normalizeTimestamp(12345)).toThrowError(/string/);
  });
});

describe('Ed25519 canonical signatures', () => {
  it('signs canonical bytes and verifies them; tampering or a wrong key fails', () => {
    const key = generateSigningKeyPair();
    const other = generateSigningKeyPair();
    const payload = { action: 'release', amount_minor: '40000000', job_id: 'job-1' };
    const signature = signCanonical(payload, key.privateKeyPem);
    expect(signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(verifyCanonicalSignature(payload, signature, key.publicKeyPem)).toBe(true);
    expect(verifyCanonicalSignature({ ...payload, amount_minor: '40000001' }, signature, key.publicKeyPem)).toBe(false);
    expect(verifyCanonicalSignature(payload, signature, other.publicKeyPem)).toBe(false);
    expect(verifyCanonicalSignature(payload, 'not-a-signature', key.publicKeyPem)).toBe(false);
  });

  it('signature is stable regardless of key order in the payload', () => {
    const key = generateSigningKeyPair();
    const sig1 = signCanonical({ b: 2, a: 1 }, key.privateKeyPem);
    const sig2 = signCanonical({ a: 1, b: 2 }, key.privateKeyPem);
    expect(sig1).toBe(sig2);
  });
});
