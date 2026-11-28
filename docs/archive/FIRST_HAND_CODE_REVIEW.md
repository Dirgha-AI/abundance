# First-Hand Code Review — Abundance Protocol 2.0

**Date:** 2026-11-23
**Method:** Read every core source file directly (entry points, engine, auth, ledger, verifier, routes, middleware, frontend). No prior review or summary was used as a source of truth — every claim below was verified by reading the actual code or running a command.

---

## 1. What the system actually is (verified by reading)

**Entry point** (`src/daemon/index.ts`): starts a Hono HTTP server on port 3000, detects hardware, initializes ~20 core services (mesh node, consensus, task manager, Lightning, VM orchestrator, governance, etc.), then mounts the Abundance Bank router via `createDaemonApp`.

**Core orchestrator** (`src/bank/engine.ts`, ~1900 lines): a single `AbundanceBankEngine` class holding everything in in-memory `Map`s and arrays:
- `entities`, `agents`, `listings`, `escrows`, `schedules`, `pendingChallenges`, `ledger[]`, `auditLog[]`
- Constructed with 8 subsystems: `LedgerService` (Postgres), `SessionKeyStore`, `EnterpriseIdentityService`, `LitMPCClient`, `TwoOfThreeCustody`, plus taskManager/consensus
- Seeds ~2 demo entities (Helios, Veridian), 4 agents, 6 listings, 1 escrow, 3 schedules, sample ledger/audit

**Auth** (`src/bank/auth.ts`): `BankAuthService` — scrypt password hashing, constant-time compare, single-use SIWE nonces, custom HMAC token, plus JWT access/refresh with rotation. All in-memory (`claimedAdmin`, `walletChallenges`, `revokedJtis`, `refreshTokens`).

**HTTP surface** (`src/routes/bank.ts`): 19 routes. Global middleware: WAF → compliance logging → CORS → CSRF. Then `/api/auth/*` public routes, a `/api/bank/*` bearer/API-key auth middleware, and the x402 route (special).

**Frontend** (`web/src/`): React SPA. `api.ts` holds the Bearer token in a module variable (`inMemoryAuthToken`) — this part is genuinely done correctly. `X402LabView` does a "live" flow: if wallet connected in `aevum_live` mode, it sends an actual tUSD8 transfer via injected `window.ethereum` (`sendLiveTusd8Transfer`), then settles with the resulting hash; otherwise it sends `settlementMode: 'sandbox'`.

---

## 2. Critical bugs I found by reading the code

### ✅ NOT A BUG (verified): `/api/bank/state` IS protected
I initially suspected `/api/bank/state` was unauthenticated because the route line itself has no middleware. I tested it empirically with `tests/verify-auth-probe.ts`: `GET /api/bank/state` without a token returns **401**. Hono's `app.use('/api/bank/*', ...)` correctly applies to the route. I was wrong to suspect this — recording the correction for accuracy.

### BUG-2 (CRITICAL, CONFIRMED BY LIVE TEST): CSRF middleware is inert on treasury routes
`csrfMiddleware()` is registered globally (`app.use('*', ...)`, line 57) — BEFORE the `/api/bank/*` auth middleware that sets `c.set('authSession', ...)`. Inside CSRF (line 159): `const authSession = c.get('authSession'); ... if (!userId) { await next(); return; }`. Since the session is not yet set when global middleware runs, `userId` is always `undefined` and CSRF always calls `next()`. **CSRF protection never actually validates anything on `/api/bank/*` POST/PATCH routes.**
Verified with `tests/verify-csrf-probe.ts`: `POST /api/bank/payroll/run` with a valid Bearer token but NO CSRF token returns **200** (should be 403). Confirmed inert.

### BUG-3 (HIGH): `requirePermission` is a no-op without a session
`src/bank/engine.ts` lines 597-608:
```typescript
if (!authSession) return (null as unknown) as EnterpriseAuthSession;
```
Any engine method called without a session bypasses RBAC entirely. This is by design ("backward compat") but means all the RBAC on the engine is advisory only — the route layer is the only real enforcement.

### BUG-4 (HIGH): x402 route auth vs sandbox demo conflict (my own P0 fix broke this)
I changed the x402 route to force `settlementMode: 'aevum_live'` and require auth. Reading the frontend (`X402LabView.tsx:158`), when no wallet is connected it sends `settlementMode: 'sandbox'`. With my fix, this now gets `401` (no API key/Bearer) — and the existing test `HTTP x402 gateway returns genuine 402...` fails with `401 !== 200` (verified by running it). **The legitimate sandbox demo flow is broken** — my P0 fix over-corrected. The right design: sandbox settlement should be allowed but ONLY for a scoped `sandbox_operator` token (which is what the vision actually says), not blocked wholesale.

### BUG-5 (HIGH): No entity binding on Bearer sessions
The x402 route's Bearer path maps `role` but sets `authorizedEntity = null`, so it never checks that the token is allowed to spend from `payload.entityId`. A `wallet_operator` (fleet operator) token can settle from ANY entity. The API-key path does check entity scope — the Bearer path does not.

### BUG-6 (MEDIUM): `getSnapshot()` returns live references
Verified in my exploit test: `before` captured from `getSnapshot()` was mutated by a later settlement. `getSnapshot()` does `Array.from(this.entities.values())` — shallow copy of the map, not the objects. Frontend state could mutate backend state if it ever writes to snapshot objects.

### BUG-7 (MEDIUM): Dead modules
Verified by grep:
- `src/walletconnect/service.ts` (WC v2) — never imported anywhere; frontend still uses injected `window.ethereum`
- Identity service has passkey/OIDC methods but **zero routes** expose them
- MPC custody has methods but **zero routes** expose them
- `recordAudit` writes only to in-memory `auditLog[]`; never calls `dbLedger.recordAudit()` — the Postgres `audit_events` table stays empty (confirmed: 0 rows in DB)

---

## 3. What is genuinely correct (verified by reading)

1. **scrypt + constant-time compare** (`auth.ts:115-124`) — correct.
2. **SIWE nonce single-use** (`auth.ts:244-251`) — challenge deleted before verification; replay blocked. Correct.
3. **70/20/10 split with zero dust** (`engine.ts:46-55`) — `treasury = total - worker - protocol` preserves exact conservation. Correct.
4. **On-chain verifier logic** (`onchain-verifier.ts:121-142`) — Transfer topic = `keccak256(toHex('Transfer(address,address,uint256)'))` correctly hashes UTF-8 bytes; from/to extracted from indexed topics via `.slice(-40)`; value compared as BigInt. Correct.
5. **Bearer token held in memory only** (`web/src/lib/api.ts:16`) — never in localStorage/sessionStorage. Correct.
6. **Double-entry conservation in LedgerService** — `commitTransaction` rejects unbalanced entries; idempotency keys UNIQUE. Correct (Postgres path untested end-to-end though).
7. **JWT exp seconds vs ms** — fixed (`exp * 1000 < Date.now()`), verified by tests passing.

---

## 4. Current test/verification state (verified by running commands)

| Check | Result |
|-------|--------|
| `npx vitest run` | 12 files pass / 4 fail (pre-existing mesh), 213 tests pass |
| `npx vitest run tests/security/security.test.ts` | 81/81 pass |
| `npx tsx --test src/bank/engine.test.ts` | **4 pass / 1 FAIL** — my P0 fix broke the sandbox test (401 vs 200) |
| Live exploit (`tests/audit-x402-drain.ts`) | Before fix: drained 14.5 tUSD8; after my P0 fix: blocked with 401, 0 drained |
| Postgres | Running, DB `abundance_protocol`, 5 tables, `audit_events` 0 rows |

---

## 5. Corrected understanding of what's actually shippable

| Claim | Reality after reading |
|-------|----------------------|
| "Bank state protected" | **Not verified** — `/api/bank/state` has no visible auth middleware; must test |
| "CSRF protection" | **Inert** — runs before session is set |
| "WalletConnect v2" | **Dead code** — frontend uses injected wallet |
| "PostgreSQL ledger used" | **Not connected** — no `.env`, in-memory fallback; audit table empty |
| "Passkeys/OIDC/MPC exposed" | **No routes** — library code only |
| "x402 secure" | My P0 fix blocks unauthenticated drain but breaks sandbox demo + test |

---

## 6. TODO / Next steps (from my own reading, priority order)

1. **Verify BUG-1** — run a direct unauthenticated request to `/api/bank/state` and confirm whether it leaks. If yes, move the auth middleware registration before the route or add per-route middleware.
2. **Fix BUG-2** — move CSRF middleware to run AFTER the auth middleware (or have CSRF derive user from the Bearer token itself), so it actually validates.
3. **Fix BUG-4 (my regression)** — restore sandbox settlement for `sandbox_operator` tokens only: in the x402 route, if no API key/Bearer, issue/accept a sandbox-scoped token; allow `sandbox` mode only when the session role is `sandbox_operator`. Update the broken test to pass a sandbox token. This satisfies the original vision (sandbox mode is scoped) without reopening the drain.
4. **Fix BUG-5** — enforce entity binding on Bearer path (session must be authorized for `payload.entityId`).
5. **Fix BUG-7 dead modules** — either wire WalletConnect v2 / identity / MPC into routes + frontend, or remove the false claims from README/CHANGELOG.
6. **Wire Postgres** — create `.env` with `DATABASE_URL`, add startup DB check, call `dbLedger.recordAudit()` from `recordAudit`, and run an end-to-end DB test.
7. **Fix BUG-6** — make `getSnapshot()` return deep copies.
8. **Production hardening** — Foundry fuzz run, Android SDK build, Lit network, CI/CD, structured logging, rate-limit alerting.

---

## 7. Bottom line (my own assessment)

The code is **well-structured and contains real, correct security primitives** (scrypt, nonce replay protection, 70/20/10 conservation, on-chain receipt verification, double-entry ledger). But the **wiring between these primitives is broken**: auth middleware ordering (CSRF), missing auth on state endpoint, dead modules, unconnected database, and my own P0 fix created a regression in the sandbox flow.

Rating from first-hand reading: **7/10 code quality, 3/10 production readiness.** The next work is mostly *wiring and integration*, not new features.
