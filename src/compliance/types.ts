/**
 * Compliance & Operations types for Abundance Protocol 2.0.
 *
 * Covers SOC 2 Type II logging, rate limiting, KYB/KYC onboarding,
 * sanctions screening (Chainalysis/TRM), and API key management.
 */

export type ComplianceEventType =
  | 'api_request'
  | 'auth_success'
  | 'auth_failure'
  | 'kyb_submission'
  | 'kyb_approved'
  | 'kyb_rejected'
  | 'sanctions_hit'
  | 'sanctions_clear'
  | 'sanctions_unavailable'
  | 'address_screening_hit'
  | 'address_screening_clear'
  | 'address_screening_unavailable'
  | 'travel_rule_captured'
  | 'travel_rule_missing'
  | 'rate_limit_exceeded'
  | 'waf_block'
  | 'treasury_write'
  | 'kill_switch_toggle'
  | 'session_key_rotate'
  | 'permission_denied'
  | 'data_export'
  | 'admin_action';

export type ComplianceOutcome = 'allowed' | 'blocked' | 'flagged' | 'review';

export interface ComplianceEvent {
  id: string;
  timestamp: string;
  eventType: ComplianceEventType;
  outcome: ComplianceOutcome;
  actorId?: string; // userId or agentId
  actorType: 'user' | 'agent' | 'system' | 'api_key';
  entityId?: string;
  ipAddress?: string;
  userAgent?: string;
  resource?: string;
  action?: string;
  detail: string;
  riskScore: number; // 0-100
  requiresReview: boolean;
  metadata: Record<string, unknown>;
}

/** Rate limit window configuration */
export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
  blockDurationMs: number;
}

/** KYB (Know Your Business) application status */
export type KYBStatus =
  | 'pending'
  | 'under_review'
  | 'approved'
  | 'rejected'
  | 'requires_additional_info';

export interface KYBApplication {
  id: string;
  entityId: string;
  legalName: string;
  taxId: string; // EIN or equivalent
  incorporationJurisdiction: string; // e.g., 'Delaware AIC'
  incorporationDate: string;
  sponsoringMember: string;
  windDownBeneficiary: string;
  website?: string;
  phone?: string;
  address: string;
  beneficialOwners: BeneficialOwner[];
  status: KYBStatus;
  submittedAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
  rejectionReason?: string;
  sanctionsScreening: SanctionsScreeningResult;
  createdAt: string;
  updatedAt: string;
}

export interface BeneficialOwner {
  id: string;
  fullName: string;
  ownershipPercentage: number;
  address: string;
  idDocumentType: 'passport' | 'drivers_license' | 'national_id';
  idDocumentNumber: string; // hashed in production
  sanctionsClear: boolean;
}

/** Sanctions screening result, produced by the OpenSanctions yente client */
export interface SanctionsScreeningResult {
  screenedAt: string;
  /** `yente` is the only live provider; `none` never leaves this service. */
  screenedBy: 'yente' | 'none';
  matchFound: boolean;
  matchConfidence?: number; // 0-100
  matchType?: 'sanctions' | 'pep' | 'adverse_media' | 'none';
  entityName?: string;
  riskScore: number; // 0-100
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  details: string;
  /** Score threshold the matches were measured against. */
  threshold?: number;
  /** Candidates at or above the threshold, best score first. */
  matches?: Array<{
    entityId: string;
    name: string;
    matchedName: string;
    score: number;
    dataset: string;
    datasets: string[];
    schema: string;
  }>;
}

/** API key for service-to-service access */
export interface APIKey {
  id: string;
  name: string;
  keyPrefix: string; // first 8 chars for identification
  keyHash: string; // hashed full key
  entityId: string;
  scopes: string[]; // e.g., ['treasury:read', 'x402:execute']
  rateLimitConfig?: RateLimitConfig;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  active: boolean;
}

/** SOC 2 Type II control category */
export type SOC2ControlCategory =
  | 'security'
  | 'availability'
  | 'confidentiality'
  | 'processing_integrity'
  | 'privacy';

export interface SOC2ControlEvent {
  id: string;
  timestamp: string;
  category: SOC2ControlCategory;
  controlId: string; // e.g., 'CC6.1', 'A1.2'
  description: string;
  evidence: Record<string, unknown>;
  tested: boolean;
  passed: boolean;
  auditorNotes?: string;
}
