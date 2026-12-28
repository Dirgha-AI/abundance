/**
 * Builder Codes (ERC-8021 Schema 2 suffix).
 *
 * Pins the encoder against the Schema 2 wire format — `[cborData][length 2B
 * big-endian][schemaId 0x02][8021 × 8 marker]` — and the fail-loud config
 * behaviour: a malformed code must throw, never silently ship unattributed
 * transactions the operator meant to attribute.
 */

import { describe, it, expect } from 'vitest';
import {
  appendBuilderCode,
  builderCodeExtensionFromEnv,
  builderCodeFieldsFromEnv,
  dataSuffixForChain,
  encodeBuilderCodeSuffix,
  parseBuilderCodeSuffix,
} from '../../src/payments/builder-code.js';

const MARKER = '80218021802180218021802180218021';

describe('builder code suffix encoding (ERC-8021 Schema 2)', () => {
  it('encodes the app code as a CBOR map with schema id 0x02 and the marker', () => {
    const suffix = encodeBuilderCodeSuffix({ a: 'bc_b7k3p9da' });
    expect(suffix).toBe(`0xa161616b62635f62376b3370396461000f02${MARKER}`);
    expect(parseBuilderCodeSuffix(suffix)).toEqual({ a: 'bc_b7k3p9da' });
  });

  it('encodes app, wallet and service codes together', () => {
    const suffix = encodeBuilderCodeSuffix({
      a: 'my_app',
      w: 'my_wallet',
      s: ['svc_one', 'svc_two'],
    });
    expect(suffix).toBe(
      `0xa36161666d795f6170706177696d795f77616c6c6574617382677376635f6f6e65677376635f74776f002902${MARKER}`
    );
    expect(parseBuilderCodeSuffix(suffix)).toEqual({
      a: 'my_app',
      w: 'my_wallet',
      s: ['svc_one', 'svc_two'],
    });
  });

  it('encodes facilitator settlement metadata under m', () => {
    const suffix = encodeBuilderCodeSuffix({ a: 'my_app', m: { x402tx: '0xabc' } });
    expect(parseBuilderCodeSuffix(suffix)).toEqual({ a: 'my_app', m: { x402tx: '0xabc' } });
  });

  it('rejects malformed codes instead of encoding garbage', () => {
    expect(() => encodeBuilderCodeSuffix({ a: 'Bad-Code' })).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix({ a: 'has space' })).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix({ a: '' })).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix({ a: 'a'.repeat(33) })).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix({ s: ['ok', 'BAD'] })).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix({})).toThrow(/empty/);
  });

  it('rejects settlement metadata that violates the m rules', () => {
    expect(() => encodeBuilderCodeSuffix({ a: 'my_app', m: { other: 'x' } })).toThrow(/must start with "x402"/);
    expect(() => encodeBuilderCodeSuffix({ a: 'my_app', m: { x402n: -1 } })).toThrow(/unsigned integer/);
    expect(() => encodeBuilderCodeSuffix({ a: 'my_app', m: { x402n: 1.5 } })).toThrow(/unsigned integer/);
    expect(() => encodeBuilderCodeSuffix({ a: 'my_app', m: { x402n: null } })).toThrow(/unsigned integer/);
  });

  it('appends to calldata and is a no-op when unconfigured', () => {
    const data = '0xa9059cbb' as const;
    expect(appendBuilderCode(data)).toBe(data);
    expect(appendBuilderCode(data, undefined)).toBe(data);
    const fields = { a: 'bc_b7k3p9da' };
    expect(appendBuilderCode(data, fields)).toBe(`0xa9059cbb${encodeBuilderCodeSuffix(fields).slice(2)}`);
    expect(() => appendBuilderCode('0xzz' as never, fields)).toThrow(/even-length hex/);
  });

  it('returns undefined when calldata carries no suffix', () => {
    expect(parseBuilderCodeSuffix('0xdeadbeef')).toBeUndefined();
  });
});

describe('builder code env + chain gating', () => {
  it('parses app, wallet and service codes and fails loud on malformed values', () => {
    expect(builderCodeFieldsFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(builderCodeFieldsFromEnv({ BASE_BUILDER_CODE: 'bc_b7k3p9da' } as NodeJS.ProcessEnv)).toEqual({
      a: 'bc_b7k3p9da',
    });
    expect(
      builderCodeFieldsFromEnv({
        BASE_BUILDER_CODE: 'my_app',
        X402_FACILITATOR_BUILDER_CODE: 'my_wallet',
        X402_SERVICE_BUILDER_CODES: 'svc_one,svc_two',
      } as NodeJS.ProcessEnv)
    ).toEqual({ a: 'my_app', w: 'my_wallet', s: ['svc_one', 'svc_two'] });
    expect(() =>
      builderCodeFieldsFromEnv({ BASE_BUILDER_CODE: 'bogus!' } as NodeJS.ProcessEnv)
    ).toThrow(/invalid builder code/);
  });

  it('declares the app code in PaymentRequired.extensions["builder-code"]', () => {
    const declared = builderCodeExtensionFromEnv({
      BASE_BUILDER_CODE: 'my_app',
      X402_SERVICE_BUILDER_CODES: 'svc_one',
    } as NodeJS.ProcessEnv);
    expect(declared).toMatchObject({
      'builder-code': { info: { a: 'my_app', s: ['svc_one'] } },
    });
    expect(builderCodeExtensionFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
  });

  it('only produces a suffix for Base chains', () => {
    const env = { BASE_BUILDER_CODE: 'bc_b7k3p9da' } as NodeJS.ProcessEnv;
    expect(dataSuffixForChain('base', env)).toBe(encodeBuilderCodeSuffix({ a: 'bc_b7k3p9da' }));
    expect(dataSuffixForChain('base-sepolia', env)).toBeDefined();
    expect(dataSuffixForChain('celo', env)).toBeUndefined();
    expect(dataSuffixForChain('base', {} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
