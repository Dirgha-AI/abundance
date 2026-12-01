/**
 * IPFS WORM Audit Export Adapter
 *
 * Exports hash-chained audit events to IPFS for immutable, content-addressed
 * retention — an alternative to S3 Object Lock / GCS Bucket Lock.
 *
 * Why this exists (Filecoin / IPFS Dev Grants requirement):
 *   - The treasury already uses libp2p (IPFS stack) for its mesh.
 *   - Content-addressed storage (CID) gives a tamper-evident, WORM-equivalent
 *     guarantee: any mutation of the data changes the CID.
 *
 * Interface-compatible with the existing `streamAuditToWorm` hook so it can
 * be swapped in via env config without touching call sites.
 */

import { createHash } from 'crypto';

/** Minimal shape of a record that can be committed to WORM: a stable id and a timestamp. */
export interface WormRecord {
  id: string;
  timestamp: string;
}

/** Minimal IPFS client interface (so we don't hard-depend on a specific SDK). */
export interface IpfsAddResult {
  cid: string;
  size: number;
}

export interface IpfsClient {
  add(data: Uint8Array | string): Promise<IpfsAddResult>;
}

/** Recursively sort object keys so the serialized batch (and therefore the CID) is stable. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * Content-addressed WORM export for audit records.
 *
 * Each batch is serialized deterministically, hashed, and added to IPFS.
 * The returned CID is the immutable address of that exact batch — any
 * change to the records produces a different CID.
 */
export class IpfsAuditWorm {
  private lastCid: string | null = null;

  constructor(private readonly client?: IpfsClient) {}

  /** Whether a real IPFS client is configured. */
  isConfigured(): boolean {
    return Boolean(this.client);
  }

  /**
   * Export a batch of records to IPFS.
   * Returns the CID (content identifier) of the immutable batch, or null when no IPFS client is
   * configured — a null CID must be read as "not exported", never as an address.
   */
  async export(events: WormRecord[]): Promise<{
    cid: string | null;
    count: number;
    batchHash: string;
  }> {
    if (events.length === 0) {
      throw new Error('No audit events to export');
    }

    // Deterministic serialization: sort by id and canonicalize key order so the
    // CID is stable for a given batch and changes if any event changes.
    const canonical = canonicalize(
      events.slice().sort((a, b) => a.id.localeCompare(b.id))
    );

    const serialized = JSON.stringify(canonical);
    const batchHash = createHash('sha256').update(serialized).digest('hex');

    if (!this.client) {
      // No IPFS client: report no CID at all. Returning a `bafy…` string here would look like a
      // real IPFS address and resolve to nothing, which in an audit export is a misrepresentation.
      // The deterministic batch hash is still returned so the pipeline is testable without a node.
      return { cid: null, count: events.length, batchHash };
    }

    const result = await this.client.add(serialized);
    this.lastCid = result.cid;
    return { cid: result.cid, count: events.length, batchHash };
  }

  /** Last exported CID (for chaining / audit trail). */
  getLastCid(): string | null {
    return this.lastCid;
  }
}

/**
 * Build an IpfsAuditWorm from environment config.
 * Set IPFS_API_URL to a running IPFS node's API to enable real export.
 */
export function createIpfsAuditWormFromEnv(): IpfsAuditWorm {
  const apiUrl = process.env.IPFS_API_URL;
  if (!apiUrl) {
    return new IpfsAuditWorm();
  }
  // Lazy import so the dependency is optional.
  const client: IpfsClient = {
    async add(data: Uint8Array | string): Promise<IpfsAddResult> {
      const res = await fetch(`${apiUrl}/api/v0/add?pin=true`, {
        method: 'POST',
        body: data as BodyInit,
      });
      if (!res.ok) {
        throw new Error(`IPFS add failed: ${res.status} ${res.statusText}`);
      }
      const out = (await res.json()) as { Hash: string; Size: string };
      return { cid: out.Hash, size: Number(out.Size) };
    },
  };
  return new IpfsAuditWorm(client);
}