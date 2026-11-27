---
sidebar_position: 1
title: Security Model
---

# Security model

Abundance Bank is engineered so that the treasury's rules cannot be bypassed by the entity they govern.

## Invariants

1. **Entity scoping** — a credential bound to `entityId=X` never acts on `entityId=Y` (enforced in route middleware and engine).
2. **Dual-control kill switch** — requires independent sponsor + manager approval.
3. **Custody signatures** — every signature verified via EIP-712 typed data bound to chain id, escrow, entity, action, nonce and deadline; no string trusted.
4. **Lockout accumulation** — failed logins accumulate; correct credentials don't bypass an active lock.
5. **MFA one-time challenge** — password login with MFA returns an opaque `challengeId`, never a token, until TOTP succeeds.
6. **Rate-limit blocks** — survive request-window rollover.
7. **paymentId non-reuse** — each x402 payment settles once.

## Authentication

- scrypt password hashing, constant-time comparison
- SIWE single-use nonces (replay-protected)
- TOTP MFA (Base32, SHA1, replay-protected steps)
- JWT rotation with family reuse detection
- CSRF double-submit cookie on state-changing endpoints
- Strict CORS allowlist

## Audit

- PostgreSQL double-entry ledger (credits = debits)
- Hash-chained audit events (`prev_hash → row_hash`)
- Row-level tenant isolation
- WORM export (S3 Object Lock / GCS Bucket Lock)

## Disclosure

See [SECURITY.md](https://github.com/salikshah/abundance-2.0/blob/main/SECURITY.md) for the vulnerability disclosure policy. Do not file public issues for vulnerabilities.