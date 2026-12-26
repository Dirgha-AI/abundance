# AGENTS.md — Abundance Protocol 2.0

Guidance for AI coding agents (Claude, Cursor, Copilot, OpenCode, etc.) working in this repository.

## What this repo is

Abundance is **spend authority for autonomous operations**: the policy gate, settlement path and
audit evidence around software that spends money on its own (agents, robotics fleets, RaaS billing).

Two things define the product and both are load-bearing:

1. **It is not a custodian.** The customer's own wallets and contracts hold funds. Abundance is the
   policy engine and the evidence trail. Any change that makes us hold customer funds — or any doc
   that implies we do — is a product change, not an implementation detail, and needs a decision.
2. **The rules are a program, not a policy document.** Spend caps, entity scoping, the kill switch
   and the audit chain are enforced by code the governed entity cannot edit at runtime.

Primary language: TypeScript (Node, Hono). Smart contract: Solidity 0.8.24 (Foundry).

## Read this first

[`docs/research/VERDICTS.md`](docs/research/VERDICTS.md) is a decision audit of every material choice
in the stack against the 2026 market, and section 1 lists what the code does **not** do. It is more
current than any other document here. When it disagrees with a README, the audit is right.

## Ground rules

- **Never push, publish, or open a PR without explicit human permission.** Local commits are fine.
- **Verify before you claim.** Run `npm run lint` and `npx vitest run` (and `forge test` if you
  touched Solidity) before saying something works. Quote the counts you saw. `lint` runs both
  `tsconfig.json` and `web/tsconfig.json`; a change under `web/src` needs `npm run typecheck:web`.
- **A claim in a doc is a security artifact.** Five claims in this repo's docs once asserted
  invariants the code did not implement, and the audit is what happens when a claim outruns a test.
  If you add an invariant, add the test that fails when it breaks.
- **No GPU assumed.** CPU only.
- **Never embed GPL or AGPL.** `eth-infinitism/account-abstraction` (GPL-3.0) and
  `pcaversaccio/createx` (AGPL-3.0) are excluded for this reason; Safe is LGPL-3.0 and fine to deploy
  unmodified. Check licences against npm and the GitHub API, not memory, and record the result.
- **Prefer a standard to a bespoke primitive.** Before writing one, read
  [`docs/research/OSS_INTEGRATION.md`](docs/research/OSS_INTEGRATION.md) — the gap-to-repository map
  with licences already checked.

## Architecture map

| Path | Responsibility |
|------|----------------|
| `src/bank/engine.ts` | Treasury engine — the single source of truth for policy, ledger and audit |
| `src/bank/auth.ts` | Auth, MFA/TOTP, lockout, JWT, sessions |
| `src/routes/bank.ts` | HTTP routes + RBAC/entity-scope middleware |
| `src/routes/identity.ts` | WebAuthn registration/assertion and OIDC start/callback routes |
| `src/custody/two-of-three.ts` | 2-of-3 proposals for the kill switch and wind-down (EIP-712 verified) |
| `src/mpc/lit-client.ts` | Threshold signing — **simulation**; Lit's threshold network was sunset 2026-04-01 |
| `src/account-abstraction/` | ERC-4337 session keys |
| `src/payments/x402-v2.ts` | x402 V2 challenge and settlement (`@x402/*` SDK, Apache-2.0) |
| `src/payments/x402-legacy.ts` | x402 V1 compatibility adapter |
| `src/payments/x402-replay.ts` | x402 non-reuse: in-memory store for dev, Postgres `x402_payment_claims` when `DATABASE_URL` is set |
| `src/payments/onchain-verifier.ts` | On-chain receipt and ERC-20 Transfer verification |
| `src/compliance/sanctions.ts` | Real yente client; every failure path throws and blocks |
| `src/compliance/` | Rate limiting, WAF, KYB, SOC 2-style logging |
| `src/identity/` | OIDC SSO (SAML is not supported), WebAuthn verification, RBAC roles |
| `src/db/migrations/004_audit_chain.sql` | Cross-row audit chain verification + unique `seq` |
| `src/db/migrations/005_payment_idempotency.sql` | Durable x402 settlement keys (`x402_payment_claims`) |
| `contracts/AbundanceTreasuryEscrow.sol` | Escrow, splits, dual-signed caps/allowlist, hot-path cap, EIP-712 sponsor+manager payment approval, dual-signed role rotation |
| `test/AbundanceTreasuryEscrow.t.sol` | Foundry behavioural tests |
| `test/ConcurrentSpendStress.t.sol` | Same-block concurrent-spend stress: caps, hot-path, nonce and paymentId replay |
| `tests/stress/` | Off-chain engine and anvil concurrent-spend stress suites |
| `test/EscrowApproval.t.sol` | Dual-signature path: signer set, order, deadline, nonce replay, chain id |
| `docs/research/` | The decision audit and the market analysis behind it |

## Security-critical invariants

1. **Entity scoping** — a credential bound to `entityId=X` must never act on `entityId=Y`. Enforced in
   route middleware *and* in the engine.
2. **Dual-control kill switch** — independent sponsor + manager approval; one party cannot toggle it.
   Enforced in the contract, covered by Foundry tests.
3. **Custody signatures** — every signature is verified against the signer's wallet (EIP-712 typed
   data binding chain id, escrow, entity, action, nonce and deadline). No string is trusted.
4. **Lockout accumulation** — failed logins accumulate; correct credentials do not bypass a lock.
5. **MFA one-time challenge** — password login with MFA enrolled returns an opaque `challengeId`,
   never a token, until TOTP succeeds.
6. **Rate-limit blocks** — a temporary block survives request-window rollover and is shared by every
   replica: counters and blocks live in `rate_limit_windows` (PostgreSQL) when `DATABASE_URL` is set
   (`tests/security/security.test.ts`, `tests/security/shared-rate-limit*`). Without `DATABASE_URL` the
   limit is per process, which is a development fallback, not a production topology.
7. **`paymentId` non-reuse** — each payment settles exactly once, durably: `PostgresX402ReplayRegistry`
   keys claims in `x402_payment_claims` (`src/db/migrations/005_payment_idempotency.sql`) and a restart
   does not re-open a consumed id (`tests/payments/x402-replay.test.ts`). The in-process registry is the
   no-`DATABASE_URL` fallback only.

`tests/invariants/` holds one test per entry above, named after it. `agents-invariants.test.ts` runs 1, 4,
5, 6 and 7 against PostgreSQL, each on two daemons and after a restart where the guarantee is durability.
`chain-invariants.test.ts` runs the Foundry suites that prove 2 and 3 and asserts each protecting test *by
name*, so a filter that matches nothing fails instead of passing silently. A guarantee in this list without
a test there is a claim, not an invariant — do not weaken one to make a suite pass.

## How to run

```bash
npm install
npm run lint            # must be clean (root + web tsconfigs)
npx vitest run          # 88 files; 853 pass, 55 skipped without DATABASE_URL (anvil on PATH; PostgreSQL suites skip)
TEST_DATABASE_URL=postgres://ubuntu:ubuntu@localhost:5432/app \
  npx vitest run tests/payments/x402-replay.test.ts   # the durable replay suite
forge test              # 87 tests across 8 suites
npx vitest run tests/invariants   # one test per § Security-critical invariant (2–3 need forge)
npm run ci              # the local gate: typecheck + tests + contracts
npm run dev             # tsx watch src/daemon/index.ts
```

## Environment

- Production refuses to boot without a reachable PostgreSQL (`DATABASE_URL`); dev runs in memory and
  is not durable.
- `ABUNDANCE_SESSION_SECRET` must be at least 32 bytes or the bank service refuses to construct.
- Pre-spend scanning (`ARNIKO_URL`) fails closed; `ARNIKO_FAIL_OPEN` is honoured outside production only.
- Sanctions screening (`SANCTIONS_MODE=yente`, `SANCTIONS_YENTE_URL`) refuses to start disabled in
  production and blocks the application when the screener is unreachable.
- Foundry at `D:\programs\foundry\forge.exe` on the maintainer's Windows box, `/opt/foundry/bin/forge`
  on the Linux runner, `~/.foundry/bin/forge` when installed from a release tarball.
- `@openzeppelin/contracts` (MIT) is a dependency for `EIP712`/`ECDSA`; `foundry.toml` maps
  `@openzeppelin/` to `node_modules`.

## When adding a feature

1. Put the logic in the engine (or the relevant subsystem), not the route.
2. Add a test that would fail if the invariant broke — never `assert(true)`. For SQL-level guarantees,
   add a runnable harness like `test/fixtures/audit_chain_check.sql` and run it against a real
   PostgreSQL before claiming it works.
3. Update `CHANGELOG.md` under `[Unreleased]`.
4. If it touches a security-critical invariant, add a security test in `tests/security/`.
5. If it changes what the product claims, update `docs/research/VERDICTS.md` and `docs/SITE.md`.

## What not to do

- Don't weaken a security invariant to make a test pass.
- Don't describe a simulation as a system that exists. Lit MPC, the reputation score and the SAML
  provider are all in that category.
- Don't add a dependency without checking the licence.
- Don't claim "tested" without running the test, and don't quote a test count you did not see.
- Don't push to any remote without permission.
