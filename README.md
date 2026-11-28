<div align="center">

# Abundance (`v0.1.1`)

### Spend authority and payment rail for AI agents and autonomous operations.

**Policy, settlement, and offline-verifiable audit traces for software that moves money — enforced by smart contracts and deterministic rules, not an operator's promise.**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](./LICENSE)
[![Contracts: 73 Foundry tests](https://img.shields.io/badge/contracts-73%20Foundry%20tests-brightgreen?style=flat-square)](#proof)
[![Type Check: clean](https://img.shields.io/badge/tsc--noEmit-clean-brightgreen?style=flat-square)](#proof)

</div>

> **Part of the [Dirgha Suite](https://dirgha.ai)** — open, local-first security harnesses and payment rails for AI, autonomous agents, and robots:
> [`Dirgha`](https://github.com/Dirgha-AI/dirgha) (`v2.0.3`, runtime & host execution) · [`Arniko`](https://github.com/Dirgha-AI/arniko) (`v0.2.1`, code & supply-chain security) · [`LOKAHI`](https://github.com/Dirgha-AI/lokahi) (`v1.3.1`, deterministic policy engine) · **Abundance** (`v0.1.1` preview, spend authority & payment rail).
> Formerly `Dirgha-AI/abundance-protocol`. **Non-custodial open-source software — not a licensed bank; external smart-contract audit pending.**

---

## What this is

An agent that books compute, pays for data and hires other agents needs three things that a bank
account cannot give it: a spending limit it cannot raise itself, a settlement path with no human in
the loop, and an audit trail that survives a dispute. Abundance is those three things, as a service
you deploy.

It is deliberately **not a custodian**. It does not hold your funds and does not take title to them:
the customer's own wallets and contracts hold the money, and Abundance is the policy engine, the
settlement path and the evidence trail around them. That distinction is the product, not a legal
nicety — a system that holds customer funds is a money-transmission and custody business, and the
controls below are worth more to a buyer when they do not require trusting a startup with the keys.

The thesis: **the rules are a program, not a policy document** — so they cannot disagree with
reality, and they cannot be edited by the entity they govern.

## What is enforced today, and what is not

This table is the honest one. It is the first thing a security reviewer checks, so it goes first.

| Control | State | Where |
|---|---|---|
| Per-transaction and daily spend caps, solvency, payee reputation, allowlist | **Enforced** in `engine.ts` before any movement | `src/bank/engine.ts` |
| Entity scoping — a credential for entity X cannot act on Y | **Enforced** in route middleware and again in the engine | `src/routes/bank.ts`, `engine.ts` |
| Pre-spend code scan, failing closed when the scanner is unreachable | **Enforced** (production refuses fail-open) | `src/bridge/arniko-bridge.ts` |
| Kill switch requiring two independent approvals | **Enforced in the escrow contract**, covered by Foundry tests | `contracts/AbundanceTreasuryEscrow.sol` |
| Payment approval quorum (sponsor + manager) | **Enforced on chain via EIP-712** (`EscrowApprovalTest`: 12 tests; dual-signed caps, splits, and role rotation) plus 2-of-3 Safe + Zodiac Roles v2.1.1 (`ZodiacRolesTest`: 9 tests) | `contracts/AbundanceTreasuryEscrow.sol`, `test/EscrowApproval.t.sol`, `test/ZodiacRoles.t.sol` |
| `paymentId` settles exactly once | **Enforced in PostgreSQL** across restarts and replicas (`005_payment_idempotency.sql`) | `src/payments/x402-replay.ts` |
| Hash-chained audit log detecting edit *and deletion* | **Enforced** since migration 004, proven on PostgreSQL | `src/db/migrations/004_audit_chain.sql` |
| Sanctions screening that cannot silently pass | **Enforced** — self-hosted `yente` screening fails closed on error | `src/compliance/sanctions.ts` |
| Passkey (WebAuthn), OIDC, MFA & session revocation | **Enforced** with PostgreSQL-backed shared state across replicas | `src/routes/identity.ts`, `src/bank/auth.ts` |
| Deterministic cross-chain addresses & Base default | **Enforced** via canonical CREATE2 proxy (`DeterministicDeployTest`: 6 tests); Base default with finalized-block check and production testnet refusal | `script/Deploy.s.sol`, `test/DeterministicDeploy.t.sol` |
| Policy & agent payment standards | **Enforced** — Cedar policy call site, MCP over HTTP with OAuth 2.1, AP2 mandates (`S5`), MPP over x402 exact (`S6`), ERC-8004 registries (`18` Foundry tests) | `src/policy/cedar.ts`, `src/payments/ap2-mandate.ts`, `src/payments/mpp.ts` |
| Direct fiat rails (Stripe / Razorpay / UPI / ACH) | **Not built yet.** Current rails are Base/EVM x402 V2, AP2 mandates, MPP, and Bitcoin Lightning / Strike API (`src/payments/strike.ts`). | Roadmap |
| External smart-contract audit & penetration test | **Not completed yet.** Static analysis via Slither (`docs/security/SLITHER_REPORT.md`) and 73 Foundry tests pass, but an independent third-party audit is required before real mainnet funds. | Pre-mainnet blocker |

The full decision audit — every architectural choice checked against the 2026 market, with the
mistakes named — is in [`docs/research/VERDICTS.md`](docs/research/VERDICTS.md). Read it before you
plan work on this repository; it is more current than any other document here.

## How it works

Three layers, and the boundaries between them are the design.

```
┌─ policy gate ────────────────────────────────────────────┐
│ per-tx cap · daily cap · solvency · payee allowlist ·    │
│ reputation floor · entity scope · pre-spend code scan    │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌─ settlement ─────────────────────────────────────────────┐
│ x402 HTTP 402 challenge → on-chain receipt + Transfer    │
│ log verification → ledger entry → 70/20/10 escrow split  │
└──────────────────────────┬───────────────────────────────┘
                           ▼
┌─ evidence ───────────────────────────────────────────────┐
│ hash-chained audit · double-entry ledger · WORM export   │
└──────────────────────────────────────────────────────────┘
```

The treasury engine (`src/bank/engine.ts`) is the single source of truth: policy, ledger and audit
all derive from it, so they cannot disagree with each other.

### x402 machine payment

```
1. Client requests a resource            → 402 Payment Required + challenge
2. Client settles with a payment proof   → 200 OK + payload
3. Server verifies the on-chain receipt  → eth_getTransactionReceipt
4. Server verifies the ERC-20 Transfer   → from / to / value match the token
5. paymentId non-reuse                   → each payment settles once
```

We speak **x402 V2** on the wire: the payer signs an EIP-3009 authorization, the facilitator
broadcasts and sponsors gas, and the server verifies through the Apache-2.0 `@x402/*` SDK. V1 is kept
as a compatibility adapter. tUSD8 on Aevum supports EIP-3009, measured rather than assumed — see
[`docs/X402.md`](docs/X402.md).

### 70/20/10 escrow

Funds lock, work happens, consensus verifies the output, and settlement splits 70% worker · 20%
protocol · 10% treasury with exact integer conservation. If consensus fails or the worker does not
deliver, funds return to the payer.

## Proof

Run on `main` on 2026-11-27, on both Windows and the Linux CI runner.

| Check | Result |
|-------|--------|
| `npm run lint` | clean (root and `web/` tsconfigs) |
| `vitest run` | **415 tests across 30 files** (7 Postgres tests skip without `TEST_DATABASE_URL`) |
| `forge test` | **36 tests across 4 suites** (caps, dual-control kill switch, split conservation under fuzz, dispute/refund, allowlist, deploy script, reputation write authorization) |
| GitHub Actions | green on `1e15a70` (self-hosted Linux runner) |

```bash
npm install
npm run lint         # 0 errors (root + web)
npx vitest run       # 415 passing (add --maxWorkers=1 on a small machine)
forge test           # 30 passing
npm run build        # vite build && tsc
npm run ci           # the local gate: typecheck + tests + contracts
```

Passing tests mean the named gates are green. They do not mean the treasury is production-safe —
the gaps above and the audit are the real status.

## Quick start

Five minutes from a clone to a settled payment, with no funded wallet:
`npm install && npm run demo:first-run` — see [docs/QUICKSTART.md](docs/QUICKSTART.md).
To pay a resource from the payer's side, run [examples/pay-x402.ts](examples/pay-x402.ts)
(`npx tsx --tsconfig tsconfig.runtime.json examples/pay-x402.ts --url … --key …`).

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

# Operator authentication
export ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
export ABUNDANCE_ADMIN_PASSWORD=strong-password

# Required in production: at least 32 bytes, or the bank service refuses to construct
export ABUNDANCE_SESSION_SECRET=$(openssl rand -hex 32)

# Mandatory when NODE_ENV=production — startup fails without a reachable PostgreSQL
export DATABASE_URL=postgres://user:pass@host:5432/db

# Pre-spend scanner — the gate fails closed when this is unreachable
export ARNIKO_URL=http://localhost:3010

# Sanctions screening (self-hosted yente; see docs/SANCTIONS.md)
export SANCTIONS_MODE=yente
export SANCTIONS_YENTE_URL=http://localhost:8000

npm run dev
```

The HTTP API listens on `PORT` (default **3000**).

## Configuration

```bash
# Node identity and mesh
BUCKY_NODE_ID=my-node
BUCKY_PORT=3002
BOOTSTRAP_PEERS=

# Database (PostgreSQL for production; in-memory for dev, and not durable)
DATABASE_URL=postgres://user:pass@host:5432/db

# Auth
ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
ABUNDANCE_ADMIN_PASSWORD=strong-password
ABUNDANCE_SESSION_SECRET=<32+ random bytes>

# Chains — see src/config/chains.ts for the registry and finality depth per chain
QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# Pre-spend scanner
ARNIKO_URL=http://localhost:3010
ARNIKO_TIMEOUT_MS=5000
# ARNIKO_FAIL_OPEN=true   # honoured outside production only

# Sanctions screening — OpenSanctions yente, self-hosted
SANCTIONS_MODE=yente
SANCTIONS_YENTE_URL=http://localhost:8000
SANCTIONS_THRESHOLD=0.85

# Passkeys and SSO
WEBAUTHN_RP_ID=localhost
OIDC_ISSUER=
OIDC_CLIENT_ID=
OIDC_CLIENT_SECRET=
```

## Architecture

```
src/
├── bank/                 # Treasury engine + auth — the single source of truth
├── routes/               # Hono HTTP routes, RBAC and entity-scope middleware
├── custody/              # 2-of-3 proposals for kill switch and wind-down beneficiary
├── mpc/                  # Threshold-signing client — SIMULATION (Lit's threshold network is gone)
├── account-abstraction/  # ERC-4337 session keys
├── payments/             # x402 challenge/verification, on-chain finality
├── compliance/           # Rate limiting, WAF, KYB, sanctions (real yente client), SOC 2-style logging
├── identity/             # RBAC, WebAuthn, OIDC/SAML
├── db/                   # PostgreSQL double-entry ledger + hash-chained audit
├── mesh/                 # libp2p node, gossipsub, discovery
├── consensus/            # Commit-reveal verification
└── mcp/                  # MCP tool server (stdio)
```

## How this compares

The competitive analysis, including where each peer beats us, is in
[`docs/research/MARKET_POSITION.md`](docs/research/MARKET_POSITION.md). Website-ready comparison
copy is in [`docs/SITE.md`](docs/SITE.md). The short version:

- **Coinbase** sells server wallets, x402 and agent spend controls, and it can bundle them with a
  custodian's balance sheet and onramps. It cannot sell a control that the customer's own contract
  enforces, because it sells the custody.
- **Safe** is the market default for multisig, and we would use it rather than compete with it.
- **Stripe/Tempo, Circle Gateway and AP2** are the rails and the authorization format we should
  speak, not replace.
- Our differentiator is the composition: a policy gate that composes with a customer-deployed
  contract, settlement that proves itself on chain, and evidence that survives deletion.

## Status

Current work is tracked in [`CHANGELOG.md`](./CHANGELOG.md) and the fix order in
[`docs/research/VERDICTS.md`](./docs/research/VERDICTS.md). Do not run real funds on this build:
the payment approval quorum and `paymentId` durability are open, there is no third-party contract
audit and no SOC 2 report. The honest claim today is that the policy engine, the ledger, the audit
chain, the sanctions gate and the auth paths are tested, and the custody story is not yet true where
money moves.

## Contributing

Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md). New subsystem adapters
(storage, payment rails, signers) are welcome; new bespoke primitives are not — see the audit's
"stop building" list first.

## Sister projects (Dirgha AI OS)

| Repo | What it does | License |
|------|-------------|---------|
| [`Rama-I-Dirgha-AI-OS`](https://github.com/Dirgha-AI/Rama-I-Dirgha-AI-OS) | Vision & roadmap for the agentic, sovereign AI operating system | Apache-2.0 |
| [`dirgha-code`](https://github.com/Dirgha-AI/dirgha-code) | AI coding agent for your terminal | FSL-1.1-MIT |
| [`writer-studio`](https://github.com/Dirgha-AI/writer-studio) | Long-form writing studio | Apache-2.0 |
| [`creator-studio`](https://github.com/Dirgha-AI/creator-studio) | Creator workspace | Apache-2.0 |
| [`arniko`](https://github.com/Dirgha-AI/arniko) | AI security scanner | Apache-2.0 |
| [`abundance-protocol`](https://github.com/Dirgha-AI/abundance-protocol) | Decentralized compute and labor network | Apache-2.0 |

## License

**Apache License 2.0** — free for any use: personal, commercial, research, hosted, redistributed.

**Dirgha LLC owns the "Dirgha" name, logo, and product family** as registered trademarks. The code
is open; the brand isn't. Forks must rename the product and remove Dirgha branding before
distribution.

Related: [`SECURITY.md`](./SECURITY.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) ·
[`CHANGELOG.md`](./CHANGELOG.md) · [`docs/HANDOFF.md`](./docs/HANDOFF.md) ·
[`docs/research/VERDICTS.md`](./docs/research/VERDICTS.md)

---

*Abundance* is part of the Dirgha OS — open-source infrastructure shipped by a small bootstrapped
team, named after Buckminster Fuller. Built by [Dirgha LLC](https://dirgha.ai) in India.

Released under **Apache-2.0** · Copyright © 2026 Dirgha LLC · All third-party trademarks are
property of their owners.
