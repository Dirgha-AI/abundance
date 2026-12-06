import type { Hex } from 'viem';

/**
 * Base Builder Codes (ERC-8021 attribution suffix).
 *
 * A Builder Code (`bc_…`, issued from the Base Dashboard) appended to
 * transaction calldata attributes onchain activity to the app for grant
 * eligibility and analytics. The suffix reads backwards: the 16-byte marker
 * `8021`×8, then a 1-byte schema ID (`0x00`), then a 1-byte length, then the
 * comma-separated codes as ASCII. Example from the Base docs:
 * `bc_b7k3p9da` → `0x62635f62376b33703964610b00` + `8021`×8.
 *
 * Attribution only — never build payouts or app logic on the suffix.
 * Hand-encoded (no `ox` dependency): the format is fixed by ERC-8021 and
 * pinned by the docs' test vector in `tests/payments/builder-code.test.ts`.
 */

const MARKER = '80218021802180218021802180218021'; // 0x8021 repeated 8× (16 bytes)
const SCHEMA_ID = '00';
const CODE_PATTERN = /^bc_[a-zA-Z0-9]+$/;

/** Chains whose attribution this module serves (Base Builder Codes). */
export const BUILDER_CODE_CHAIN_KEYS: ReadonlySet<string> = new Set(['base', 'base-sepolia']);

/** Encode one or more builder codes as an ERC-8021 data suffix (with `0x`). */
export function encodeBuilderCodeSuffix(codes: string | readonly string[]): Hex {
  const list = (typeof codes === 'string' ? [codes] : [...codes]).map((c) => c.trim()).filter(Boolean);
  if (list.length === 0) throw new Error('builder code list is empty');
  for (const code of list) {
    if (!CODE_PATTERN.test(code)) {
      throw new Error(`invalid builder code "${code}" (expected bc_ followed by alphanumerics)`);
    }
  }
  const ascii = list.join(',');
  const bytes = new TextEncoder().encode(ascii);
  if (bytes.length > 255) throw new Error('builder codes exceed the 1-byte ERC-8021 length field');
  const codeHex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const lengthHex = bytes.length.toString(16).padStart(2, '0');
  return `0x${codeHex}${lengthHex}${SCHEMA_ID}${MARKER}` as Hex;
}

/**
 * Append the ERC-8021 suffix to calldata. Returns the input unchanged when
 * no codes are configured. Throws on malformed calldata — never silently
 * ships unattributed bytes the caller meant to attribute.
 */
export function appendBuilderCode(data: Hex, codes?: string | readonly string[]): Hex {
  if (!codes || (typeof codes === 'string' && !codes.trim()) || (Array.isArray(codes) && codes.length === 0)) {
    return data;
  }
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
    throw new Error('calldata must be 0x-prefixed even-length hex to append a builder code');
  }
  return `${data}${encodeBuilderCodeSuffix(codes).slice(2)}` as Hex;
}

/** Parse `BASE_BUILDER_CODE` (comma-separated allowed). Undefined when unset. */
export function builderCodesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const raw = env.BASE_BUILDER_CODE?.trim();
  if (!raw) return undefined;
  const codes = raw.split(',').map((c) => c.trim()).filter(Boolean);
  for (const code of codes) {
    if (!CODE_PATTERN.test(code)) {
      throw new Error(`invalid BASE_BUILDER_CODE "${code}" (expected bc_ followed by alphanumerics)`);
    }
  }
  return codes;
}

/** The ERC-8021 suffix to configure on a wallet client for this chain, if any. */
export function dataSuffixForChain(
  chainKey: string,
  env: NodeJS.ProcessEnv = process.env
): Hex | undefined {
  if (!BUILDER_CODE_CHAIN_KEYS.has(chainKey)) return undefined;
  const codes = builderCodesFromEnv(env);
  return codes ? encodeBuilderCodeSuffix(codes) : undefined;
}
