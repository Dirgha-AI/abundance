# Handoff

Written 2026-11-27. This is the state of the build, what is verified, what is open, and where
everything lives. If you read one other document, read
[`docs/research/VERDICTS.md`](research/VERDICTS.md) — it is the decision audit that produced most of
what follows.

## Where the work stands

`main` is at `1e15a70`, green on GitHub Actions (self-hosted Linux runner) and on the maintainer's
Windows box:

| Check | Result |
|---|---|
| `npm run lint` | clean (root and `web/` tsconfigs) |
| `npx vitest run` | 410 tests, 29 files |
| `forge test` | 20 tests, 3 suites |
| Deployed testnet | escrow `0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa`, registry `0xa47f827E4177935C63213361fd91DF3f379a30AC` on QDay Aevum (44005) |

The product is **not** ready for real funds. The two defects that decide that are listed first below.

## What works, verified

- **Policy gate** — per-transaction cap, daily cap, solvency, payee allowlist, reputation floor,
  entity scope, and a pre-spend code scan that fails closed when the scanner is unreachable.
  `src/bank/engine.ts`, plus `src/bridge/arniko-bridge.ts` for the scanner.
- **Entity scoping** — enforced twice, in the route middleware and again in the engine, so a chain of
  calls cannot escape it.
- **Ledger and audit chain** — double-entry, per-tenant isolation, and a hash chain that now detects
  both editing and deletion of a row (`src/db/migrations/004_audit_chain.sql`). Appends are
  serialized behind an advisory lock with a unique `seq`.
- **Sanctions screening** — a real client for a self-hosted OpenSanctions yente instance. Every
  failure path throws `ScreeningUnavailableError`, and the KYB path records a blocked event and
  refuses, so no application is created on a screen that never happened.
- **Auth** — password, TOTP MFA with a one-time challenge, lockout that accumulates, WebAuthn
  passkey verification with a strictly advancing counter, OIDC with JWKS/nonce/issuer/audience
  checks. Passkey and OIDC paths are now routed (`src/routes/identity.ts`).
- **Escrow contract** — dual-control kill switch, caps, payee allowlist and 70/20/10 conservation
  under fuzz. Covered by Foundry tests, deployed on Aevum.

## What is open, in priority order

**P0 — do not show this to a customer until these are done (≈1 week).**

1. `settleX402Payment` on chain is gated by `onlySponsorOrManager` — one EOA — and the escrow
   verifies no signature at all. The "2-of-3 custody" claim is true of the kill switch and false of
   payments. Fix with a Safe threshold or an `ecrecover` of a sponsor+manager pair.
2. `paymentId` non-reuse lives in a `Set` in process memory (`src/payments/x402-replay.ts`), so a
   restart or a second replica re-opens every paymentId. Needs a durable registry with a unique
   constraint, and a reject in the contract.
3. The "ERC-8004 Payee Trust 98/100" rule is a literal in `src/bank/engine.ts`. Delete it or compute
   it from settlement history. `contracts/ERC8004ReputationRegistry.sol` is also not interface
   compatible with ERC-8004, so a canonical client reverts against it.

Closed this session: the simulated sanctions path is now a real yente client that fails closed on
every error path; the audit chain detects row deletion; WebAuthn and OIDC verification is routed;
and the audit WORM export no longer returns a fabricated IPFS CID (it reports `null`, meaning "not
exported", and the deterministic batch hash is returned separately).

**P1 — before a design-partner pilot (≈4 weeks).** Base/USDC as the default chain with Aevum as an
alternate; `finalized` block tag instead of integer confirmations; x402 V2 with EIP-3009 settlement;
deterministic CREATE2 deploys; a TypeScript client for the escrow (there is none); the three escrow
defects (dispute-then-refund double-spend, permanent freeze on sponsor key loss, no per-entity
solvency accounting); rate limiting and auth state moved to Redis/Postgres; JWS via `jose` instead of
hand-rolled HMAC; SAML bought rather than written.

**P2 — before enterprise procurement (≈8-10 weeks).** Cedar at the policy call site with approver
quorum and cumulative budgets; a real signing backend (Turnkey is chain-agnostic and works on 44005;
CDP's network enum cannot express Aevum); ERC-8004 implemented properly or removed; MCP over
streamable HTTP with OAuth 2.1; SOC 2 readiness with the observation window started; the
non-custodial repositioning reviewed by counsel.

## Where everything lives

| Thing | Location |
|---|---|
| Repository | `github.com/salikshah/abundance-2.0` (private), remote name `github` |
| Linux server | `ssh dirgha-server` — root@31.97.239.223, Docker, node 22, Foundry at `/opt/foundry/bin/forge`, clone at `/root/abundance` |
| CI | self-hosted runner service `actions.runner.salikshah-abundance-2.0.dirgha-server.service`; its Postgres publishes `5433:5432` because 5432 is taken |
| Testnet deployer | key file at `/root/.abundance-deployer.json` on the server — **never copy its contents into a repo, an env var in a doc, or a chat** |
| Android build | SDK at `/root/and/sdk`; `docs/ANDROID_BUILD.md` records what builds (15 MB debug APK) and what is still a stub |

Secret handling: nothing in this repository contains a key. The CDP API key was never created —
portal automation could not drive the create-key dialog reliably, so that step is manual (see below).

## How to verify any claim here

```bash
npm run lint && npx vitest run && forge test
npm run ci                      # the local gate that also bootstraps forge-std
```

For the audit chain specifically, the harness is runnable:

```bash
docker run -d --name auditpg -e POSTGRES_PASSWORD=pg -p 5440:5432 postgres:16
docker exec auditpg psql -U postgres -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto;'
docker cp src/db/migrations/003_audit.sql auditpg:/tmp/ && docker cp src/db/migrations/004_audit_chain.sql auditpg:/tmp/
docker exec auditpg psql -U postgres -f /tmp/003_audit.sql -f /tmp/004_audit_chain.sql
docker exec -i auditpg psql -U postgres < test/fixtures/audit_chain_check.sql
```

## Environment quirks worth knowing

- `npm ci` cannot complete on the Windows box (`ENOTEMPTY`); `npm install` works but rewrites the
  lockfile. CI uses `npm ci` on Linux and that is the authority.
- `tests/e2e-postgres.ts` is half-broken (opens a second pool without a connection string) and is
  not in CI.
- The full suite takes ~13-20 minutes on the Windows box with `--maxWorkers=1`; most of it is import
  time, so `isolate: false` would cut roughly 150-250 seconds.
- Subagents that work on this repo must verify their branch actually reached `github`. One agent
  reported pushing and had only pushed to its own worktree; the commit was recovered with
  `git format-patch`. Check `git cat-file -t <sha>` in the main checkout before believing a report.

## Decisions the human still owns

1. **Positioning.** The audit argues "treasury" imports custody, licensing exposure (US state MTL,
   MiCA CASP) and a comparison we lose to a chartered competitor, and recommends non-custodial
   "spend authority for autonomous operations". That is a product decision, not a code decision.
2. **The CDP API key.** Log into the CDP portal, *Create API key* on the project, grant Wallets
   read+write, download the JSON, and hand over the **path** only. Note that CDP's network enum
   cannot express Aevum, so CDP is the wrong signer for this chain regardless.
3. **Audit budget.** A third-party smart-contract review is $15-40k and a lead time; nothing in the
   code substitutes for it.
4. **Sanctions data licence.** yente's code is MIT but OpenSanctions data is CC-BY-NC on the free
   tier. Commercial use needs a paid licence, which also makes the vendor a fourth party in a
   customer's review.
5. **Chain default.** Base/USDC is where 94% of x402 volume settles; Aevum is a testnet with no
   facilitator. Moving the default is a commercial call.

## Documentation index

| Document | What it answers |
|---|---|
| `docs/research/VERDICTS.md` | Every decision, verified or wrong, with a fix order |
| `docs/research/SETTLEMENT.md` | Chains, finality, x402 V2, escrow |
| `docs/research/CUSTODY.md` | Lit, CDP, Turnkey, Safe, 4337 vs 7702, cap models |
| `docs/research/POLICY_COMPLIANCE.md` | Policy engines, sanctions, KYB, audit log, SOC 2 |
| `docs/research/MARKET_POSITION.md` | Competitors, standards, and what to stop building |
| `docs/research/OSS_INTEGRATION.md` | Gap-to-repository map with licences checked |
| `docs/SITE.md` | Website sitemap, page copy, competitive comparisons, claims register |
| `docs/SANCTIONS.md` | yente deployment, sizing, licensing, failure semantics |
| `docs/IDENTITY.md` | Passkey and SSO operator configuration |
| `docs/CROSSCHAIN.md`, `docs/WALLET.md`, `docs/RELEASE_0.2.0.md` | Chain registry, wallet model, previous release |
