/**
 * secrets.ts — Local secrets vault with rotation support for Abundance Protocol 2.0
 *
 * Provides in-memory secret storage with:
 *   - Secret versioning and rotation
 *   - Secret retrieval by name/version
 *   - Expiration tracking
 *   - Access audit logging (via ComplianceService)
 *   - Environment variable fallback
 *
 * Secrets are stored in-memory (process lifetime) and sourced from
 * environment variables at startup. Production deployment should mount
 * secrets via Docker secrets, Kubernetes secrets, or a secrets manager
 * (HashiCorp Vault, AWS Secrets Manager, etc.) and inject them as env vars.
 */

import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { ComplianceService } from '../compliance/service.js';

/** A single secret version. */
export interface SecretVersion {
  version: number;
  value: string; // plaintext — in production, encrypt at rest
  createdAt: string;
  expiresAt?: string;
  active: boolean;
}

/** Secret entry with version history. */
export interface SecretEntry {
  name: string;
  versions: SecretVersion[];
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** Result of secret retrieval. */
export interface SecretResult {
  name: string;
  version: number;
  value: string;
  expiresAt?: string;
  rotatedAt?: string;
}

/** Configuration for the secrets vault. */
export interface SecretsVaultConfig {
  /** Enable automatic rotation check on retrieval. */
  autoRotate?: boolean;
  /** Default TTL for new secrets (ms). Default: 90 days. */
  defaultTtlMs?: number;
  /** Compliance service for audit logging. */
  complianceService?: ComplianceService;
}

/**
 * SecretsVault — manages named secrets with versioned rotation.
 *
 * Usage:
 *   const vault = new SecretsVaultService(complianceService);
 *   vault.addSecret('LIT_API_KEY', process.env.LIT_API_KEY!);
 *   const secret = vault.getSecret('LIT_API_KEY');
 *   vault.rotateSecret('LIT_API_KEY', newValue);
 */
export class SecretsVaultService {
  private secrets = new Map<string, SecretEntry>();
  private readonly complianceService?: ComplianceService;
  private readonly defaultTtlMs: number;
  private readonly autoRotate: boolean;

  constructor(config: SecretsVaultConfig = {}) {
    this.complianceService = config.complianceService;
    this.defaultTtlMs = config.defaultTtlMs ?? 1000 * 60 * 60 * 24 * 90; // 90 days
    this.autoRotate = config.autoRotate ?? false;
  }

  // ------------------------------------------------------------------
  // Secret ingestion
  // ------------------------------------------------------------------

  /**
   * Add or update a secret from an environment variable or plaintext value.
   * If the secret already exists, creates a new version and marks the old
   * one inactive (rotation).
   */
  addSecret(name: string, value: string, ttlMs?: number): void {
    const now = new Date().toISOString();
    const expiresAt = ttlMs !== undefined
      ? new Date(Date.now() + ttlMs).toISOString()
      : this.defaultTtlMs > 0
        ? new Date(Date.now() + this.defaultTtlMs).toISOString()
        : undefined;

    const existing = this.secrets.get(name);
    const newVersion: SecretVersion = {
      version: existing ? existing.currentVersion + 1 : 1,
      value,
      createdAt: now,
      expiresAt,
      active: true,
    };

    if (existing) {
      // Mark previous version inactive
      existing.versions.forEach((v) => { v.active = false; });
      existing.currentVersion = newVersion.version;
      existing.versions.push(newVersion);
      existing.updatedAt = now;
    } else {
      this.secrets.set(name, {
        name,
        versions: [newVersion],
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (this.complianceService) {
      this.complianceService.recordEvent({
        eventType: 'admin_action',
        outcome: 'allowed',
        actorType: 'system',
        detail: `Secret ${existing ? 'rotated' : 'created'}: ${name} (v${newVersion.version})`,
        riskScore: existing ? 40 : 30,
        metadata: { secretName: name, version: newVersion.version },
      });
    }
  }

  /**
   * Load all secrets from environment variables with the given prefix.
   * e.g. loadFromEnv('ABUNDANCE_') loads ABUNDANCE_LIT_API_KEY as 'LIT_API_KEY'.
   */
  loadFromEnv(prefix: string): void {
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith(prefix) && value) {
        const name = key.slice(prefix.length);
        this.addSecret(name, value);
      }
    }
  }

  // ------------------------------------------------------------------
  // Secret retrieval
  // ------------------------------------------------------------------

  /**
   * Get a secret value by name. Returns the current active version.
   * Throws if the secret doesn't exist or has no active version.
   */
  getSecret(name: string): SecretResult {
    const entry = this.secrets.get(name);
    if (!entry) {
      throw new Error(`Secret not found: ${name}`);
    }

    const version = entry.versions.find((v) => v.active);
    if (!version) {
      throw new Error(`No active version for secret: ${name}`);
    }

    // Check expiration
    if (version.expiresAt && new Date(version.expiresAt) < new Date()) {
      throw new Error(`Secret expired: ${name} (v${version.version}, expired ${version.expiresAt})`);
    }

    return {
      name,
      version: version.version,
      value: version.value,
      expiresAt: version.expiresAt,
    };
  }

  /** Check if a secret exists and has an active (non-expired) version. */
  hasSecret(name: string): boolean {
    try {
      this.getSecret(name);
      return true;
    } catch {
      return false;
    }
  }

  /** List all secret names (without values). */
  listSecrets(): string[] {
    return Array.from(this.secrets.keys()).sort();
  }

  /** Get metadata for a secret (without the value). */
  getSecretMetadata(name: string): SecretEntry | null {
    return this.secrets.get(name) ?? null;
  }

  // ------------------------------------------------------------------
  // Secret rotation
  // ------------------------------------------------------------------

  /**
   * Rotate a secret to a new value. Creates a new version and deactivates
   * the previous one.
   */
  rotateSecret(name: string, newValue: string, ttlMs?: number): SecretResult {
    this.addSecret(name, newValue, ttlMs);
    return this.getSecret(name);
  }

  /**
   * Verify a candidate value against the current active secret using
   * constant-time comparison. Returns true if the values match.
   */
  verifySecret(name: string, candidate: string): boolean {
    try {
      const secret = this.getSecret(name);
      const candidateHash = createHash('sha256').update(candidate).digest();
      const secretHash = createHash('sha256').update(secret.value).digest();
      return timingSafeEqual(candidateHash, secretHash);
    } catch {
      return false;
    }
  }

  /** Revoke (deactivate) all versions of a secret. */
  revokeSecret(name: string): boolean {
    const entry = this.secrets.get(name);
    if (!entry) return false;

    entry.versions.forEach((v) => { v.active = false; });
    entry.currentVersion = 0;
    entry.updatedAt = new Date().toISOString();

    if (this.complianceService) {
      this.complianceService.recordEvent({
        eventType: 'admin_action',
        outcome: 'allowed',
        actorType: 'system',
        detail: `Secret revoked: ${name}`,
        riskScore: 50,
        metadata: { secretName: name },
      });
    }
    return true;
  }

  /** Get all expired secrets. */
  getExpiredSecrets(): string[] {
    const now = new Date();
    return Array.from(this.secrets.entries())
      .filter(([, entry]) =>
        entry.versions.some(
          (v) => v.active && v.expiresAt && new Date(v.expiresAt) < now
        )
      )
      .map(([name]) => name)
      .sort();
  }

  /** Get all secrets that need rotation (expired or no active version). */
  getSecretsNeedingRotation(): string[] {
    return Array.from(this.secrets.entries())
      .filter(([, entry]) => {
        const active = entry.versions.find((v) => v.active);
        if (!active) return true;
        if (active.expiresAt && new Date(active.expiresAt) < new Date()) return true;
        return false;
      })
      .map(([name]) => name)
      .sort();
  }

  /** Check if any secrets need rotation (for alerting). */
  needsRotation(): boolean {
    return this.getSecretsNeedingRotation().length > 0;
  }
}

export const secretsVault = new SecretsVaultService();
