/**
 * x402 `bazaar` extension — machine-readable discovery for paid resources.
 *
 * The resource server declares what a paid endpoint accepts and returns in
 * `PaymentRequired.extensions.bazaar` (`{ info, schema }`). A facilitator that
 * receives a payment carrying the echoed extension validates it, catalogs the
 * resource, and reports the outcome in the `EXTENSION-RESPONSES` sidechannel
 * header (`{ bazaar: { status: "success" | "processing" | "rejected" } }`).
 *
 * Discovery endpoints let clients browse and search the catalog:
 *   - `GET /api/x402/discovery/resources`
 *   - `GET /api/x402/discovery/search`
 */

import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import {
  BAZAAR,
  bazaarResourceServerExtension,
  declareDiscoveryExtension,
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
  type DiscoveryExtension,
  type DiscoveryResourcesResponse,
  type ListDiscoveryResourcesParams,
  type SearchDiscoveryResourcesParams,
  type SearchDiscoveryResourcesResponse,
} from '@x402/extensions/bazaar';

export const BAZAAR_EXTENSION = BAZAAR.key;
export const EXTENSION_RESPONSES_HEADER = 'EXTENSION-RESPONSES';

export interface BazaarResourceInput {
  resourceUrl: string;
  path: string;
  routePattern?: string;
  outputExample?: unknown;
  outputSchema?: Record<string, unknown>;
}

/**
 * The `extensions.bazaar` object for a GET resource: input (method, path
 * params) and output (example + schema), enriched with the route template.
 */
export function bazaarExtensionForResource(input: BazaarResourceInput): Record<string, unknown> {
  // The SDK's input type omits `method` even though its runtime and docs use it.
  const declared = declareDiscoveryExtension({
    method: 'GET',
    output: {
      ...(input.outputExample !== undefined ? { example: input.outputExample } : {}),
      ...(input.outputSchema ? { schema: input.outputSchema } : {}),
    },
  } as unknown as Parameters<typeof declareDiscoveryExtension>[0]);
  const extension = declared[BAZAAR_EXTENSION] as DiscoveryExtension;
  const enriched = bazaarResourceServerExtension.enrichDeclaration?.(extension, {
    method: 'GET',
    ...(input.routePattern ? { routePattern: input.routePattern } : {}),
    adapter: { getPath: () => input.path, getUrl: () => input.resourceUrl },
  }) as DiscoveryExtension | undefined;
  return { [BAZAAR_EXTENSION]: enriched ?? extension };
}

export interface X402DiscoveryCatalogEntry {
  resource: string;
  type: string;
  x402Version: number;
  accepts: PaymentRequirements[];
  lastUpdated: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
  extensions?: Record<string, unknown>;
}

function matchesFilters(
  entry: X402DiscoveryCatalogEntry,
  params: Pick<ListDiscoveryResourcesParams, 'type' | 'payTo' | 'scheme' | 'network' | 'extensions'>
): boolean {
  if (params.type && entry.type !== params.type) return false;
  if (params.scheme && !entry.accepts.some((a) => a.scheme === params.scheme)) return false;
  if (params.network && !entry.accepts.some((a) => a.network === params.network)) return false;
  if (
    params.payTo &&
    !entry.accepts.some((a) => a.payTo.toLowerCase() === params.payTo!.toLowerCase())
  ) {
    return false;
  }
  if (params.extensions && !(entry.extensions && params.extensions in entry.extensions)) {
    return false;
  }
  return true;
}

function clampLimit(limit: number | undefined, fallback = 20, max = 100): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), max);
}

function searchHaystack(entry: X402DiscoveryCatalogEntry): string {
  return [
    entry.resource,
    entry.description ?? '',
    entry.serviceName ?? '',
    (entry.tags ?? []).join(' '),
    entry.extensions ? JSON.stringify(entry.extensions) : '',
  ]
    .join(' ')
    .toLowerCase();
}

/**
 * In-memory discovery catalog. Entries come from two places: the treasury's
 * own listings (built live from the bank) and resources cataloged from
 * validated bazaar extensions on incoming payments.
 */
export class X402DiscoveryCatalog {
  private readonly entries = new Map<string, X402DiscoveryCatalogEntry>();

  upsert(entry: X402DiscoveryCatalogEntry): void {
    this.entries.set(entry.resource, entry);
  }

  remove(resource: string): void {
    this.entries.delete(resource);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }

  all(): X402DiscoveryCatalogEntry[] {
    return Array.from(this.entries.values());
  }

  private merged(live: X402DiscoveryCatalogEntry[] = []): X402DiscoveryCatalogEntry[] {
    const byResource = new Map<string, X402DiscoveryCatalogEntry>();
    for (const entry of live) byResource.set(entry.resource, entry);
    for (const entry of this.entries.values()) byResource.set(entry.resource, entry);
    return Array.from(byResource.values());
  }

  list(
    params: ListDiscoveryResourcesParams = {},
    live: X402DiscoveryCatalogEntry[] = []
  ): DiscoveryResourcesResponse {
    const limit = clampLimit(params.limit);
    const offset = Math.max(0, Math.trunc(params.offset ?? 0) || 0);
    const matching = this.merged(live)
      .filter((entry) => matchesFilters(entry, params))
      .sort((a, b) => a.resource.localeCompare(b.resource));
    return {
      x402Version: 2,
      items: matching.slice(offset, offset + limit),
      pagination: { limit, offset, total: matching.length },
    };
  }

  search(
    params: SearchDiscoveryResourcesParams,
    live: X402DiscoveryCatalogEntry[] = []
  ): SearchDiscoveryResourcesResponse {
    const limit = clampLimit(params.limit);
    const tokens = params.query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    const scored = this.merged(live)
      .filter((entry) => matchesFilters(entry, params))
      .map((entry) => {
        const haystack = searchHaystack(entry);
        let score = 0;
        for (const token of tokens) {
          if (!haystack.includes(token)) return { entry, score: -1 };
          score += haystack.split(token).length - 1;
        }
        return { entry, score };
      })
      .filter(({ score }) => score >= 0)
      .sort((a, b) => b.score - a.score || a.entry.resource.localeCompare(b.entry.resource));
    const resources = scored.slice(0, limit).map(({ entry }) => entry);
    return {
      x402Version: 2,
      resources,
      ...(scored.length > limit ? { partialResults: true } : {}),
      pagination: null,
    };
  }
}

export interface BazaarProcessingResult {
  /** Value for the `EXTENSION-RESPONSES` sidechannel header, when bazaar was present. */
  extensionResponses?: Record<string, unknown>;
  /** Validated discovery info to catalog, when the extension passed validation. */
  discovery?: { info: DiscoveryExtension['info']; routeTemplate?: string };
}

/**
 * Validate the bazaar extension echoed in a `PaymentPayload` and produce the
 * facilitator's sidechannel outcome. A payload without bazaar produces nothing.
 */
export function processBazaarPayload(
  payload: PaymentPayload | null | undefined
): BazaarProcessingResult {
  const extensions = payload?.extensions as Record<string, unknown> | undefined;
  const raw = extensions?.[BAZAAR_EXTENSION];
  if (!raw || typeof raw !== 'object') return {};

  const spec = validateDiscoveryExtensionSpec(raw as Record<string, unknown>);
  if (!spec.valid) {
    return {
      extensionResponses: {
        [BAZAAR_EXTENSION]: {
          status: 'rejected',
          rejectedReason: spec.errors?.join('; ') || 'bazaar extension failed spec validation',
        },
      },
    };
  }
  const internal = validateDiscoveryExtension(raw as DiscoveryExtension);
  if (!internal.valid) {
    return {
      extensionResponses: {
        [BAZAAR_EXTENSION]: {
          status: 'rejected',
          rejectedReason: internal.errors?.join('; ') || 'bazaar info failed schema validation',
        },
      },
    };
  }
  const extension = raw as DiscoveryExtension & { routeTemplate?: string };
  return {
    extensionResponses: { [BAZAAR_EXTENSION]: { status: 'success' } },
    discovery: {
      info: extension.info,
      ...(typeof extension.routeTemplate === 'string'
        ? { routeTemplate: extension.routeTemplate }
        : {}),
    },
  };
}

/** Base64-encoded JSON for the `EXTENSION-RESPONSES` header. */
export function encodeExtensionResponses(responses: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(responses), 'utf8').toString('base64');
}

/** Decode an `EXTENSION-RESPONSES` header (throws on malformed input). */
export function decodeExtensionResponses(header: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('EXTENSION-RESPONSES must be a base64-encoded JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Build a catalog entry for a resource whose bazaar extension validated. */
export function catalogEntryFromBazaar(input: {
  resourceUrl: string;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
  accepts: PaymentRequirements[];
  /** The bazaar extension object (`{ info, schema?, routeTemplate? }`). */
  extension: Record<string, unknown>;
  lastUpdated?: string;
}): X402DiscoveryCatalogEntry {
  return {
    resource: input.resourceUrl,
    type: 'http',
    x402Version: 2,
    accepts: input.accepts,
    lastUpdated: input.lastUpdated ?? new Date().toISOString(),
    ...(input.description ? { description: input.description } : {}),
    ...(input.mimeType ? { mimeType: input.mimeType } : {}),
    ...(input.serviceName ? { serviceName: input.serviceName } : {}),
    ...(input.tags?.length ? { tags: input.tags } : {}),
    ...(input.iconUrl ? { iconUrl: input.iconUrl } : {}),
    extensions: { [BAZAAR_EXTENSION]: input.extension },
  };
}
