<div align="center">

# Abundance Protocol 2.0

### The treasury that AI agents can't rob.

**Programmable, zero-human treasury for autonomous AI companies and robotics fleets. Spend caps, 2-of-3 custody, and on-chain settlement — enforced by code, not by trusting an operator.**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](./LICENSE)
[![Tests: 271 passing](https://img.shields.io/badge/tests-271%20passing-brightgreen?style=flat-square)](#proof)
[![Contracts: 20 Foundry tests](https://img.shields.io/badge/contracts-20%20Foundry%20tests-brightgreen?style=flat-square)](#proof)
[![Type Check: clean](https://img.shields.io/badge/tsc--noEmit-clean-brightgreen?style=flat-square)](#proof)

</div>

---

## The problem

AI agents are becoming economic actors. They book compute, pay for data, hire other agents, and settle invoices — at machine speed, at machine scale, with no human in the loop.

But you cannot hand an AI agent a bank account.

- Give it the keys, and a single prompt-injection, a hallucinated payee, or a compromised model turns into a drained treasury.
- Keep a human in the loop, and you lose the entire point: autonomy. A robot fleet that needs a manager to approve every $0.10 payment is not autonomous.
- Use a normal corporate card, and there is no per-transaction cap, no daily limit, no kill switch, no cryptographic approval threshold, and no audit trail a regulator will accept.

The industry is converging on **agentic payments** — Coinbase's x402, Google's AP2, Visa's Trusted Agent Protocol — and on **stablecoins** as the settlement rail. But the rails move money. **Nobody ships the treasury that governs it.** That is the gap Abundance Bank fills.

## The solution

Abundance Bank is a **zero-human treasury**: an institutional account for an autonomous entity (a "Delaware AIC" — a legal wrapper for a software-run company) where every rule is code and every high-value action requires independent cryptographic approval.

| Guardrail | How it works |
|-----------|--------------|
| **Per-transaction & daily caps** | Every outbound payment is checked against per-tx and daily spend limits before a single unit moves. |
| **Emergency kill switch** | One call freezes all outbound flow. Toggling it requires **2-of-3 custody approval** — no single party (not even the sponsor) can flip it alone. The Solidity contract enforces the dual control natively; the MPC custody path that backed the engine is a **simulation** (see [status](#status)). |
| **Payee allowlist** | Funds only move to pre-approved addresses. Unknown payees are rejected by policy and by the smart contract. |
| **70/20/10 escrow** | Every settlement splits 70% worker · 20% protocol · 10% treasury with exact 6-decimal conservation — zero dust loss. |
| **x402 machine payments** | Genuine HTTP `402 Payment Required` with on-chain finality verification (receipt + ERC-20 Transfer log + paymentId non-reuse) before HTTP 200. |
| **Scoped session keys** | Robots and agents sign with ERC-4337 session keys bounded by per-tx cap, daily limit, expiry, and approved targets. |
| **Immutable audit** | Hash-chained, double-entry ledger with row-level tenant isolation and WORM export — SOC 2-style evidence primitives, not a SOC 2 certification. |

The thesis, in one line: **the treasury's rules are a program, not a policy document — so they cannot disagree with reality, and they cannot be bypassed by the entity they govern.**

## Why this is different

| | Corporate card | Crypto multisig (e.g. Safe) | Abundance Bank |
|---|---|---|---|
| Per-tx & daily caps enforced in code | ❌ | Partial | ✅ |
| Autonomous spending without per-payment human approval | ✅ | ❌ | ✅ |
| 2-of-3 cryptographic custody on the kill switch | ❌ | ✅ | ✅ |
| Machine-to-machine settlement (x402 / HTTP 402) | ❌ | ❌ | ✅ |
| On-chain finality verified server-side | ❌ | Manual | ✅ |
| SOC 2-style hash-chained audit + WORM export | ❌ | ❌ | ✅ |
| Built for AI companies & robot fleets, not humans | ❌ | ❌ | ✅ |

Safe gives you a multisig for humans. A corporate card gives you autonomy without guardrails. Abundance Bank is the only one built for an entity that has no humans to hold the keys.

The on-chain dual-control row is the Solidity escrow's own enforcement (two distinct signers required in the contract, covered by Foundry tests). The engine-side custody path that feeds that contract runs on a **simulated** Lit client, so it is not yet cryptographic 2-of-3 — see [status](#status).

## Proof

The checks below were run on `main` at release 0.2.0. Passing tests here means the named gates are green; it does not mean the treasury is production-safe — the simulated and unbuilt subsystems are listed in [docs/RELEASE_0.2.0.md](docs/RELEASE_0.2.0.md#known-limitations).

| Check | Result |
|-------|--------|
| `tsc --noEmit` | ✅ Clean — 0 errors |
| `vitest run` | ✅ **271 tests passing** across 20 files |
| `forge test` (Solidity) | ✅ **20 tests passing** across 3 suites (caps, kill-switch dual-control, split conservation at 1000 fuzz runs, dispute/refund, allowlist, deploy script, reputation write authorization) |
| Security suite | ✅ 82 tests: auth, lockout, MFA/TOTP, custody signatures, rate limiting |
| Route integration | ✅ 12 tests: middleware → engine → contract, entity scoping, RBAC |
| MCP server | ✅ Compiles and exposes 6 tools (not exercised end-to-end over stdio) |
| `npm audit` | ⚠️ Tracked in [docs/SECURITY_ADVISORIES.md](docs/SECURITY_ADVISORIES.md) — counts shift as the advisory database changes, so they are not quoted here |

Run them yourself:

```bash
npm install
npx tsc --noEmit                                        # 0 errors
npx vitest run                                          # 271 passing (add --maxWorkers=1 on a small machine)
forge test                                              # 20 passing across 3 suites (Foundry lives at D:\programs\foundry on the maintainer's Windows box)
npm run build                                           # vite build && tsc
```

## How it works

### x402 machine-to-machine payment

```
1. Client requests resource           → HTTP 402 Payment Required + challenge
2. Client settles with X-PAYMENT proof → HTTP 200 OK + machine payload
3. Server verifies on-chain receipt    → eth_getTransactionReceipt
4. Server verifies ERC-20 Transfer log → from / to / value match tUSD8
5. Server verifies paymentId non-reuse → each payment settles exactly once
```

### 70/20/10 escrow settlement

```
Client locks funds → Node does the work → Consensus verifies output (commit-reveal)
→ Preimage revealed → payment settles → 70% worker · 20% protocol · 10% treasury
```

If consensus fails or the node doesn't deliver, funds return to the client. No intermediary holds them.

## Quick start

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

# Operator authentication
export ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
export ABUNDANCE_ADMIN_PASSWORD=strong-password

# Database — mandatory when NODE_ENV=production (startup fails without a reachable
# PostgreSQL there); otherwise the ledger runs in memory and is not durable
export DATABASE_URL=postgres://user:pass@host:5432/db

# Pre-spend security scanner — the gate fails closed when it is unreachable
export ARNIKO_URL=http://localhost:3010

# QDay Aevum RPC (required for aevum_live on-chain finality)
export QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

npm run dev        # vite build, then tsx watch src/daemon/index.ts
npm run build      # production build: vite build && tsc
```

The HTTP API listens on `PORT` (default **3000**) and binds `0.0.0.0`; the libp2p mesh uses `BUCKY_PORT - 1` (default 3001). `LIT_API_KEY` and `LIT_HUB_URL` are read by the MPC client, which is still a **simulation** — setting them does not produce real threshold signatures yet (see [status](#status)).

Full configuration reference: see [Configuration](#configuration).

## Architecture

```
src/
├── bank/                 # Treasury engine + auth (the core)
├── routes/               # Hono HTTP routes + RBAC middleware
├── custody/              # 2-of-3 custody proposals (kill switch, beneficiary)
├── mpc/                  # Threshold signing client — SIMULATION, no Lit network
├── account-abstraction/  # ERC-4337 smart accounts + session keys
├── payments/             # On-chain x402 finality verification
├── compliance/           # Rate limiting, WAF, KYB + sanctions (SIMULATED screening), SOC 2-style logging
├── identity/             # RBAC (used) + OIDC/SAML and WebAuthn (PLACEHOLDER crypto, not routed)
├── db/                   # PostgreSQL double-entry ledger + hash-chained audit
├── mesh/                 # libp2p node, gossipsub, discovery, routing
├── consensus/            # Commit-reveal verification engine
└── ...                   # services/, mcp/ (MCP tool server), audit WORM export
```

The treasury engine (`src/bank/engine.ts`) is the single source of truth: the physics, the policy, the ledger, and the audit all derive from it, so they cannot disagree.

## Configuration

```bash
# Node identity
BUCKY_NODE_ID=my-node
BUCKY_PORT=3002
BOOTSTRAP_PEERS=

# Lightning (HODL invoices)
LND_SOCKET=localhost:10009
LND_MACAROON=<hex>
STRIKE_API_KEY=<key>

# Database (PostgreSQL for production; SQLite/in-memory for dev)
DATABASE_URL=postgres://user:pass@host:5432/db

# Abundance Bank operator auth
ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
ABUNDANCE_ADMIN_PASSWORD=strong-password
# Required in production: at least 32 bytes, or the bank service refuses to construct
ABUNDANCE_SESSION_SECRET=<32+ random bytes>

# QDay Aevum RPC (aevum_live finality)
QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# Pre-spend security scanner — the gate fails closed when unreachable
ARNIKO_URL=http://localhost:3010
ARNIKO_TIMEOUT_MS=5000
# ARNIKO_FAIL_OPEN=true   # honoured outside production only

# MPC custody — read by the simulated client; no real threshold signatures yet
LIT_API_KEY=your-lit-api-key
LIT_HUB_URL=https://cayenne.litprotocol.io

# Sanctions screening — read by the simulated screener; no live provider calls
CHAINALYSIS_API_KEY=your-chainalysis-key
TRM_API_KEY=your-trm-key
```

## Development

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

npm run typecheck    # 0 errors
npm test             # vitest (271 tests, 20 files)
npm run dev          # vite build, then tsx watch src/daemon/index.ts
npm run build        # vite build && tsc
```

## Status

Current release: **0.2.0 (2026-11-27)** — a hardening release. The Arniko pre-spend gate is fail-closed, production refuses to boot without a reachable PostgreSQL, and the MCP server compiles again.

What is verified, what is still simulated, and the operator upgrade notes are in [`docs/RELEASE_0.2.0.md`](./docs/RELEASE_0.2.0.md). The short version: the treasury engine, the Solidity escrow, auth/RBAC and the ledger are tested; Lit MPC custody, WebAuthn/OIDC, sanctions screening and the Android app are **not** production-ready; there is no third-party smart-contract audit and no SOC 2 certification. Do not run real funds on this release.

The native Android client now compiles (`./gradlew assembleDebug` in `android/`) but has never been run on a device, and push, TLS pinning and Play Integrity are not wired to real credentials yet — see [`docs/ANDROID_BUILD.md`](./docs/ANDROID_BUILD.md) for exactly what works and what is still a stub.

## Roadmap

The path from this prototype to an enterprise deployment is documented in [`ENTERPRISE_ROADMAP.md`](./ENTERPRISE_ROADMAP.md): deployment (Coolify), secrets (Infisical), CI (Woodpecker), observability (SigNoz), contract analysis (Slither/Echidna), real MPC custody, and sanctions screening (OpenSanctions) — each mapped to a mature open-source tool with a clear "integrate, don't reinvent" rationale. Those are plans, not shipped features; the roadmap marks each item's current state.

## Contributing

Read [`CONTRIBUTING.md`](./CONTRIBUTING.md). New subsystem adapters (storage backends, payment rails, VM runtimes) are especially welcome.

1. Implement the interface from `src/types/index.ts`
2. Wire into `src/services/core.ts`
3. Add a test in `tests/` that stubs external dependencies

## Sister projects (Dirgha AI OS)

| Repo | What it does | License |
|------|-------------|---------|
| [`Rama-I-Dirgha-AI-OS`](https://github.com/Dirgha-AI/Rama-I-Dirgha-AI-OS) | Vision & roadmap for our agentic, sovereign AI operating system | Apache-2.0 |
| [`dirgha-code`](https://github.com/Dirgha-AI/dirgha-code) | AI coding agent for your terminal | FSL-1.1-MIT |
| [`writer-studio`](https://github.com/Dirgha-AI/writer-studio) | Long-form writing studio | Apache-2.0 |
| [`creator-studio`](https://github.com/Dirgha-AI/creator-studio) | Creator workspace | Apache-2.0 |
| [`arniko`](https://github.com/Dirgha-AI/arniko) | AI security scanner | Apache-2.0 |
| [`abundance-protocol`](https://github.com/Dirgha-AI/abundance-protocol) | Decentralized compute and labor network | Apache-2.0 |

## License

**Apache License 2.0** — free for any use: personal, commercial, research, hosted, redistributed. Run nodes, fork the protocol, build a competing network. Full text in [`LICENSE`](./LICENSE).

**Dirgha LLC owns the "Dirgha" name, logo, and product family** as registered trademarks. The code is open — the brand isn't. Forks must rename the product and remove Dirgha branding before distribution.

Related: [`SECURITY.md`](./SECURITY.md) · [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) · [`SUPPORT.md`](./SUPPORT.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`CHANGELOG.md`](./CHANGELOG.md) · [`ENTERPRISE_ROADMAP.md`](./ENTERPRISE_ROADMAP.md)

## Links

| | |
|---|---|
| Website | [dirgha.ai/abundance-protocol](https://dirgha.ai/abundance-protocol) |
| Repository | [github.com/salikshah/abundance-2.0](https://github.com/salikshah/abundance-2.0) |
| Security | `security@dirgha.ai` |
| Enterprise | `enterprise@dirgha.ai` |
| Press / general | `hello@dirgha.ai` |

---

*Abundance Protocol* is part of the Dirgha OS — open-source infrastructure for builders, shipped by a small bootstrapped team.

Named after Buckminster Fuller — architect of abundance. The protocol's thesis: compute is post-scarcity if you route it right.

Built by [Dirgha LLC](https://dirgha.ai) in India. Open to the world.

Released under **Apache-2.0** · Copyright © 2026 Dirgha LLC · All third-party trademarks are property of their owners.