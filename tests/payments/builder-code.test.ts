/**
 * Base Builder Codes (ERC-8021 suffix).
 *
 * Pins the encoder against the worked example in Base's Builder Codes docs
 * (`bc_b7k3p9da` → `0x62635f62376b33703964610b00` + `8021`×8) and the
 * fail-loud config behaviour: a malformed code must throw, never silently
 * ship unattributed transactions the operator meant to attribute.
 */

import { describe, it, expect } from 'vitest';
import {
  appendBuilderCode,
  builderCodesFromEnv,
  dataSuffixForChain,
  encodeBuilderCodeSuffix,
} from '../../src/payments/builder-code.js';

describe('builder code suffix encoding', () => {
  it('matches the Base docs worked example exactly', () => {
    expect(encodeBuilderCodeSuffix('bc_b7k3p9da')).toBe(
      '0x62635f62376b33703964610b0080218021802180218021802180218021'
    );
  });

  it('joins multiple codes with commas and a correct length byte', () => {
    const suffix = encodeBuilderCodeSuffix(['bc_aaaaaaaaaa', 'bc_bbbbbbbbbb']);
    // ascii("bc_aaaaaaaaaa,bc_bbbbbbbbbb") = 27 bytes → 0x1b, schema 0x00, marker
    expect(suffix.endsWith('1b0080218021802180218021802180218021')).toBe(true);
  });

  it('rejects malformed codes instead of encoding garbage', () => {
    expect(() => encodeBuilderCodeSuffix('not-a-code')).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix('bc_has spaces')).toThrow(/invalid builder code/);
    expect(() => encodeBuilderCodeSuffix([])).toThrow(/empty/);
  });

  it('appends to calldata and is a no-op when unconfigured', () => {
    const data = '0xa9059cbb' as const;
    expect(appendBuilderCode(data)).toBe(data);
    expect(appendBuilderCode(data, undefined)).toBe(data);
    expect(appendBuilderCode(data, 'bc_b7k3p9da')).toBe(
      '0xa9059cbb62635f62376b33703964610b0080218021802180218021802180218021'
    );
    expect(() => appendBuilderCode('0xzz' as never, 'bc_b7k3p9da')).toThrow(/even-length hex/);
  });
});

describe('builder code env + chain gating', () => {
  it('parses BASE_BUILDER_CODE and fails loud on malformed values', () => {
    expect(builderCodesFromEnv({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(builderCodesFromEnv({ BASE_BUILDER_CODE: 'bc_b7k3p9da' } as NodeJS.ProcessEnv)).toEqual([
      'bc_b7k3p9da',
    ]);
    expect(() =>
      builderCodesFromEnv({ BASE_BUILDER_CODE: 'bogus' } as NodeJS.ProcessEnv)
    ).toThrow(/invalid BASE_BUILDER_CODE/);
  });

  it('only produces a suffix for Base chains', () => {
    const env = { BASE_BUILDER_CODE: 'bc_b7k3p9da' } as NodeJS.ProcessEnv;
    expect(dataSuffixForChain('base', env)).toBe(encodeBuilderCodeSuffix('bc_b7k3p9da'));
    expect(dataSuffixForChain('base-sepolia', env)).toBeDefined();
    expect(dataSuffixForChain('celo', env)).toBeUndefined();
    expect(dataSuffixForChain('base', {} as NodeJS.ProcessEnv)).toBeUndefined();
  });
});
