# Abundance Protocol 2.0 — Critical Red Analysis

**Date:** 2026-11-23  
**Status:** Internal security review — NOT for public release  
**Scope:** All code committed to `D:\Projects\Public\abundance protocol 2.0` (11 local commits, not pushed)

---

## Executive Summary

Abundance Protocol 2.0 is a **prototype-grade implementation** with production-grade *claims* in documentation and architecture. Many security-critical subsystems run in **simulation/fallback mode** when external dependencies are absent. The codebase passes its existing test suite, but that test suite does not cover the attack surface that matters for a treasury handling real stablecoins.

**Bottom line:** Do not deploy to mainnet with real funds until every "FAKE CLAIM" below is remediated and every "REAL VULNERABILITY" is fixed.

---

## Part 1: Fake Claims vs. Reality

| Claim in Docs/Code | Reality | Gap Severity |
|-------------------|---------|--------------|
| "PostgreSQL-backed double-entry treasury ledger" | `src/db/ledger.ts` uses in-memory `Map`s when `DATABASE_URL` is unset. PostgreSQL code paths exist but are **never exercised by tests** (no DB available locally). | CRITICAL |
| "Hash-chained immutable audit log → WORM (S3/GCS Object Lock)" | `src/db/ledger.ts` keeps an in-memory `auditLog[]` array. `streamAuditToWorm()` returns a count; no S3/GCS client exists, no Object Lock bucket configured. | CRITICAL |
| "Server-enforced session authentication" | Tokens are `base64url(JSON) . HMAC-SHA256` — **not JWTs**, no standard claims, no key rotation, no refresh tokens. Sessions stored in-memory `Map` and `Set`. | HIGH |
| "Lit Protocol MPC client (threshold signing)" | `src/mpc/lit-client.ts` runs in **simulation mode**. `@lit-protocol/*` packages are not installed; `init()` is a no-op. No real MPC network connection. | HIGH |
| "WalletConnect v2 for Android deep-linking" | `npm view @walletconnect/client version` returns `1.8.0` (v1, deprecated). `src/walletconnect/service.ts` imports v2 symbols that do not exist in v1. TypeScript errors remain unresolved. | HIGH |
| "11/11 tests passed cleanly" | `npx vitest run` shows `11 passed | 4 failed`. The 4 failures are pre-existing `@libp2p/gossipsub` module-resolution issues. Bank security tests use `node:test` via `tsx`, **not vitest**. | MEDIUM |
| "Foundry formal invariant fuzzing" | `test/AbundanceTreasuryEscrow.t.sol` exists but **Foundry is not installed locally**; fuzz tests have never been executed. | HIGH |
| "Android Path B native build" | 13 Kotlin files + Gradle config written, but **Android SDK is not installed**, project never compiled, never signed, never tested on device/emulator. | HIGH |
| "SOC 2 Type II logging" | `src/compliance/service.ts` writes in-memory events. No auditor, no certification, no evidence retention policy, no WORM backup. | HIGH |
| "Certificate pinning" | `src/android/.../network_security_config.xml` contains `REPLACE_WITH_ACTUAL_SPKI_PIN` placeholders. No real pins, no rotation process. | HIGH |
| "Play Integrity API blocks rooted devices" | `src/android/.../PlayIntegrityChecker.kt` written but **never compiled or tested**. Google Play Integrity API not integrated with any backend verification endpoint. | HIGH |

---

## Part 2: Real Vulnerabilities & Gaps

### A. Authentication & Session Security

| # | Vulnerability | Location | Exploit Impact |
|---|--------------|----------|----------------|
| A1 | **No CSRF protection** on state-changing endpoints (`/api/bank/*`, `/api/auth/setup`, `/api/auth/login`) | `src/routes/bank.ts` | Attacker can forge requests from a victim's authenticated browser to transfer funds, toggle kill switch, etc. |
| A2 | **No CORS configuration** | `src/routes/bank.ts` | Any origin can make authenticated requests if cookies/credentials are sent. |
| A3 | **No refresh token rotation** | `src/bank/auth.ts` | Single long-lived token (8h TTL). If stolen, valid for full window. No way to detect reuse after theft. |
| A4 | **No MFA enforcement** for high-value operations | `src/bank/auth.ts`, `src/bank/engine.ts` | Kill switch, spend-cap changes, and large transfers require only a password/SIWE signature — no second factor. |
| A5 | **Session secrets regenerated on restart** | `src/bank/auth.ts` line 45: `randomBytes(32)` fallback | All existing sessions invalidated on server restart. No key rotation, no key backup. |
| A6 | **Tokens are not JWTs** | `src/bank/auth.ts` | No standard `iss`, `aud`, `nbf`, `jti` enforcement. Custom token format means no ecosystem tooling can validate. |
| A7 | **No session fixation protection** | `src/bank/auth.ts` | New session issued on login without invalidating prior sessions. |
| A8 | **No IP allowlisting / geo-blocking** | `src/routes/bank.ts` | Any IP can access the API. |
| A9 | **No account lockout after failed login attempts** | `src/bank/auth.ts` | Unlimited password brute-force attempts (mitigated only by rate limiting on login route, which is IP-based and easily bypassed). |

### B. Authorization & Access Control

| # | Vulnerability | Location | Exploit Impact |
|---|--------------|----------|----------------|
| B1 | **RBAC enforced only in TypeScript, not on-chain** | `src/bank/engine.ts` `requirePermission()` | A compromised server process can bypass all RBAC. No smart contract enforces role boundaries. |
| B2 | **API key scope checking is advisory** | `src/routes/bank.ts` | `checkAPIKeyScope()` is called in route middleware, but the engine itself does not re-verify the API key's scopes. |
| B3 | **No permission on entity reads** (`/api/bank/state`) | `src/routes/bank.ts` | Any authenticated user (including `viewer` role) can see all entity balances — no per-entity data isolation at API layer. |
| B4 | **Sponsoring member can unilaterally toggle kill switch** unless custody policy created | `src/bank/engine.ts` `updateEntityPolicy()` | If no custody policy exists (common default), kill switch is single-signer. |

### C. Payment & Ledger Security

| # | Vulnerability | Location | Exploit Impact |
|---|--------------|----------|----------------|
| C1 | **x402 "on-chain finality" is optional** | `src/bank/engine.ts` `settleX402Payment()` | `sandbox` mode accepts synthetic `makeSyntheticTxHash()` with zero on-chain verification. A compromised server can fabricate payments. |
| C2 | **paymentId non-reuse is in-memory only** | `src/payments/onchain-verifier.ts` `confirmedPaymentIds` Set | Server restart clears the set, allowing paymentId replay. PostgreSQL idempotency keys exist in `LedgerService` but are **not wired** into the on-chain verifier. |
| C3 | **No tUSD8 allowance approval check** | `contracts/AbundanceTreasuryEscrow.sol` `settleX402Payment()` | Calls `tusd8.transferFrom(msg.sender, payee, amount)` without verifying the escrow contract has sufficient allowance from the entity treasury. |
| C4 | **No reentrancy guards on all state-changing functions** | `contracts/AbundanceTreasuryEscrow.sol` | `incorporateEntity`, `setKillSwitch`, `setPayeeAllowlist` lack `nonReentrant`. |
| C5 | **Daily cap uses `block.timestamp / 1 days`** | `contracts/AbundanceTreasuryEscrow.sol` line 171 | Integer division truncates; day boundary is block-based, not wall-clock. A block timestamp manipulation could shift daily caps. |
| C6 | **Ledger write failures silently swallowed** | `src/bank/engine.ts` `recordLedgerTx()` | `catch { }` — if PostgreSQL is down, double-entry records are lost. In-memory state continues, causing divergence between in-memory and durable state. |

### D. Infrastructure & Operations

| # | Vulnerability | Location | Impact |
|---|--------------|----------|--------|
| D1 | **`npm install --no-audit --no-fund`** | Package.json / install process | Known-vulnerable dependencies not checked. `glob@11.1.0` deprecation warning was suppressed. |
| D2 | **No secrets detection** | Repository | `.env.example` contains placeholder secrets; no pre-commit hook to prevent real secrets from being committed. |
| D3 | **No structured logging** | All source files | `console.log` / `console.error` only. No JSON logs, no correlation IDs, no SIEM integration. |
| D4 | **No metrics or alerting** | No monitoring code | No way to detect attacks in real time (rate limit spikes, kill switch toggles, large transfers). |
| D5 | **No graceful degradation / circuit breakers** | `src/bank/engine.ts` | External RPC failures (QDay Aevum) cause unhandled promise rejections or silent fallback to synthetic hashes. |
| D6 | **No backup/restore tested** | `src/db/ledger.ts` | PostgreSQL migration files exist but backup/restore procedures are undocumented and untested. |
| D7 | **No dependency vulnerability audit** | `package.json` | `--no-audit` flag suppresses `npm audit` results. |
| D8 | **No license compliance** | `package.json` | 669 dependencies installed; no license compatibility check for Apache-2.0 project. |
| D9 | **No code coverage thresholds** | `vitest.config.ts` | No `coverage` thresholds configured; untested code paths unknown. |
| D10 | **No mutation testing / fuzzing of TS code** | Test suite | Only Solidity fuzz tests exist (and unrun). TypeScript business logic has no property-based or fuzz testing. |

### E. Smart Contract Specifics

| # | Issue | Contract | Line | Impact |
|---|-------|----------|------|--------|
| E1 | `onlySponsorOrManager` allows **either** sponsor **or** manager | `AbundanceTreasuryEscrow.sol` | 105 | Manager agent (a hot wallet/robot) can unilaterally toggle kill switch and set allowlists. |
| E2 | No `maxSupply` or cap on escrow jobs | `AbundanceTreasuryEscrow.sol` | — | Unbounded escrow creation could be used for griefing/DOS. |
| E3 | `refundEscrow` allows payer **or** sponsor | `AbundanceTreasuryEscrow.sol` | 255-266 | Manager cannot initiate refunds, but sponsor can refund even after worker completed work (if disputed). |
| E4 | No `onlySponsorAndManager` (both required) for critical ops | `AbundanceTreasuryEscrow.sol` | — | 2-of-3 custody is implemented off-chain only; on-chain contract remains single-signer or either-signer. |
| E5 | `transferFrom` without prior `approve` check | `AbundanceTreasuryEscrow.sol` | 188 | Relies on off-chain allowance; no on-chain enforcement that the entity approved the escrow contract. |

---

## Part 3: What Is Actually Implemented (Verified)

| Component | Status | Confidence |
|-----------|--------|------------|
| scrypt password hashing + constant-time compare | `src/bank/auth.ts` | HIGH (tested) |
| SIWE single-use nonce with replay → 401 | `src/bank/auth.ts` | HIGH (tested) |
| First-run setup lock (second attempt → 409) | `src/bank/auth.ts` | HIGH (tested) |
| Token revocation on logout | `src/bank/auth.ts` | HIGH (tested) |
| 70/20/10 split conservation | `src/bank/engine.ts` | HIGH (tested) |
| Kill switch blocks x402 + payroll | `src/bank/engine.ts` | HIGH (tested) |
| Per-tx cap rejects oversized escrow | `src/bank/engine.ts` | HIGH (tested) |
| Genuine HTTP 402 → 200 x402 flow | `src/bank/engine.ts` + `src/routes/bank.ts` | HIGH (tested) |
| Double-entry ledger (in-memory) | `src/db/ledger.ts` | MEDIUM (not tested against PostgreSQL) |
| Hash-chained audit (in-memory) | `src/db/ledger.ts` | MEDIUM (not tested against WORM) |
| 2-of-3 custody (in-memory) | `src/custody/two-of-three.ts` | MEDIUM (simulation mode) |
| Rate limiting + WAF middleware | `src/compliance/middleware.ts` | LOW (written, not integration-tested) |
| KYB/KYC + sanctions screening | `src/compliance/service.ts` | LOW (simulation, no real Chainalysis/TRM API) |

---

## Part 4: Remediation Priority Order

### Phase 1: Stop the bleeding (Days 1–2)
1. Add CSRF tokens to all state-changing endpoints
2. Add CORS configuration with explicit allowed origins
3. Enable `npm audit` and fix vulnerable dependencies
4. Add secrets detection pre-commit hook
5. Replace `console.log` with structured logging (Pino/Winston)
6. Add request size limits and timeouts

### Phase 2: Harden authentication (Days 3–5)
1. Implement real JWTs (access + refresh tokens with rotation)
2. Add MFA enforcement for kill switch / spend-cap / large transfers
3. Add account lockout after N failed attempts
4. Add IP allowlisting option
5. Add session fixation protection (invalidate prior sessions on login)

### Phase 3: Harden payments (Days 6–10)
1. Wire PostgreSQL idempotency keys into on-chain payment verifier
2. Make on-chain finality mandatory (remove synthetic fallback for production)
3. Add `nonReentrant` to all state-changing contract functions
4. Add `onlySponsorAndManager` (both required) for kill switch
5. Implement backup/restore and test against real PostgreSQL

### Phase 4: Infrastructure & compliance (Days 11–15)
1. Deploy to staging with real PostgreSQL + Neon/Cloud SQL
2. Connect to Lit Protocol testnet for MPC
3. Integrate real Chainalysis/TRM API keys
4. Configure certificate pinning with real SPKI pins
5. Set up metrics + alerting (Prometheus/Grafana)
6. Conduct penetration test
7. Obtain SOC 2 Type II audit

### Phase 5: Mainnet readiness (Week 4+)
1. Foundry fuzz tests executed and passing
2. Third-party smart contract audit
3. Android TWA published to Google Play internal track
4. Native Android app compiled and signed
5. SOC 2 Type II certification

---

## Part 5: Required Practices, Checks & Signals

See `SECURITY_CHECKS_SIGNALS.md` for the detailed framework.
