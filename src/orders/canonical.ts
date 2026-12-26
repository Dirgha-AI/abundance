/**
 * Canonical JSON (RFC 8785 JCS) for the Abundance order protocol.
 *
 * Every signed or digested order document — job terms, bids, accepted terms,
 * approvals, events — is serialized with this module. Two documents that mean
 * the same thing must produce the same bytes, and a document that cannot be
 * represented unambiguously must be refused rather than guessed at.
 *
 * Policy decisions pinned here (and covered by tests/orders/canonical.test.ts):
 *   - Object keys are sorted by UTF-16 code units (RFC 8785 §3.2.3).
 *   - No whitespace between tokens; strings use ECMAScript JSON escaping.
 *   - Numbers are finite IEEE-754 doubles serialized with ECMAScript
 *     Number::toString; `-0` serializes as `0`; NaN/Infinity are refused.
 *   - Unicode normalization policy: NONE. Code points are preserved exactly
 *     (NFC and NFD are distinct documents); lone surrogates are refused.
 *   - Only plain JSON values are accepted (no undefined, functions, symbols,
 *     BigInt, Date, Map, class instances, or cycles).
 *   - `parseJsonStrict` refuses duplicate object keys, trailing data, leading
 *     zeros, non-finite numbers and lone surrogates, so an untrusted document
 *     cannot smuggle two meanings past the validator.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

export class CanonicalJsonError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'CanonicalJsonError';
  }
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const UNICODE_NORMALIZATION_POLICY = 'none: preserve code points; reject lone surrogates';

export const GENESIS_HASH = `sha256:${'0'.repeat(64)}`;

function assertWellFormedString(value: string, path: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new CanonicalJsonError('LONE_SURROGATE', `Lone high surrogate at ${path}`);
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new CanonicalJsonError('LONE_SURROGATE', `Lone low surrogate at ${path}`);
    }
  }
}

function serialize(value: unknown, path: string, seen: Set<object>): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new CanonicalJsonError('NON_FINITE_NUMBER', `Non-finite number at ${path}`);
    }
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (type === 'string') {
    assertWellFormedString(value as string, path);
    return JSON.stringify(value);
  }
  if (type === 'bigint') {
    throw new CanonicalJsonError('BIGINT_NOT_JSON', `BigInt at ${path} is not a JSON value`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new CanonicalJsonError('CYCLIC_VALUE', `Cycle at ${path}`);
    seen.add(value);
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) {
        throw new CanonicalJsonError('SPARSE_ARRAY', `Sparse array hole at ${path}[${i}]`);
      }
      parts.push(serialize(value[i], `${path}[${i}]`, seen));
    }
    seen.delete(value);
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalJsonError('UNSUPPORTED_OBJECT', `Non-plain object at ${path}`);
    }
    if (seen.has(value as object)) throw new CanonicalJsonError('CYCLIC_VALUE', `Cycle at ${path}`);
    seen.add(value as object);
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      assertWellFormedString(key, `${path}.<key>`);
      const entry = obj[key];
      if (entry === undefined) {
        throw new CanonicalJsonError('UNDEFINED_VALUE', `Undefined value at ${path}.${key}`);
      }
      parts.push(`${JSON.stringify(key)}:${serialize(entry, `${path}.${key}`, seen)}`);
    }
    seen.delete(value as object);
    return `{${parts.join(',')}}`;
  }
  throw new CanonicalJsonError('UNSUPPORTED_TYPE', `Unsupported ${type} at ${path}`);
}

/** RFC 8785 canonical JSON text. */
export function canonicalize(value: unknown): string {
  return serialize(value, '$', new Set());
}

/** UTF-8 bytes of the canonical JSON text. */
export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(canonicalize(value), 'utf8');
}

/** Raw lowercase SHA-256 hex over the canonical bytes. */
export function canonicalDigestHex(value: unknown): string {
  return createHash('sha256').update(canonicalBytes(value)).digest('hex');
}

/** Digest reference: `sha256:<64 lowercase hex>`. */
export function canonicalDigest(value: unknown): string {
  return `sha256:${canonicalDigestHex(value)}`;
}

export function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalize(a) === canonicalize(b);
}

export function isDigestRef(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

/**
 * Strict JSON parser for untrusted input. Refuses duplicate keys, trailing
 * data, non-finite numbers, leading zeros and lone surrogates.
 */
export function parseJsonStrict(
  text: string,
  options: { maxBytes?: number; maxDepth?: number } = {}
): unknown {
  if (typeof text !== 'string') {
    throw new CanonicalJsonError('INVALID_JSON', 'Input must be a string');
  }
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new CanonicalJsonError('TOO_LARGE', `JSON input exceeds ${maxBytes} bytes`);
  }
  const maxDepth = options.maxDepth ?? 64;
  let i = 0;
  const n = text.length;

  const fail = (message: string): never => {
    throw new CanonicalJsonError('INVALID_JSON', `${message} at offset ${i}`);
  };
  const skipWs = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const parseString = (): string => {
    if (text[i] !== '"') fail('Expected string');
    i++;
    let out = '';
    while (i < n) {
      const ch = text[i];
      const code = text.charCodeAt(i);
      if (ch === '"') {
        i++;
        assertWellFormedString(out, '$');
        return out;
      }
      if (code < 0x20) fail('Unescaped control character in string');
      if (ch === '\\') {
        i++;
        if (i >= n) fail('Unterminated escape');
        const esc = text[i];
        switch (esc) {
          case '"':
            out += '"';
            i++;
            break;
          case '\\':
            out += '\\';
            i++;
            break;
          case '/':
            out += '/';
            i++;
            break;
          case 'b':
            out += '\b';
            i++;
            break;
          case 'f':
            out += '\f';
            i++;
            break;
          case 'n':
            out += '\n';
            i++;
            break;
          case 'r':
            out += '\r';
            i++;
            break;
          case 't':
            out += '\t';
            i++;
            break;
          case 'u': {
            const hex = text.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid unicode escape');
            out += String.fromCharCode(parseInt(hex, 16));
            i += 5;
            break;
          }
          default:
            fail('Invalid escape sequence');
        }
      } else {
        out += ch;
        i++;
      }
    }
    return fail('Unterminated string');
  };
  const parseNumber = (): number => {
    const start = i;
    if (text[i] === '-') i++;
    if (i >= n) fail('Invalid number');
    if (text[i] === '0') {
      i++;
      if (i < n && /[0-9]/.test(text[i])) fail('Leading zero in number');
    } else if (/[1-9]/.test(text[i])) {
      while (i < n && /[0-9]/.test(text[i])) i++;
    } else {
      fail('Invalid number');
    }
    if (text[i] === '.') {
      i++;
      if (!/[0-9]/.test(text[i] ?? '')) fail('Invalid fraction');
      while (i < n && /[0-9]/.test(text[i])) i++;
    }
    if (text[i] === 'e' || text[i] === 'E') {
      i++;
      if (text[i] === '+' || text[i] === '-') i++;
      if (!/[0-9]/.test(text[i] ?? '')) fail('Invalid exponent');
      while (i < n && /[0-9]/.test(text[i])) i++;
    }
    const token = text.slice(start, i);
    const value = Number(token);
    if (!Number.isFinite(value)) fail('Number is not finite');
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > maxDepth) fail('Maximum nesting depth exceeded');
    skipWs();
    if (i >= n) fail('Unexpected end of input');
    const ch = text[i];
    if (ch === '{') {
      i++;
      skipWs();
      const obj: Record<string, unknown> = {};
      const keys = new Set<string>();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') fail('Expected object key');
        const key = parseString();
        if (keys.has(key)) fail(`Duplicate object key: ${key}`);
        keys.add(key);
        skipWs();
        if (text[i] !== ':') fail('Expected colon');
        i++;
        obj[key] = parseValue(depth + 1);
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return obj;
        }
        fail('Expected comma or closing brace');
      }
    }
    if (ch === '[') {
      i++;
      skipWs();
      const arr: unknown[] = [];
      if (text[i] === ']') {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return arr;
        }
        fail('Expected comma or closing bracket');
      }
    }
    if (ch === '"') return parseString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    if (text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    return fail('Unexpected token');
  };

  const value = parseValue(0);
  skipWs();
  if (i !== n) fail('Trailing characters after JSON value');
  return value;
}

/**
 * Normalize an RFC 3339 timestamp with an explicit timezone to UTC
 * `YYYY-MM-DDTHH:mm:ss.sssZ`. Rejects impossible calendar dates and
 * timezone-less strings.
 */
export function normalizeTimestamp(value: unknown, path = '$'): string {
  if (typeof value !== 'string') {
    throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: timestamp must be a string`);
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
    value
  );
  if (!m) {
    throw new CanonicalJsonError(
      'INVALID_TIMESTAMP',
      `${path}: expected RFC 3339 timestamp with timezone`
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const frac = m[7] ?? '';
  const tz = m[8];
  if (month < 1 || month > 12) {
    throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: month out of range`);
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) {
    throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: day out of range`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: time out of range`);
  }
  let offsetMinutes = 0;
  if (tz !== 'Z') {
    const sign = tz[0] === '+' ? 1 : -1;
    const oh = Number(tz.slice(1, 3));
    const om = Number(tz.slice(4, 6));
    if (oh > 23 || om > 59) {
      throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: timezone offset out of range`);
    }
    offsetMinutes = sign * (oh * 60 + om);
  }
  const ms = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, ms);
  const epoch = d.getTime() - offsetMinutes * 60_000;
  const out = new Date(epoch);
  if (!Number.isFinite(out.getTime())) {
    throw new CanonicalJsonError('INVALID_TIMESTAMP', `${path}: timestamp out of range`);
  }
  return out.toISOString();
}

export interface SigningKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

/** Generate an Ed25519 key pair (PEM) for bids, approvals and tests. */
export function generateSigningKeyPair(): SigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** Sign the canonical bytes of a payload with an Ed25519 private key. */
export function signCanonical(payload: unknown, privateKeyPem: string): string {
  const signature = sign(null, canonicalBytes(payload), createPrivateKey(privateKeyPem));
  return signature.toString('base64');
}

/** Verify an Ed25519 signature over the canonical bytes of a payload. */
export function verifyCanonicalSignature(
  payload: unknown,
  signature: string,
  publicKeyPem: string
): boolean {
  try {
    if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
    const sig = Buffer.from(signature, 'base64');
    if (sig.length !== 64) return false;
    return verify(null, canonicalBytes(payload), createPublicKey(publicKeyPem), sig);
  } catch {
    return false;
  }
}
