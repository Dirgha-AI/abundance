# Abundance Protocol 2.0 — Status & Remaining Work

**Updated:** 2026-11-27 (release 0.2.0 — every number below was re-run on this branch)
**Companion:** [`docs/RELEASE_0.2.0.md`](docs/RELEASE_0.2.0.md) — verification matrix, known limitations, operator upgrade notes.

---

## Current verified state

| Check | Command | Result (run 2026-11-27) |
|-------|---------|--------------------------|
| Typecheck | `npx tsc --noEmit` | Clean — 0 errors |
| Test suite | `npx vitest run --maxWorkers=1 --minWorkers=1` | 271 tests passed, 20 files, 0 failed |
| Security suite | `npx vitest run tests/security/security.test.ts` | 82 tests passed |
| Arniko fail-closed gate | `npx vitest run tests/security/arniko-gate.test.ts` | 6 tests passed |
| Route integration | `npx vitest run tests/routes/bank.integration.test.ts` | 12 tests passed |
| Smart contracts | `D:\programs\foundry\forge.exe test` | 20 tests passed across 3 suites, 0 failed; one fuzz test at 1000 runs |
| Production build | `npm run build` | Succeeds (`vite build`, then `tsc`) |
| Dependency advisories | `npm audit` | Tracked in [`docs/SECURITY_ADVISORIES.md`](docs/SECURITY_ADVISORIES.md). Counts move with the advisory database, so they are deliberately not restated here. |

Not covered by the suite above: `tests/e2e-postgres.ts` (needs a live PostgreSQL, is not in the vitest include list), the Woodpecker pipeline in `.woodpecker.yml` (config only, never run here), and the Certora scaffold in `spec/kill_switch.spec` (no prover run).

---

## ✅ Fixed & Verified (earlier sessions, still true)

| Item | Verification |
|------|--------------|
| Unauthenticated x402 treasury drain | Live exploit now blocked (401, 0 drained); regression test added |
| Sandbox demo regression (P0 over-correction) | Sandbox settlement works for scoped `sandbox_operator` token (200); live roles/API keys forced to `aevum_live` |
| CSRF inert on `/api/bank/*` | Moved middleware after auth; no-token → 403, valid-token → 200; frontend now captures/echoes `X-CSRF-Token` |
| Bearer entity-binding | Entity-scoped token settling for another entity → 403 |
| `getSnapshot()` live references | Now `structuredClone` (no mutation leak) |
| Audit not persisted | `recordAudit` writes to Postgres `audit_events` |
| **PostgreSQL end-to-end** | `tests/e2e-postgres.ts` PASSES when pointed at a live database: settlement writes debit+credit ledger + hash-chained audit; chain integrity 0 invalid. (Not re-run for 0.2.0 — no database on the build machine.) |
| Audit hash-chain encoding bug | `timestamp` stored as TEXT + `convert_to(...,'UTF8')` in view (DB is WIN1252, Node hashes UTF-8) |
| Dead modules → routes | Session keys, 2-of-3 custody, KYB, compliance summary, JWT refresh now exposed under `/api/bank/*` + `/api/auth/refresh` |
| Custody execution didn't apply decision | `executeCustodyProposal` now applies kill-switch/beneficiary change + audit (verified kill switch=true after 2-of-3) |
| Wrong WalletConnect SDK | Replaced wallet-side `web3wallet` with dApp-side `@walletconnect/sign-client`; typecheck fully clean |

### Added in 0.2.0

| Item | Verification |
|------|--------------|
| **Arniko pre-spend gate is fail-closed** | `tests/security/arniko-gate.test.ts` — 6 tests: offline, 5xx, malformed body, production ignores `ARNIKO_FAIL_OPEN`, dev opt-in honoured, clean vs critical scan |
| **Production requires a reachable PostgreSQL** | `checkDatabase()` in `src/daemon/index.ts` throws (exit non-zero) when `NODE_ENV=production` and `DATABASE_URL`/`NEON_DATABASE_URL` is unset or unreachable. Behaviour verified by reading the code path; no automated test pins it yet. |
| **MCP server resolves again** | `@modelcontextprotocol/sdk` declared; `src/mcp/server.ts` compiles and registers 6 tools; covered by `tests/security/grant-integrations.test.ts` loading |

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

### 4. Smart contracts — 20 Foundry tests written, executed, ALL PASSING

Three suites, **20 tests, all passing**: `test/AbundanceTreasuryEscrow.t.sol` (9, one of them `testFuzzSplitConservation(uint128)` at 1000 fuzz iterations), `test/DeployScript.t.sol` (5, driving the actual deploy script), and `test/ReputationRegistryAuth.t.sol` (6, write authorization on the reputation registry). (An earlier version of this file said "all 23 invariant fuzz tests pass" — there is no 23-test suite.) The escrow tests, by name:

- `testDailyCapAccumulatesUntilNextDay`
- `testDirectX402EnforcesAllCapsAndTransfers`
- `testDisputedEscrowCanOnlyRefundOnce`
- `testEntityIdsCannotBeClaimedTwice`
- `testEscrowLockSettleConservesFundsAndPreventsDuplicateSettlement`
- `testFuzzSplitConservation` (1000 runs)
- `testKillSwitchRequiresBothSponsorAndManager`
- `testNonSponsorCannotSetAllowlist`
- `testSponsorAloneCannotActivateKillSwitch`

Foundry 1.10.0 installed at `D:\programs\foundry`; `forge-std` vendored under `lib/forge-std`.

NOT yet done: contract not deployed to QDay Aevum testnet, no third-party audit, no formal verification (the Certora spec is a scaffold).
**To make real:** deploy to testnet, third-party audit.

### 5. Android native — code written, NOT compiled
`android/` Kotlin/Compose + StrongBox/Biometric/Play Integrity/FCM/FLAG_SECURE written but Android SDK not installed; never built or device-tested. No `.aab` exists.
**To make real:** install Android SDK, build .aab, device-test each security control.

### 6. Operational hardening — partially done
- CI/CD pipeline: config exists in two forms — GitHub Actions (`.github/workflows/ci.yml`: typecheck, vitest with a Postgres service, Foundry) and Woodpecker (`.woodpecker.yml`: tsc + vitest + forge + Slither + build). **Neither pipeline was executed for 0.2.0**; the equivalent gates were run locally (see table above). The Woodpecker config was rewritten so Slither runs `--fail-high` instead of ending in `|| true`, and a Forgejo Actions workflow (`.forgejo/workflows/ci.yml`) is ready for a self-hosted Forgejo instance. See `docs/CI.md`.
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
- Code coverage thresholds: CONFIGURED only (vitest.config.ts — 85% lines/functions/statements, 75% branches). Thresholds are not enforced in any run made for 0.2.0; no coverage number is claimed.
- Pre-commit secrets detection: DONE (scripts/secrets-detect.sh)
- npm audit: OPEN — see [`docs/SECURITY_ADVISORIES.md`](docs/SECURITY_ADVISORIES.md) for the current list and remediation status
- Solidity nonReentrant on all state-changing functions: DONE
- onlySponsorAndManager for kill switch: DONE
- KYB/sanctions use simulated screening (no live Chainalysis/TRM API keys)

### 7. External certifications — not done
- Third-party smart contract audit
- Penetration test
- SOC 2 Type II evidence/certification (the hash-chained audit log and WORM export are the evidence primitives, not the certification)

---

## Shippability Assessment (honest)

- **As a sandbox/demo treasury prototype:** shippable now (auth, x402, escrow, payroll, ledger, audit all work and are tested). 0.2.0 makes the demo deployment stricter: production no longer boots on the in-memory ledger, and an unreachable security scanner blocks work instead of waving it through.
- **For real stablecoins / enterprise:** NOT yet. Blockers: real MPC network, real WebAuthn/OIDC libraries, third-party audit + contract deployment, Android device verification, live sanctions screening, pen test, SOC 2, and closure of the open dependency advisories.

The core protocol + security primitives are solid and tested. The remaining work is **integration with real external services + verification**, not new feature code.
