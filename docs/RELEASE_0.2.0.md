# Abundance Protocol 2.0 — Release 0.2.0

**Release date:** 2026-11-27
**Target branch:** `main`
**Scope:** security-gate hardening, production durability guard, MCP tool surface, documentation reconciliation.

0.2.0 is a hardening release, not a feature release. Two paths that used to fail *open* now fail *closed*, and the project's own documentation was rewritten so that every number and every "shipped" claim matches a command someone can re-run. Nothing in this release makes the treasury safe for real funds; see [Known limitations](#known-limitations).

---

## What shipped

### 1. The Arniko pre-spend gate is fail-closed

`src/bridge/arniko-bridge.ts` refuses the spend whenever the scanner cannot complete a scan:

- scanner unreachable (connection error, DNS failure),
- request timeout (`ARNIKO_TIMEOUT_MS`, default 5000 ms),
- non-2xx response (including 5xx),
- a 200 whose body is not valid JSON.

Previously an unreachable scanner returned `passed: true`, which read "no findings" out of silence and authorized the spend. Now the gate returns `passed: false` with a `reason` ending in "failing closed", and the task is blocked (`task.blocked` on the event bus) through both call sites — `src/middleware/arniko.ts` (`onTaskInput` / `onTaskOutput`) and `src/tasks/security-pipeline.ts`.

`ARNIKO_FAIL_OPEN=true` restores the old fail-open behaviour for local development only; `failOpenAllowed()` ignores it when `NODE_ENV=production`, so a misconfigured deployment cannot silently disable the gate.

Pinned by `tests/security/arniko-gate.test.ts` (6 tests: offline, 5xx, malformed body, production override refused, dev opt-in honoured, clean scan passes / critical finding blocks).

### 2. Production refuses to boot without a reachable PostgreSQL

`checkDatabase()` in `src/daemon/startup-guard.ts` now treats durability as a production requirement:

- `NODE_ENV=production` with neither `DATABASE_URL` nor `NEON_DATABASE_URL` set → startup throws `DATABASE_URL is required when NODE_ENV=production (in-memory ledger is not durable)` and the process exits non-zero.
- `NODE_ENV=production` with a URL set but PostgreSQL unreachable (5 s connection timeout, then a `SELECT COUNT(*)` against `ledger_entries`) → startup throws and exits non-zero.
- Outside production, both cases log loudly and fall back to the in-memory ledger, which is not durable.

The previous behaviour — an in-memory ledger in production — silently discarded balances and the hash-chained audit trail on every restart.

### 3. The MCP server compiles again

`@modelcontextprotocol/sdk` is now a declared dependency, so `src/mcp/server.ts` resolves and typechecks (it did not compile before this release, and `tests/security/grant-integrations.test.ts` failed to load for the same reason). The module registers six stdio tools: `get_state`, `get_entity`, `list_listings`, `create_escrow`, `propose_kill_switch`, `list_proposals`, launched by `npm run mcp`. The stdio transport itself was not exercised for this release — only compilation and registration were checked.

### 4. Documentation reconciled with verified reality

- `STATUS_AND_REMAINING.md` claimed "all 23 invariant fuzz tests pass" for the Solidity suite; the suite is 20 tests across three files, one of which is a 1000-run fuzz test. Corrected.
- `README.md` quoted test totals and a file count that no longer matched a run, and its quick start pointed at an npm package that is not the way this repo is run. Corrected to `PORT` 3000, `npm run dev`, `npm run build`.
- Simulated and unbuilt subsystems are labelled as such everywhere they appear: Lit MPC (simulation), WebAuthn/OIDC (placeholder crypto, not wired to routes), Android (never compiled), KYB/sanctions (simulated screening), SOC 2 (logging only, no certification), smart contracts (no third-party audit).

### 5. Reputation registry write authorization

`contracts/ERC8004ReputationRegistry.sol` enforced `onlySponsorOrManager` with an **empty modifier body**, so any address could rewrite any agent's reputation score. On a deployed instance this lets an unrelated key move a registered agent from 10 to 99 and clear the 70-point trust threshold that the treasury is meant to read before settling. The escrow does not consume reputation today, so no funds were reachable through it — but the registry cannot be treated as a trust source on a public chain until this is closed.

Fixed:

- the modifier now requires the registry admin or a per-agent authority (`agentAuthority[agentId]`),
- `setAgentAuthority` lets the admin or the current authority appoint a manager, and rejects the zero address,
- permissionless registration is kept, but a non-admin registrant gets a score of 0, so an agent can register itself yet cannot mint its own trust.

Pinned by `test/ReputationRegistryAuth.t.sol` (6 tests: admin seeding, unrelated key rejected, authority can update, self-registration cannot mint trust, registrant is its own authority, only admin/authority can reassign).

---

## Verification matrix

Every result below was produced by running the command in this repository at `main`, on Windows, with dependencies installed from `package-lock.json`. Re-run them before quoting them.

| Gate | Exact command | Observed result |
|---|---|---|
| TypeScript typecheck | `npx tsc --noEmit` | Clean — 0 errors |
| Test suite | `npx vitest run --maxWorkers=1 --minWorkers=1` | **271 tests passed, 20 files**, 0 failed |
| Security gate (fail-closed) | `npx vitest run tests/security/arniko-gate.test.ts` | 6 tests passed |
| Startup durability guard | `npx vitest run tests/security/startup-durability.test.ts` | 3 tests passed |
| Reputation write authorization | `D:\programs\foundry\forge.exe test --match-contract ReputationRegistryAuthTest` | 6 tests passed |
| Security suite | `npx vitest run tests/security/security.test.ts` | 82 tests passed |
| Route integration | `npx vitest run tests/routes/bank.integration.test.ts` | 12 tests passed |
| Smart contracts | `D:\programs\foundry\forge.exe test` | **20 passed across 3 suites**, 0 failed, 0 skipped; `testFuzzSplitConservation(uint128)` at 1000 runs |
| Production build | `npm run build` (`vite build && tsc`) | Succeeds — bundle emitted to `dist-web/`, then tsc clean |
| MCP tool surface | read `src/mcp/server.ts` | 6 `server.tool(...)` registrations (server not started) |
| Dependency vulnerabilities | `npm audit` | See [`SECURITY_ADVISORIES.md`](./SECURITY_ADVISORIES.md) — counts move with the advisory database, so they are not restated here |

Not run in this release, and therefore not claimed:

- `tests/e2e-postgres.ts` — needs a live PostgreSQL instance; it is not part of the default vitest include list.
- The Woodpecker pipeline (`.woodpecker.yml`) — the config exists; no Woodpecker instance was run for this release.
- The Certora spec in `spec/kill_switch.spec` — a scaffold; no prover was run.

---

## Known limitations

Nothing below is production-safe. Each item is unbuilt, simulated, or unverified, and is labelled that way in the docs.

| Area | Reality | Label |
|---|---|---|
| MPC / Lit custody | `src/mpc/lit-client.ts` simulates threshold signing in memory. No Lit network connection, no real threshold signature. 2-of-3 kill-switch approval is application logic, not cryptography. | **Simulation** |
| WebAuthn passkeys | `src/identity/service.ts` verifies a passkey by comparing a SHA-256 hash — forgeable. Not wired to any route. | **Placeholder crypto** |
| OIDC / SAML SSO | ID-token JWKS verification is skipped. Not wired to any route. | **Placeholder crypto** |
| Smart contract | 20 Foundry tests pass across three suites, one at 1000 fuzz runs. No third-party audit, no formal verification, not deployed to any testnet. | **Not audited** |
| Android app | `android/` Kotlin/Compose written; no Android SDK, no `.aab` built, nothing device-tested (StrongBox, BiometricPrompt, Play Integrity all unverified). | **Never compiled** |
| WalletConnect v2 | dApp-side client compiles and is structured correctly; needs a Cloud project ID and on-device testing with a mobile wallet. | **Not device-tested** |
| KYB / sanctions screening | Simulated screening; no live Chainalysis or TRM credentials. | **Simulation** |
| SOC 2 | Hash-chained audit log and WORM export exist as logging primitives. No evidence collection, no audit, no certification. | **Not certified** |
| Penetration test | None. | **Not done** |
| In-memory ledger (non-production) | Without `DATABASE_URL`, balances and audit are in memory and vanish on restart. | **Not durable** |

Deploying this release with real funds is not supported. The gated items above are the reasons.

---

## Operator upgrade notes

**`DATABASE_URL` is mandatory under `NODE_ENV=production`.** A production deployment with no `DATABASE_URL` (or `NEON_DATABASE_URL`) now exits non-zero at startup instead of running on the in-memory ledger. The same happens if the URL is set but PostgreSQL is unreachable, or if the server connects to a schema without a `ledger_entries` table — startup queries it as a health probe, so run the migrations before first boot. Pointing a production deployment at the in-memory ledger is no longer possible.

**`ARNIKO_URL` must be reachable, or scan-gated work is refused.** The default is `http://localhost:3010`. If the scanner is down, times out (`ARNIKO_TIMEOUT_MS`, default 5000 ms), returns a non-2xx, or returns a body that is not JSON, the gate fails closed and the task is blocked. This is intended: silence is not consent. Health-check the scanner as part of your deployment and alert on it, because a scanner outage now manifests as blocked work rather than an unauthorized release of funds.

**`ARNIKO_FAIL_OPEN=true` works only outside production.** It is ignored when `NODE_ENV=production`. There is no production setting that turns the gate off; if you need one, you need to change the code and accept the risk.

**Ports.** The HTTP API listens on `PORT` (default 3000) bound to `0.0.0.0`. The libp2p mesh listens on `BUCKY_PORT - 1` (default 3001, from `BUCKY_PORT=3002`) because service initialisation adds one.

**MCP.** `npm run mcp` starts the stdio MCP server. It is a client-facing tool surface with no authentication of its own — expose it only to processes you trust, and run it against the same engine state you are willing to let a model read.

---

## Related documents

- [`../CHANGELOG.md`](../CHANGELOG.md) — full change history.
- [`../STATUS_AND_REMAINING.md`](../STATUS_AND_REMAINING.md) — what is done, what is not.
- [`SECURITY_ADVISORIES.md`](./SECURITY_ADVISORIES.md) — current dependency advisories.
- [`../ENTERPRISE_ROADMAP.md`](../ENTERPRISE_ROADMAP.md) — what enterprise-grade requires, and what is still missing.
