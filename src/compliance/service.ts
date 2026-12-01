/**
 * ComplianceService — SOC 2 Type II logging, rate limiting, KYB/KYC,
 * and sanctions screening against a self-hosted OpenSanctions `yente`.
 *
 * Provides enterprise-grade compliance for Abundance Protocol 2.0:
 *   - Immutable audit logging for SOC 2 Type II
 *   - Per-entity and per-API-key rate limiting
 *   - KYB application workflow with real sanctions screening (fail closed)
 *   - WAF-style request blocking
 */

import { createHash, randomBytes } from 'crypto';
import { Pool } from 'pg';
import { getPool } from '../db/pool.js';
import { LedgerService } from '../db/ledger.js';
import { IpfsAuditWorm, createIpfsAuditWormFromEnv } from '../audit/ipfs-worm.js';
import { RateLimitStore } from '../db/rate-limit-store.js';
import { APIKeyStore, KYBStore } from '../db/credential-store.js';
import { recordRateLimitViolation } from '../metrics/registry.js';
import {
  AddressScreeningService,
  AddressScreeningUnavailableError,
  type AddressScreeningRequest,
  type AddressScreeningResult,
} from './address-screening.js';
import {
  TravelRuleService,
  TravelRuleError,
  assessTravelRuleRequirement,
  type CounterpartyType,
  type Jurisdiction,
  type TravelRulePayloadInput,
  type TravelRuleRecord,
} from './travel-rule.js';
import {
  SanctionsScreener,
  ScreeningUnavailableError,
  describeSanctionsEnvironment,
  type SanctionsMatch,
  type SanctionsStatus,
  type ScreeningOutcome,
} from './sanctions.js';
import type {
  ComplianceEvent,
  ComplianceEventType,
  ComplianceOutcome,
  KYBApplication,
  KYBStatus,
  BeneficialOwner,
  SanctionsScreeningResult,
  APIKey,
  RateLimitConfig,
  SOC2ControlEvent,
  SOC2ControlCategory,
} from './types.js';

const COMPLIANCE_EVENT_TTL_MS = 1000 * 60 * 60 * 24 * 90; // 90-day retention

interface RateLimitEntry {
  key: string;
  count: number;
  windowStart: number;
  blockedUntil: number;
}

/**
 * ComplianceService handles all SOC 2 Type II compliance concerns.
 * Events are stored immutably (hash-chained like the audit log).
 */
export class ComplianceService {
  private readonly dbLedger: LedgerService;
  private screener?: SanctionsScreener;
  private addressScreener?: AddressScreeningService;
  private travelRule?: TravelRuleService;
  /** WORM export target, built from IPFS_API_URL on first use. Null means "not configured". */
  private worm?: IpfsAuditWorm;

  // In-memory stores (PostgreSQL in production)
  private events: ComplianceEvent[] = [];
  private readonly rateLimits = new RateLimitStore();
  private kybApplications = new KYBStore();
  private apiKeys = new APIKeyStore();

  // Default rate limits
  private readonly defaultRateLimit: RateLimitConfig = {
    windowMs: 60 * 1000, // 1 minute
    maxRequests: 100,
    blockDurationMs: 15 * 60 * 1000, // 15 minutes
  };

  constructor(
    dbLedger: LedgerService,
    options: {
      screener?: SanctionsScreener;
      addressScreener?: AddressScreeningService;
      travelRule?: TravelRuleService;
    } = {}
  ) {
    this.dbLedger = dbLedger;
    this.screener = options.screener;
    this.addressScreener = options.addressScreener;
    this.travelRule = options.travelRule;
  }

  /**
   * Address-layer screening for the payee of an outbound transfer (A6.5).
   * Unavailable screening throws, exactly as name screening does: a payment
   * must not settle because the vendor was down.
   */
  private addressScreeningService(): AddressScreeningService {
    if (!this.addressScreener) this.addressScreener = new AddressScreeningService();
    return this.addressScreener;
  }

  private travelRuleService(): TravelRuleService {
    if (!this.travelRule) {
      const url = process.env.DATABASE_URL ?? process.env.NEON_DATABASE_URL;
      this.travelRule = new TravelRuleService({ pool: url ? getPool(url) : null });
    }
    return this.travelRule;
  }

  async screenCounterpartyAddress(
    input: AddressScreeningRequest & { entityId: string; actorId?: string }
  ): Promise<AddressScreeningResult> {
    let result: AddressScreeningResult;
    try {
      result = await this.addressScreeningService().screenAddress(input);
    } catch (err) {
      const reason =
        err instanceof AddressScreeningUnavailableError ? err.reason : (err as Error).message;
      this.recordEvent({
        eventType: 'address_screening_unavailable',
        outcome: 'blocked',
        actorType: 'system',
        entityId: input.entityId,
        actorId: input.actorId,
        detail: `Address screening unavailable, refusing to settle: ${reason}`,
        action: 'address_screening',
        resource: input.address,
        requiresReview: true,
      });
      throw new AddressScreeningUnavailableError(reason);
    }

    this.recordEvent({
      eventType: result.canSettle ? 'address_screening_clear' : 'address_screening_hit',
      outcome: result.canSettle ? 'allowed' : 'blocked',
      actorType: 'system',
      entityId: input.entityId,
      actorId: input.actorId,
      detail: result.detail,
      action: 'address_screening',
      resource: input.address,
      riskScore: result.riskScore,
      requiresReview: !result.canSettle,
      metadata: {
        provider: result.provider,
        datasetVersion: result.datasetVersion,
        categories: result.categories,
      },
    });
    return result;
  }

  async captureTravelRule(
    input: TravelRulePayloadInput & { actorId?: string }
  ): Promise<TravelRuleRecord> {
    try {
      const record = await this.travelRuleService().capture(input);
      this.recordEvent({
        eventType: 'travel_rule_captured',
        outcome: 'allowed',
        actorType: 'system',
        entityId: input.entityId,
        actorId: input.actorId,
        detail: `Travel-rule payload stored for transfer ${input.transferId} (${record.payloadHash})`,
        action: 'travel_rule_capture',
        resource: input.transferId,
        metadata: { jurisdiction: input.jurisdiction, payloadHash: record.payloadHash },
      });
      return record;
    } catch (err) {
      const missing = err instanceof TravelRuleError ? err.missing : [];
      this.recordEvent({
        eventType: 'travel_rule_missing',
        outcome: 'blocked',
        actorType: 'system',
        entityId: input.entityId,
        actorId: input.actorId,
        detail: (err as Error).message,
        action: 'travel_rule_capture',
        resource: input.transferId,
        requiresReview: true,
        metadata: { missing },
      });
      throw err;
    }
  }

  /**
   * The pre-settlement gate for a cross-border outbound transfer: address
   * screening plus travel rule, in one call, with both halves recorded as
   * compliance events. Returns blockers instead of throwing so a caller can
   * show the operator every reason at once.
   */
  async assessOutboundTransfer(input: {
    entityId: string;
    transferId: string;
    address: string;
    chain: string;
    amountMicro: number;
    jurisdiction: Jurisdiction;
    counterpartyType: CounterpartyType;
    counterpartyName?: string;
    actorId?: string;
    travelRule?: Omit<TravelRulePayloadInput, 'transferId' | 'entityId' | 'jurisdiction' | 'counterpartyType' | 'amountMicro' | 'chain'>;
  }): Promise<{
    canSettle: boolean;
    blockers: string[];
    requirement: ReturnType<typeof assessTravelRuleRequirement>;
    address: AddressScreeningResult | null;
    travelRule: TravelRuleRecord | null;
  }> {
    const blockers: string[] = [];

    let address: AddressScreeningResult | null = null;
    try {
      address = await this.screenCounterpartyAddress({
        entityId: input.entityId,
        address: input.address,
        chain: input.chain,
        counterpartyName: input.counterpartyName,
        actorId: input.actorId,
      });
      if (!address.canSettle) blockers.push(`address screening: ${address.detail}`);
    } catch (err) {
      blockers.push(`address screening unavailable: ${(err as Error).message}`);
    }

    const requirement = assessTravelRuleRequirement({
      jurisdiction: input.jurisdiction,
      counterpartyType: input.counterpartyType,
      amountMicro: input.amountMicro,
    });

    let travelRule: TravelRuleRecord | null = null;
    if (requirement.required) {
      if (!input.travelRule) {
        blockers.push(`travel rule required: ${requirement.reason}`);
        this.recordEvent({
          eventType: 'travel_rule_missing',
          outcome: 'blocked',
          actorType: 'system',
          entityId: input.entityId,
          actorId: input.actorId,
          detail: `No travel-rule payload supplied for transfer ${input.transferId}: ${requirement.reason}`,
          action: 'travel_rule_capture',
          resource: input.transferId,
          requiresReview: true,
        });
      } else {
        try {
          travelRule = await this.captureTravelRule({
            ...input.travelRule,
            transferId: input.transferId,
            entityId: input.entityId,
            jurisdiction: input.jurisdiction,
            counterpartyType: input.counterpartyType,
            amountMicro: input.amountMicro,
            chain: input.chain,
            actorId: input.actorId,
          });
        } catch (err) {
          blockers.push(`travel rule rejected: ${(err as Error).message}`);
        }
      }
    }

    return { canSettle: blockers.length === 0, blockers, requirement, address, travelRule };
  }

  /**
   * The screener for this process, built from SANCTIONS_* configuration on
   * first use so a misconfigured deployment fails at the first screen rather
   * than at import time.
   */
  private sanctionsScreener(): SanctionsScreener {
    if (!this.screener) {
      this.screener = SanctionsScreener.fromEnv();
    }
    return this.screener;
  }

  // ------------------------------------------------------------------
  // SOC 2 Type II Audit Logging
  // ------------------------------------------------------------------

  /**
   * Record a compliance event. Events are immutable once written.
   * For SOC 2 Type II, events are retained for 90+ days and streamable
   * to WORM storage.
   */
  recordEvent(input: {
    eventType: ComplianceEventType;
    outcome: ComplianceOutcome;
    actorType: ComplianceEvent['actorType'];
    detail: string;
    actorId?: string;
    entityId?: string;
    ipAddress?: string;
    userAgent?: string;
    resource?: string;
    action?: string;
    riskScore?: number;
    requiresReview?: boolean;
    metadata?: Record<string, unknown>;
  }): ComplianceEvent {
    const id = `evt-${randomBytes(8).toString('hex')}`;
    const timestamp = new Date().toISOString();
    const riskScore = input.riskScore ?? this.calculateRiskScore(input);

    const event: ComplianceEvent = {
      id,
      timestamp,
      eventType: input.eventType,
      outcome: input.outcome,
      actorId: input.actorId,
      actorType: input.actorType,
      entityId: input.entityId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      resource: input.resource,
      action: input.action,
      detail: input.detail,
      riskScore,
      requiresReview: input.requiresReview ?? riskScore >= 70,
      metadata: input.metadata ?? {},
    };

    this.events.unshift(event);

    // Retention: keep only last 100k events in memory; production streams to WORM
    if (this.events.length > 100_000) {
      this.events.length = 100_000;
    }

    return event;
  }

  /** Get compliance events with optional filtering. */
  getEvents(filter?: {
    eventType?: ComplianceEventType;
    outcome?: ComplianceOutcome;
    actorId?: string;
    entityId?: string;
    requiresReview?: boolean;
    fromTimestamp?: string;
    toTimestamp?: string;
    minRiskScore?: number;
    limit?: number;
  }): ComplianceEvent[] {
    let result = [...this.events];

    if (filter?.eventType) {
      result = result.filter((e) => e.eventType === filter.eventType);
    }
    if (filter?.outcome) {
      result = result.filter((e) => e.outcome === filter.outcome);
    }
    if (filter?.actorId) {
      result = result.filter((e) => e.actorId === filter.actorId);
    }
    if (filter?.entityId) {
      result = result.filter((e) => e.entityId === filter.entityId);
    }
    if (filter?.requiresReview !== undefined) {
      result = result.filter((e) => e.requiresReview === filter.requiresReview);
    }
    if (filter?.fromTimestamp) {
      result = result.filter((e) => e.timestamp >= filter.fromTimestamp!);
    }
    if (filter?.toTimestamp) {
      result = result.filter((e) => e.timestamp <= filter.toTimestamp!);
    }
    if (filter?.minRiskScore !== undefined) {
      result = result.filter((e) => e.riskScore >= filter.minRiskScore!);
    }
    if (filter?.limit) {
      result = result.slice(0, filter.limit);
    }

    return result;
  }

  /** Get events requiring manual review (SOC 2 CC7.1 - anomaly detection). */
  getEventsRequiringReview(): ComplianceEvent[] {
    return this.events.filter((e) => e.requiresReview);
  }

  /** WORM export target, built from IPFS_API_URL on first use. */
  private wormExporter(): IpfsAuditWorm {
    if (!this.worm) this.worm = createIpfsAuditWormFromEnv();
    return this.worm;
  }

  /**
   * Export compliance events to immutable storage.
   *
   * When `IPFS_API_URL` is set, this writes the batch to IPFS and returns its CID
   * (content-addressed, tamper-evident). With no backend configured it returns
   * `cid: null` / `exported: false` — never a fabricated address, and never a bare
   * count that reads as though the events were written when they were not.
   */
  async streamEventsToWorm(sinceTimestamp?: string): Promise<{
    streamed: number;
    fromTimestamp: string;
    cid: string | null;
    exported: boolean;
  }> {
    const fromTimestamp = sinceTimestamp ?? '1970-01-01T00:00:00.000Z';
    const eventsToStream = this.events.filter(
      (e) => e.timestamp >= fromTimestamp
    );

    if (eventsToStream.length === 0) {
      return { streamed: 0, fromTimestamp, cid: null, exported: false };
    }

    const result = await this.wormExporter().export(eventsToStream);
    return {
      streamed: result.count,
      fromTimestamp,
      cid: result.cid,
      exported: result.cid !== null,
    };
  }

  // ------------------------------------------------------------------
  // Risk Scoring
  // ------------------------------------------------------------------

  private calculateRiskScore(input: {
    eventType: ComplianceEventType;
    outcome: ComplianceOutcome;
    actorType: ComplianceEvent['actorType'];
  }): number {
    let score = 0;

    // Base score by outcome
    switch (input.outcome) {
      case 'blocked': score += 40; break;
      case 'flagged': score += 60; break;
      case 'review': score += 80; break;
      case 'allowed': score += 10; break;
    }

    // Higher risk for sensitive event types
    const sensitiveTypes: ComplianceEventType[] = [
      'kill_switch_toggle',
      'treasury_write',
      'sanctions_hit',
      'permission_denied',
      'admin_action',
    ];
    if (sensitiveTypes.includes(input.eventType)) {
      score += 20;
    }

    return Math.min(score, 100);
  }

  // ------------------------------------------------------------------
  // Rate Limiting
  // ------------------------------------------------------------------

  /**
   * Check and enforce rate limit for a given key (API key, IP, user ID).
   * Returns { allowed, remaining, resetAt, retryAfterMs }.
   *
   * The counter and the block live in `RateLimitStore`: PostgreSQL when the
   * daemon has a database (one limit for every replica, kept across restarts),
   * a local map otherwise.
   */
  async checkRateLimit(input: {
    identifier: string; // API key hash, IP, or user ID
    config?: RateLimitConfig;
  }): Promise<{
    allowed: boolean;
    remaining: number;
    resetAt: number;
    retryAfterMs?: number;
  }> {
    const config = input.config ?? this.defaultRateLimit;
    const decision = await this.rateLimits.check(input.identifier, config);

    if (decision.exceeded) {
      // Record rate limit violation
      this.recordEvent({
        eventType: 'rate_limit_exceeded',
        outcome: 'blocked',
        actorType: 'api_key',
        detail: `Rate limit exceeded for ${input.identifier}: ${config.maxRequests + 1} requests in ${config.windowMs}ms`,
        ipAddress: input.identifier,
        riskScore: 60,
        requiresReview: true,
      });
      // Emit Prometheus alert metric
      recordRateLimitViolation(input.identifier);
    }

    if (!decision.allowed) {
      return {
        allowed: false,
        remaining: 0,
        resetAt: decision.resetAt,
        retryAfterMs: decision.retryAfterMs,
      };
    }

    return {
      allowed: true,
      remaining: decision.remaining,
      resetAt: decision.resetAt,
    };
  }

  /** Record a WAF block (suspicious request pattern). */
  recordWAFBlock(input: {
    identifier: string;
    reason: string;
    ipAddress?: string;
    userAgent?: string;
    riskScore?: number;
  }): ComplianceEvent {
    return this.recordEvent({
      eventType: 'waf_block',
      outcome: 'blocked',
      actorType: 'system',
      actorId: input.identifier,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      detail: `WAF block: ${input.reason}`,
      riskScore: input.riskScore ?? 80,
      requiresReview: true,
      metadata: { reason: input.reason },
    });
  }

  /** Get current rate limit status for an identifier. */
  getRateLimitStatus(identifier: string): RateLimitEntry | null {
    return this.rateLimits.peek(identifier);
  }

  /** Get count of identifiers currently blocked by rate limiting (all replicas). */
  getBlockedIdentifierCount(): Promise<number> {
    return this.rateLimits.blockedCount();
  }

  // ------------------------------------------------------------------
  // API Key Management
  // ------------------------------------------------------------------

  /**
   * Create a new API key for service-to-service access.
   * Returns the plaintext key ONCE (shown only at creation).
   */
  async createAPIKey(input: {
    name: string;
    entityId: string;
    scopes: string[];
    rateLimitConfig?: RateLimitConfig;
    expiresInDays?: number;
  }): Promise<{
    apiKey: APIKey;
    plaintextKey: string; // shown only once
  }> {
    const plaintextKey = `ab_${randomBytes(24).toString('hex')}`;
    const keyHash = createHash('sha256').update(plaintextKey).digest('hex');
    const keyPrefix = plaintextKey.slice(0, 8);
    const now = new Date().toISOString();

    const apiKey: APIKey = {
      id: `ak-${randomBytes(8).toString('hex')}`,
      name: input.name,
      keyPrefix,
      keyHash,
      entityId: input.entityId,
      scopes: input.scopes,
      rateLimitConfig: input.rateLimitConfig,
      createdAt: now,
      expiresAt: input.expiresInDays
        ? new Date(Date.now() + input.expiresInDays * 86400 * 1000).toISOString()
        : undefined,
      lastUsedAt: undefined,
      active: true,
    };

    await this.apiKeys.create(apiKey);

    // Record compliance event
    this.recordEvent({
      eventType: 'admin_action',
      outcome: 'allowed',
      actorType: 'system',
      entityId: input.entityId,
      detail: `API key created: ${input.name} (prefix: ${keyPrefix})`,
      riskScore: 30,
    });

    return { apiKey, plaintextKey };
  }

  /**
   * Validate an API key plaintext and return the APIKey record.
   * Reads the shared store, so a key minted by another replica works here.
   */
  async validateAPIKey(plaintextKey: string): Promise<APIKey | null> {
    const keyHash = createHash('sha256').update(plaintextKey).digest('hex');
    return this.apiKeys.findActiveByHash(keyHash);
  }

  /** Check if an API key has a specific scope. */
  checkAPIKeyScope(apiKey: APIKey, scope: string): boolean {
    return apiKey.scopes.includes(scope) || apiKey.scopes.includes('admin:all');
  }

  /** Revoke an API key. */
  async revokeAPIKey(keyPrefix: string): Promise<boolean> {
    const apiKey = await this.apiKeys.findByPrefix(keyPrefix);
    if (!apiKey) return false;
    if (!(await this.apiKeys.revoke(keyPrefix))) return false;

    this.recordEvent({
      eventType: 'admin_action',
      outcome: 'allowed',
      actorType: 'system',
      entityId: apiKey.entityId,
      detail: `API key revoked: ${apiKey.name}`,
      riskScore: 40,
    });
    return true;
  }

  /** List all API keys for an entity. */
  async listAPIKeys(entityId: string): Promise<Omit<APIKey, 'keyHash'>[]> {
    const keys = await this.apiKeys.listByEntity(entityId);
    return keys.map(({ keyHash, ...rest }) => rest);
  }

  // ------------------------------------------------------------------
  // KYB / KYC Onboarding
  // ------------------------------------------------------------------

  /**
   * Submit a KYB (Know Your Business) application.
   * Triggers sanctions screening via Chainalysis/TRM.
   */
  async submitKYBApplication(input: {
    entityId: string;
    legalName: string;
    taxId: string;
    incorporationJurisdiction: string;
    incorporationDate: string;
    sponsoringMember: string;
    windDownBeneficiary: string;
    website?: string;
    phone?: string;
    address: string;
    beneficialOwners: BeneficialOwner[];
  }): Promise<KYBApplication> {
    const id = `kyb-${randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();

    // Run sanctions screening
    const screening = await this.screenSanctions({
      entityName: input.legalName,
      taxId: input.taxId,
      beneficialOwners: input.beneficialOwners,
    });

    // Determine initial status based on screening
    let status: KYBStatus = 'pending';
    if (screening.riskLevel === 'critical' || screening.matchFound) {
      status = 'rejected';
    } else if (screening.riskLevel === 'high') {
      status = 'under_review';
    }

    const application: KYBApplication = {
      id,
      entityId: input.entityId,
      legalName: input.legalName,
      taxId: input.taxId,
      incorporationJurisdiction: input.incorporationJurisdiction,
      incorporationDate: input.incorporationDate,
      sponsoringMember: input.sponsoringMember,
      windDownBeneficiary: input.windDownBeneficiary,
      website: input.website,
      phone: input.phone,
      address: input.address,
      beneficialOwners: input.beneficialOwners.map((o) => ({
        ...o,
        // Hash ID number for storage (never store raw)
        idDocumentNumber: createHash('sha256').update(o.idDocumentNumber).digest('hex').slice(0, 16),
      })),
      status,
      submittedAt: now,
      sanctionsScreening: screening,
      createdAt: now,
      updatedAt: now,
    };

    await this.kybApplications.save(application);

    // Record compliance event
    this.recordEvent({
      eventType: 'kyb_submission',
      outcome: status === 'rejected' ? 'blocked' : 'allowed',
      actorType: 'user',
      actorId: input.sponsoringMember,
      entityId: input.entityId,
      detail: `KYB application submitted: ${input.legalName} (${input.incorporationJurisdiction})`,
      riskScore: screening.riskScore,
      requiresReview: status === 'under_review' || status === 'rejected',
      metadata: {
        screening: screening.riskLevel,
        matchFound: screening.matchFound,
      },
    });

    return application;
  }

  /** Get a KYB application by ID. */
  async getKYBApplication(id: string): Promise<KYBApplication | null> {
    return this.kybApplications.findById(id);
  }

  /** Get KYB application by entity ID. */
  async getKYBApplicationByEntity(entityId: string): Promise<KYBApplication | null> {
    return this.kybApplications.findByEntity(entityId);
  }

  /** Review and approve/reject a KYB application. */
  async reviewKYBApplication(input: {
    applicationId: string;
    reviewerId: string;
    status: 'approved' | 'rejected' | 'requires_additional_info';
    rejectionReason?: string;
  }): Promise<KYBApplication> {
    const app = await this.kybApplications.findById(input.applicationId);
    if (!app) throw new Error(`KYB application not found: ${input.applicationId}`);

    if (input.status === 'approved' && app.sanctionsScreening.matchFound) {
      throw new Error(
        `Cannot approve ${input.applicationId}: sanctions screening recorded a hit (${app.sanctionsScreening.details})`
      );
    }

    app.status = input.status;
    app.reviewedAt = new Date().toISOString();
    app.reviewedBy = input.reviewerId;
    app.rejectionReason = input.rejectionReason;
    app.updatedAt = new Date().toISOString();
    await this.kybApplications.save(app);

    this.recordEvent({
      eventType: app.status === 'approved' ? 'kyb_approved' : 'kyb_rejected',
      outcome: app.status === 'approved' ? 'allowed' : 'blocked',
      actorType: 'user',
      actorId: input.reviewerId,
      entityId: app.entityId,
      detail: `KYB application ${input.status}: ${app.legalName}`,
      riskScore: app.status === 'rejected' ? 70 : 20,
      requiresReview: app.status === 'requires_additional_info',
      metadata: { rejectionReason: input.rejectionReason },
    });

    return app;
  }

  /** List all KYB applications (admin view). */
  async listKYBApplications(status?: KYBStatus): Promise<KYBApplication[]> {
    return this.kybApplications.list(status);
  }

  // ------------------------------------------------------------------
  // Sanctions Screening (OpenSanctions yente)
  // ------------------------------------------------------------------

  /**
   * Screen an entity and its beneficial owners against OpenSanctions data
   * served by a self-hosted yente instance.
   *
   * Fails closed. If yente is disabled, unreachable, slow, returns non-2xx, or
   * answers with a body we cannot interpret, this throws
   * `ScreeningUnavailableError` and records the refusal as a blocked event.
   * Callers must treat that as "screening was not performed" and refuse to
   * proceed — never as "no matches".
   */
  async screenSanctions(input: {
    entityName: string;
    taxId: string;
    beneficialOwners: BeneficialOwner[];
  }): Promise<SanctionsScreeningResult> {
    let entityOutcome: ScreeningOutcome;
    const ownerOutcomes: ScreeningOutcome[] = [];
    try {
      const screener = this.sanctionsScreener();
      entityOutcome = await screener.screenOrganization({ name: input.entityName });
      for (const owner of input.beneficialOwners) {
        ownerOutcomes.push(await screener.screenPerson({ name: owner.fullName }));
      }
    } catch (err) {
      const reason =
        err instanceof ScreeningUnavailableError ? err.reason : (err as Error).message;
      this.recordEvent({
        eventType: 'sanctions_unavailable',
        outcome: 'blocked',
        actorType: 'system',
        detail: `Sanctions screening could not complete for "${input.entityName}": ${reason}`,
        riskScore: 100,
        requiresReview: true,
        metadata: { reason, screenedName: input.entityName },
      });
      if (err instanceof ScreeningUnavailableError) throw err;
      throw new ScreeningUnavailableError(reason);
    }

    const matches: SanctionsMatch[] = [...entityOutcome.matches];
    let topScore = entityOutcome.topScore;

    const flaggedOwners: string[] = [];
    input.beneficialOwners.forEach((owner, index) => {
      const outcome = ownerOutcomes[index];
      matches.push(...outcome.matches);
      topScore = Math.max(topScore, outcome.topScore);
      if (owner.sanctionsClear === false) flaggedOwners.push(owner.fullName);
    });

    matches.sort((a, b) => b.score - a.score);
    const matchFound = matches.length > 0 || flaggedOwners.length > 0;
    const matchConfidence = topScore > 0 ? Math.round(topScore * 100) : undefined;
    const riskScore = matchFound ? Math.max(matchConfidence ?? 0, 70) : 10;
    const riskLevel: 'low' | 'medium' | 'high' | 'critical' = matchFound
      ? riskScore >= 90
        ? 'critical'
        : 'high'
      : 'low';

    const threshold = entityOutcome.threshold;
    const details = matchFound
      ? `Sanctions screening recorded ${matches.length} match(es) at or above threshold ${threshold} ` +
        `(best score ${topScore.toFixed(3)}); dataset scope: ${entityOutcome.dataset}` +
        (flaggedOwners.length > 0
          ? `; beneficial owner(s) flagged on the application: ${flaggedOwners.join(', ')}`
          : '')
      : `No sanctions matches at or above threshold ${threshold} (best candidate score ${topScore.toFixed(3)}); ` +
        `dataset scope: ${entityOutcome.dataset}`;

    this.recordEvent({
      eventType: matchFound ? 'sanctions_hit' : 'sanctions_clear',
      outcome: matchFound ? 'blocked' : 'allowed',
      actorType: 'system',
      detail: `${input.entityName}: ${details}`,
      riskScore,
      requiresReview: matchFound,
      metadata: {
        screenedBy: 'yente',
        threshold,
        topScore,
        matches: matches.map((m) => ({ entityId: m.entityId, dataset: m.dataset, score: m.score })),
        flaggedOwners,
      },
    });

    return {
      screenedAt: entityOutcome.screenedAt,
      screenedBy: 'yente',
      matchFound,
      matchConfidence,
      matchType: matchFound ? 'sanctions' : 'none',
      entityName: matches[0]?.matchedName ?? flaggedOwners[0],
      riskScore,
      riskLevel,
      details,
      threshold,
      matches,
    };
  }

  /** Record a sanctions hit for compliance tracking. */
  recordSanctionsHit(input: {
    entityId: string;
    entityName: string;
    screenedBy: 'yente';
    matchConfidence: number;
    matchType: 'sanctions' | 'pep' | 'adverse_media';
    riskScore: number;
    detail: string;
  }): ComplianceEvent {
    return this.recordEvent({
      eventType: 'sanctions_hit',
      outcome: 'blocked',
      actorType: 'system',
      entityId: input.entityId,
      detail: `Sanctions hit: ${input.detail}`,
      riskScore: input.riskScore,
      requiresReview: true,
      metadata: {
        screenedBy: input.screenedBy,
        matchConfidence: input.matchConfidence,
        matchType: input.matchType,
        entityName: input.entityName,
      },
    });
  }

  // ------------------------------------------------------------------
  // SOC 2 Control Events
  // ------------------------------------------------------------------

  /** Record a SOC 2 Type II control event (for auditor evidence). */
  recordSOC2Control(input: {
    category: SOC2ControlCategory;
    controlId: string; // e.g., 'CC6.1', 'A1.2'
    description: string;
    evidence: Record<string, unknown>;
    tested: boolean;
    passed: boolean;
    auditorNotes?: string;
  }): SOC2ControlEvent {
    const event: SOC2ControlEvent = {
      id: `soc2-${randomBytes(8).toString('hex')}`,
      timestamp: new Date().toISOString(),
      category: input.category,
      controlId: input.controlId,
      description: input.description,
      evidence: input.evidence,
      tested: input.tested,
      passed: input.passed,
      auditorNotes: input.auditorNotes,
    };

    // Store alongside compliance events
    this.events.push({
      id: event.id,
      timestamp: event.timestamp,
      eventType: 'admin_action',
      outcome: input.passed ? 'allowed' : 'flagged',
      actorType: 'system',
      detail: `SOC 2 control ${input.controlId}: ${input.description}`,
      riskScore: input.passed ? 10 : 70,
      requiresReview: !input.passed,
      metadata: {
        soc2Category: input.category,
        controlId: input.controlId,
        tested: input.tested,
        passed: input.passed,
        evidence: input.evidence,
      },
    } as ComplianceEvent);

    return event;
  }

  /** Get SOC 2 control events by category. */
  getSOC2Controls(category?: SOC2ControlCategory): SOC2ControlEvent[] {
    return this.events
      .filter((e) => e.metadata?.soc2Category)
      .map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        category: e.metadata.soc2Category as SOC2ControlCategory,
        controlId: e.metadata.controlId as string,
        description: e.detail,
        evidence: e.metadata.evidence as Record<string, unknown>,
        tested: e.metadata.tested as boolean,
        passed: e.outcome === 'allowed',
        auditorNotes: e.metadata.auditorNotes as string | undefined,
      }))
      .filter((c) => !category || c.category === category);
  }

  /** Get compliance summary for SOC 2 auditor. */
  async getComplianceSummary(): Promise<{
    totalEvents: number;
    blockedEvents: number;
    flaggedEvents: number;
    eventsRequiringReview: number;
    kybApplications: { pending: number; approved: number; rejected: number };
    activeAPIKeys: number;
    sanctionsHits: number;
    sanctionsScreening: SanctionsStatus & {
      /** Screens refused because yente could not answer. */
      unavailableRefusals: number;
      lastUnavailableReason?: string;
    };
  }> {
    const blockedEvents = this.events.filter((e) => e.outcome === 'blocked').length;
    const flaggedEvents = this.events.filter((e) => e.outcome === 'flagged').length;
    const eventsRequiringReview = this.events.filter((e) => e.requiresReview).length;
    const apps = await this.kybApplications.list();
    const activeKeys = await this.apiKeys.activeCount();
    const sanctionsHits = this.events.filter((e) => e.eventType === 'sanctions_hit').length;
    const unavailable = this.events.filter((e) => e.eventType === 'sanctions_unavailable');

    return {
      totalEvents: this.events.length,
      blockedEvents,
      flaggedEvents,
      eventsRequiringReview,
      kybApplications: {
        pending: apps.filter((a) => a.status === 'pending').length,
        approved: apps.filter((a) => a.status === 'approved').length,
        rejected: apps.filter((a) => a.status === 'rejected').length,
      },
      activeAPIKeys: activeKeys,
      sanctionsHits,
      sanctionsScreening: {
        ...describeSanctionsEnvironment(),
        unavailableRefusals: unavailable.length,
        lastUnavailableReason: unavailable[0]?.metadata?.reason as string | undefined,
      },
    };
  }
}

export const complianceService = new ComplianceService(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (null as any) as unknown as import('../db/ledger.js').LedgerService
);
