---
sidebar_position: 1
title: Authentication
---

# Authentication

Abundance Bank supports three login modes and a full RBAC permission model.

## Modes

| Mode | Endpoint | Notes |
|------|----------|-------|
| SIWE wallet | `POST /api/auth/wallet/nonce` → `POST /api/auth/wallet/verify` | EIP-191 single-use nonce, zero-gas |
| Sponsoring member | `POST /api/auth/setup` (first run) → `POST /api/auth/login` | scrypt-hashed, setup locks after first claim |
| Sandbox | `POST /api/auth/sandbox` | Scoped `sandbox_operator` token for demos |

## MFA (TOTP)

When MFA is enrolled, password login returns an opaque `challengeId` (no token). Complete with:

```bash
POST /api/auth/mfa/enroll          # begin enrollment (password required)
POST /api/auth/mfa/enroll/confirm  # confirm with a valid TOTP code
POST /api/auth/mfa/verify          # complete login: { challengeId, mfaCode }
```

Secrets are RFC 4648 Base32, HMAC-SHA1, 30-second steps, replay-protected.

## Tokens

- Access tokens are JWTs (HS256), held in memory only.
- Refresh tokens rotate with family-based reuse detection.
- `POST /api/auth/refresh` exchanges a refresh token for a new pair.
- `POST /api/auth/logout` revokes the token server-side (JTI set).

## RBAC roles

| Role | Key permissions |
|------|-----------------|
| `viewer` | `treasury:read`, `payroll:view`, `audit:read` |
| `fleet_operator` | + `x402:execute`, `escrow:create`, `escrow:settle`, `payroll:run` |
| `treasury_approver` | + `treasury:write`, `escrow:dispute`, `escrow:refund`, `entity:update_policy`, `session_key:manage` |
| `sponsoring_member` | All, including `kill_switch:toggle`, `entity:incorporate`, `admin:all` |

## Entity scoping

A credential can be bound to a single `entityId`. An entity-scoped credential cannot act on another entity's resources (403). See [API reference](/docs/api/bank).