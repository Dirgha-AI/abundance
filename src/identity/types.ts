/**
 * Enterprise Identity & Access Management types for Abundance Protocol 2.0.
 *
 * Four RBAC roles:
 *   - Viewer:       read-only access to treasury, ledger, escrow
 *   - Fleet Operator: can execute x402 payments, manage escrow jobs, view payroll
 *   - Treasury Approver: can approve spend caps, disarm kill switch, incorporate entities
 *   - Sponsoring Member: full access + kill switch + wind-down beneficiary + 2-of-3 multisig
 */

export type EnterpriseRole =
  | 'viewer'
  | 'fleet_operator'
  | 'treasury_approver'
  | 'sponsoring_member';

export type IdentityMethod =
  | 'password'
  | 'siwe_wallet'
  | 'sandbox'
  | 'webauthn_passkey'
  | 'oidc_sso';

export interface EnterpriseAuthSession {
  jti: string;
  sub: string; // userId
  email?: string;
  /** When present, this session is restricted to a single entity. */
  entityId?: string;
  displayName: string;
  role: EnterpriseRole;
  method: IdentityMethod;
  walletAddress?: `0x${string}`;
  passkeyId?: string; // WebAuthn credential ID
  oidcProvider?: string; // OIDC issuer
  oidcSubject?: string; // OIDC subject identifier
  issuedAt: number;
  expiresAt: number;
  permissions: Permission[];
}

/** Granular permissions mapped to RBAC roles */
export type Permission =
  | 'treasury:read'
  | 'treasury:write'
  | 'x402:execute'
  | 'x402:approve'
  | 'escrow:create'
  | 'escrow:settle'
  | 'escrow:dispute'
  | 'escrow:refund'
  | 'payroll:run'
  | 'payroll:view'
  | 'entity:incorporate'
  | 'entity:update_policy'
  | 'kill_switch:toggle'
  | 'session_key:manage'
  | 'audit:read'
  | 'admin:all';

export const ROLE_PERMISSIONS: Record<EnterpriseRole, Permission[]> = {
  viewer: [
    'treasury:read',
    'payroll:view',
    'audit:read',
  ],
  fleet_operator: [
    'treasury:read',
    'x402:execute',
    'escrow:create',
    'escrow:settle',
    'payroll:run',
    'payroll:view',
    'audit:read',
  ],
  treasury_approver: [
    'treasury:read',
    'treasury:write',
    'x402:execute',
    'x402:approve',
    'escrow:create',
    'escrow:settle',
    'escrow:dispute',
    'escrow:refund',
    'payroll:run',
    'payroll:view',
    'entity:update_policy',
    'session_key:manage',
    'audit:read',
  ],
  sponsoring_member: [
    'treasury:read',
    'treasury:write',
    'x402:execute',
    'x402:approve',
    'escrow:create',
    'escrow:settle',
    'escrow:dispute',
    'escrow:refund',
    'payroll:run',
    'payroll:view',
    'entity:incorporate',
    'entity:update_policy',
    'kill_switch:toggle',
    'session_key:manage',
    'audit:read',
    'admin:all',
  ],
};

export function hasPermission(
  session: EnterpriseAuthSession,
  permission: Permission
): boolean {
  return session.permissions.includes(permission) || session.permissions.includes('admin:all');
}

export function permissionsForRole(role: EnterpriseRole): Permission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}

/** WebAuthn authenticator transports */
export type PasskeyTransport =
  | 'usb'
  | 'nfc'
  | 'ble'
  | 'internal'
  | 'hybrid'
  | 'smart-card';

/** WebAuthn credential stored per user */
export interface StoredPasskeyCredential {
  id: string;
  userId: string;
  publicKey: string; // base64url-encoded COSE public key
  counter: number;
  transports: PasskeyTransport[];
  createdAt: string;
  lastUsedAt?: string;
}

/** OIDC provider configuration */
export interface OIDCProviderConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userInfoEndpoint: string;
  jwksUri: string;
  redirectUri: string;
  scopes: string[];
}

// SAML is not supported: the placeholder SAMLProviderConfig interface and the
// registerSAMLProvider surface were removed in A0.3 rather than shipping an
// unverified SSO path. OIDC + WebAuthn are the supported enterprise mechanisms.
