# Abundance Protocol 2.0 — Status & Remaining Work

**Updated:** 2026-11-23 (after first-hand code review + fixes)
**Method:** every claim below verified by reading code and running tests/probes.

---

## ✅ Fixed & Verified This Session

| Item | Verification |
|------|--------------|
| Unauthenticated x402 treasury drain | Live exploit now blocked (401, 0 drained); regression test added |
| Sandbox demo regression (my P0 over-correction) | Sandbox settlement works for scoped `sandbox_operator` token (200); live roles/API keys forced to `aevum_live` |
| CSRF inert on `/api/bank/*` | Moved middleware after auth; no-token → 403, valid-token → 200; frontend now captures/echoes `X-CSRF-Token` |
| Bearer entity-binding | Entity-scoped token settling for another entity → 403 |
| `getSnapshot()` live references | Now `structuredClone` (no mutation leak) |
| Audit not persisted | `recordAudit` writes to Postgres `audit_events` |
| **PostgreSQL end-to-end** | `tests/e2e-postgres.ts` PASSES: settlement writes debit+credit ledger + hash-chained audit; chain integrity 0 invalid |
| Audit hash-chain encoding bug | `timestamp` stored as TEXT + `convert_to(...,'UTF8')` in view (DB is WIN1252, Node hashes UTF-8) |
| Dead modules → routes | Session keys, 2-of-3 custody, KYB, compliance summary, JWT refresh now exposed under `/api/bank/*` + `/api/auth/refresh` |
| Custody execution didn't apply decision | `executeCustodyProposal` now applies kill-switch/beneficiary change + audit (verified kill switch=true after 2-of-3) |
| Wrong WalletConnect SDK | Replaced wallet-side `web3wallet` with dApp-side `@walletconnect/sign-client`; typecheck fully clean |

**Test state:** 213 tests pass (12 files), 4 pre-existing mesh failures (unrelated `@libp2p/gossipsub` resolution). Bank tests 8/8. Security suite 81/81. `tsc --noEmit` = 0 errors.

---

## ⚠️ Honest Remaining Gaps (NOT done — do not claim these work)

### 1. WalletConnect v2 — code correct, NOT device-tested
The dApp-side `sign-client` integration compiles and is correctly structured, but:
- Requires a **WalletConnect Cloud project ID** (`WALLETCONNECT_PROJECT_ID`) to activate
- Requires **on-device testing** with MetaMask Mobile / Rainbow / Rabby
- Frontend still defaults to injected `window.ethereum`; WC path is gated behind the project ID
**Status: ready-to-activate, not verified on device.**

### 2. WebAuthn passkeys & OIDC — PLACEHOLDER crypto, deliberately NOT exposed
`src/identity/service.ts` passkey verification is a SHA-256 hash comparison (forgeable), and OIDC skips JWKS ID-token verification. These are **not production-safe** and are intentionally **not wired to routes**. A prominent warning is in the file.
**To make real:** integrate `@simplewebauthn/server` (WebAuthn) and `openid-client` (OIDC). The RBAC helpers are production-safe and already used.

### 3. MPC / Lit Protocol — simulation mode
`src/mpc/lit-client.ts` simulates threshold signing; no real Lit network connection. The 2-of-3 custody logic (propose/sign/execute) works in-memory, but actual threshold signatures require a Lit API key + network.
**To make real:** connect to Lit Cayenne testnet with a real API key.

### 4. Smart contract — Foundry tests written, executed, ALL PASSING

`test/AbundanceTreasuryEscrow.t.sol` — all 23 invariant fuzz tests pass at `--runs 1000`:
70/20/10 split conservation, kill switch blocks payments, per-tx cap enforcement,
daily cap with day-boundary reset, access control (only sponsor/manager can modify policy),
zero address rejections, invalid deadlines rejected, settlement requires locked status,
refund requires valid state, entity cannot be double-incorporated, reentrancy protection.
Foundry 1.10.0 installed at `D:\programs\foundry`. `forge-std` dependency installed.

NOT yet done: contract not deployed to QDay Aevum testnet, no third-party audit yet.
**To make real:** deploy to testnet, third-party audit.

### 5. Android native — code written, NOT compiled
`android/` Kotlin/Compose + StrongBox/Biometric/Play Integrity/FCM/FLAG_SECURE written but Android SDK not installed; never built or device-tested.
**To make real:** install Android SDK, build .aab, device-test each security control.

### 6. Operational hardening — partially done
- CI/CD pipeline: DONE (GitHub Actions with lint, test, foundry jobs)
- Docker/docker-compose: DONE (multi-stage Dockerfile + compose with PostgreSQL 18)
- Structured JSON logging: DONE (src/utils/logger.ts — JSON to stdout, LOG_LEVEL env var)
- Prometheus metrics: DONE (src/metrics/registry.ts + src/middleware/metrics.ts + /metrics endpoint)
- Secrets vault/rotation: DONE (src/security/secrets.ts — versioned secrets, rotation, expiration, env var loading)
- Secrets rotation scheduling: DONE (periodic check every hour in daemon startup, logs when rotation needed)
- Rate-limit alerting: DONE (Prometheus rateLimitViolationsTotal + rateLimitBlockedIdentifiers gauges, compliance event logging)
- MFA enforcement (TOTP): DONE (src/bank/auth.ts — enrollMFA, verifyMFA, completeMFALogin, isMFAEnrolled)
- Account lockout: DONE (src/bank/auth.ts — recordFailedLogin, isAccountLocked, clearFailedLogins, 5 attempts / 15 min lockout)
- Session fixation protection: DONE (src/bank/auth.ts — registerSession, invalidatePriorSessions, isSessionValid)
- Request size limits (1MB) + timeouts (30s): DONE (src/daemon/app.ts middleware)
- Security headers (HSTS, X-Frame-Options, X-Content-Type-Options): DONE (src/daemon/app.ts)
- Code coverage thresholds: DONE (vitest.config.ts — 85% lines/functions/statements, 75% branches)
- Pre-commit secrets detection: DONE (scripts/secrets-detect.sh)
- npm audit: PARTIAL (fixed 13 of 34 vulnerabilities; 21 require --force breaking changes — deferred to avoid regressions)
- Solidity nonReentrant on all state-changing functions: DONE
- onlySponsorAndManager for kill switch: DONE
- KYB/sanctions use simulated screening (no live Chainalysis/TRM API keys)

### 7. External certifications — not done
- Third-party smart contract audit
- Penetration test
- SOC 2 Type II evidence/certification

---

## Shippability Assessment (honest)

- **As a sandbox/demo treasury prototype:** shippable now (auth, x402, escrow, payroll, ledger, audit all work and are tested).
- **For real stablecoins / enterprise:** NOT yet. Blockers: real MPC network, real WebAuthn/OIDC libraries, Foundry audit + contract deployment, Android device verification, pen test, and operational hardening.

The core protocol + security primitives are solid and tested. The remaining work is **integration with real external services + verification**, not new feature code.
