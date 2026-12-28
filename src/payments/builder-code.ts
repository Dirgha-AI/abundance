/**
 * x402 `builder-code` extension — ERC-8021 Schema 2 attribution.
 *
 * Schema 2 appends a CBOR map to settlement calldata:
 *
 *   [cborData][cborLength (2B big-endian)][schemaId 0x02][8021 × 8 marker]
 *
 * with optional fields `a` (app code), `w` (wallet/facilitator code),
 * `s` (service codes) and `m` (facilitator settlement metadata). Codes match
 * `^[a-z0-9_]{1,32}$`. The treasury declares its app code in the 402 challenge
 * (`extensions["builder-code"]`) and appends the suffix to Base settlement
 * calldata when configured.
 *
 * Attribution only — never build payouts or app logic on the suffix.
 */

import type { Hex } from 'viem';
import type { PaymentPayload } from '@x402/core/types';
import {
  BUILDER_CODE,
  BUILDER_CODE_PATTERN,
  declareBuilderCodeExtension,
  encodeBuilderCodeSuffix as encodeSchema2Suffix,
  parseBuilderCodeSuffixFromCalldata,
} from '@x402/extensions/builder-code';

export { BUILDER_CODE, BUILDER_CODE_PATTERN };

/** Chains whose attribution this module serves (Base Builder Codes). */
export const BUILDER_CODE_CHAIN_KEYS: ReadonlySet<string> = new Set(['base', 'base-sepolia']);

export const MAX_CLIENT_SERVICE_CODES = 5;
export const MAX_SERVER_SERVICE_CODES = 5;
export const MAX_FACILITATOR_SERVICE_CODES = 1;
export const MAX_SERVICE_CODES = 11;

export interface BuilderCodeSuffixFields {
  /** App code — the application that exposed the paid endpoint. */
  a?: string;
  /** Wallet code — the facilitator that settled the payment on-chain. */
  w?: string;
  /** Service code(s) — client/server/facilitator attribution. */
  s?: string | readonly string[];
  /** Facilitator-authored settlement metadata; keys must start with `x402`. */
  m?: Record<string, unknown>;
}

/** Whether a value is a well-formed Schema 2 builder code. */
export function isValidBuilderCode(code: unknown): code is string {
  return typeof code === 'string' && BUILDER_CODE_PATTERN.test(code);
}

function assertBuilderCode(code: unknown, label: string): asserts code is string {
  if (!isValidBuilderCode(code)) {
    throw new Error(
      `invalid builder code "${String(code)}" for ${label} (expected 1-32 chars of [a-z0-9_])`
    );
  }
}

function normalizeServiceCodes(s: string | readonly string[] | undefined): string[] {
  if (s === undefined) return [];
  const list = typeof s === 'string' ? [s] : [...s];
  for (const code of list) assertBuilderCode(code, 's');
  if (list.length > MAX_SERVICE_CODES) {
    throw new Error(`builder code service list exceeds ${MAX_SERVICE_CODES} entries`);
  }
  return list;
}

function assertSettlementMetadata(m: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(m)) {
    if (!key.startsWith('x402')) {
      throw new Error(`settlement metadata key "${key}" must start with "x402"`);
    }
    assertMetadataValue(value, key);
  }
}

function assertMetadataValue(value: unknown, path: string): void {
  if (typeof value === 'string') return;
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'bigint' ? value < 0n : !Number.isInteger(value) || value < 0) {
      throw new Error(`settlement metadata "${path}" must be an unsigned integer`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertMetadataValue(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assertMetadataValue(nested, `${path}.${key}`);
    }
    return;
  }
  throw new Error(`settlement metadata "${path}" must be an unsigned integer, string, array, or map`);
}

/**
 * Encode builder-code fields as an ERC-8021 Schema 2 suffix (with `0x`).
 * Validates every field and refuses to emit an empty suffix.
 */
export function encodeBuilderCodeSuffix(fields: BuilderCodeSuffixFields): Hex {
  if (fields.a !== undefined) assertBuilderCode(fields.a, 'a');
  if (fields.w !== undefined) assertBuilderCode(fields.w, 'w');
  const s = normalizeServiceCodes(fields.s);
  if (fields.m !== undefined) assertSettlementMetadata(fields.m);
  const hasAny =
    fields.a !== undefined || fields.w !== undefined || s.length > 0 || fields.m !== undefined;
  if (!hasAny) throw new Error('builder code suffix is empty');
  return encodeSchema2Suffix({
    ...(fields.a !== undefined ? { a: fields.a } : {}),
    ...(fields.w !== undefined ? { w: fields.w } : {}),
    ...(s.length ? { s } : {}),
    ...(fields.m !== undefined ? { m: fields.m as never } : {}),
  });
}

/** Parse an ERC-8021 Schema 2 suffix from settlement calldata. */
export function parseBuilderCodeSuffix(calldata: Hex): BuilderCodeSuffixFields | undefined {
  return parseBuilderCodeSuffixFromCalldata(calldata) as BuilderCodeSuffixFields | undefined;
}

/**
 * Append the ERC-8021 suffix to calldata. Returns the input unchanged when no
 * fields are configured. Throws on malformed calldata — never silently ships
 * unattributed bytes the caller meant to attribute.
 */
export function appendBuilderCode(data: Hex, fields?: BuilderCodeSuffixFields): Hex {
  if (!fields) return data;
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(data)) {
    throw new Error('calldata must be 0x-prefixed even-length hex to append a builder code');
  }
  return `${data}${encodeBuilderCodeSuffix(fields).slice(2)}` as Hex;
}

function splitCodes(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Builder-code fields from the environment:
 *   - `BASE_BUILDER_CODE` — app code (`a`); extra comma-separated entries become `s`
 *   - `X402_FACILITATOR_BUILDER_CODE` — facilitator wallet code (`w`)
 *   - `X402_SERVICE_BUILDER_CODES` — comma-separated service codes (`s`)
 */
export function builderCodeFieldsFromEnv(
  env: NodeJS.ProcessEnv = process.env
): BuilderCodeSuffixFields | undefined {
  const appCodes = splitCodes(env.BASE_BUILDER_CODE);
  const walletCodes = splitCodes(env.X402_FACILITATOR_BUILDER_CODE);
  const serviceCodes = splitCodes(env.X402_SERVICE_BUILDER_CODES);
  if (appCodes.length === 0 && walletCodes.length === 0 && serviceCodes.length === 0) {
    return undefined;
  }
  const [a, ...extraApp] = appCodes;
  if (a !== undefined) assertBuilderCode(a, 'BASE_BUILDER_CODE');
  const [w, ...extraWallet] = walletCodes;
  if (w !== undefined) assertBuilderCode(w, 'X402_FACILITATOR_BUILDER_CODE');
  const s = [...extraApp, ...extraWallet, ...serviceCodes];
  for (const code of s) assertBuilderCode(code, 'service builder code');
  if (s.length > MAX_SERVICE_CODES) {
    throw new Error(`builder code service list exceeds ${MAX_SERVICE_CODES} entries`);
  }
  return {
    ...(a !== undefined ? { a } : {}),
    ...(w !== undefined ? { w } : {}),
    ...(s.length ? { s } : {}),
  };
}

/**
 * The `extensions["builder-code"]` declaration for `PaymentRequired`: the app
 * code (`a`) and optional server service codes (`s`). Undefined when no app
 * code is configured.
 */
export function builderCodeExtensionFromEnv(
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> | undefined {
  const fields = builderCodeFieldsFromEnv(env);
  if (!fields?.a) return undefined;
  const services = fields.s
    ? typeof fields.s === 'string'
      ? [fields.s]
      : [...fields.s]
    : undefined;
  if (services && services.length > MAX_SERVER_SERVICE_CODES) {
    throw new Error(
      `server builder code declaration exceeds ${MAX_SERVER_SERVICE_CODES} service codes`
    );
  }
  const declared = declareBuilderCodeExtension(fields.a, services);
  return { [BUILDER_CODE]: declared };
}

export interface BuilderCodeEchoProblem {
  code: 'extension_echo_mismatch';
  message: string;
}

/**
 * Resource-server echo validation (builder_code.md §Validation): the client
 * must echo the declared app code exactly, may not pad `s` beyond the combined
 * client + server budget, and any echoed `w`/`m` must follow the Schema 2
 * rules the encoder enforces (`w` a valid builder code, `m` an object whose
 * top-level keys start with `x402`). Returns the problem to reject with, or null.
 */
export function builderCodeEchoProblem(
  declared: Record<string, unknown> | undefined,
  payload: PaymentPayload | null | undefined
): BuilderCodeEchoProblem | null {
  const echoed = (payload?.extensions as
    | Record<string, { info?: { a?: unknown; s?: unknown; w?: unknown; m?: unknown } } | undefined>
    | undefined)?.[BUILDER_CODE]?.info;
  if (!echoed) return null;
  const declaredApp = (declared?.[BUILDER_CODE] as { info?: { a?: string } } | undefined)?.info?.a;
  if (echoed.a !== undefined && echoed.a !== declaredApp) {
    return {
      code: 'extension_echo_mismatch',
      message: `builder-code app code ${String(echoed.a)} does not match the declared app code ${String(declaredApp)}`,
    };
  }
  if (echoed.w !== undefined && !isValidBuilderCode(echoed.w)) {
    return {
      code: 'extension_echo_mismatch',
      message: `builder-code wallet code ${String(echoed.w)} is not a valid builder code`,
    };
  }
  const services =
    echoed.s === undefined ? [] : Array.isArray(echoed.s) ? echoed.s : [echoed.s];
  if (services.length > MAX_CLIENT_SERVICE_CODES + MAX_SERVER_SERVICE_CODES) {
    return {
      code: 'extension_echo_mismatch',
      message: `builder-code service codes exceed the combined budget of ${MAX_CLIENT_SERVICE_CODES + MAX_SERVER_SERVICE_CODES}`,
    };
  }
  if (echoed.m !== undefined) {
    if (!echoed.m || typeof echoed.m !== 'object' || Array.isArray(echoed.m)) {
      return {
        code: 'extension_echo_mismatch',
        message: 'builder-code settlement metadata must be an object with x402-prefixed keys',
      };
    }
    try {
      assertSettlementMetadata(echoed.m as Record<string, unknown>);
    } catch (error) {
      return {
        code: 'extension_echo_mismatch',
        message: `builder-code settlement metadata rejected: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return null;
}

/** The ERC-8021 suffix to configure on a wallet client for this chain, if any. */
export function dataSuffixForChain(
  chainKey: string,
  env: NodeJS.ProcessEnv = process.env
): Hex | undefined {
  if (!BUILDER_CODE_CHAIN_KEYS.has(chainKey)) return undefined;
  const fields = builderCodeFieldsFromEnv(env);
  return fields ? encodeBuilderCodeSuffix(fields) : undefined;
}
