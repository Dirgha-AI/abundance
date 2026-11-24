<div align="center">

# Abundance Protocol 2.0

### The treasury that AI agents can't rob.

**Programmable, zero-human treasury for autonomous AI companies and robotics fleets. Spend caps, 2-of-3 custody, and on-chain settlement — enforced by code, not by trusting an operator.**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](./LICENSE)
[![Tests: 253 passing](https://img.shields.io/badge/tests-253%20passing-brightgreen?style=flat-square)](#proof)
[![Contracts: 9 Foundry tests](https://img.shields.io/badge/contracts-9%20Foundry%20tests-brightgreen?style=flat-square)](#proof)
[![Type Check: clean](https://img.shields.io/badge/tsc--noEmit-clean-brightgreen?style=flat-square)](#proof)

</div>

---

## The problem

AI agents are becoming economic actors. They book compute, pay for data, hire other agents, and settle invoices — at machine speed, at machine scale, with no human in the loop.

But you cannot hand an AI agent a bank account.

- Give it the keys, and a single prompt-injection, a hallucinated payee, or a compromised model turns into a drained treasury.
- Keep a human in the loop, and you lose the entire point: autonomy. A robot fleet that needs a manager to approve every $0.10 payment is not autonomous.
- Use a normal corporate card, and there is no per-transaction cap, no daily limit, no kill switch, no cryptographic approval threshold, and no audit trail a regulator will accept.

The industry is converging on **agentic payments** — Coinbase's x402, Google's AP2, Visa's Trusted Agent Protocol — and on **stablecoins** as the settlement rail (x402 alone processed ~35M transactions on Solana by March 2026). But the rails move money. **Nobody ships the treasury that governs it.** That is the gap Abundance Bank fills.

## The solution

Abundance Bank is a **zero-human treasury**: an institutional account for an autonomous entity (a "Delaware AIC" — a legal wrapper for a software-run company) where every rule is code and every high-value action requires independent cryptographic approval.

| Guardrail | How it works |
|-----------|--------------|
| **Per-transaction & daily caps** | Every outbound payment is checked against per-tx and daily spend limits before a single unit moves. |
| **Emergency kill switch** | One call freezes all outbound flow. Toggling it requires **2-of-3 MPC custody** — no single party (not even the sponsor) can flip it alone. |
| **Payee allowlist** | Funds only move to pre-approved addresses. Unknown payees are rejected by policy and by the smart contract. |
| **70/20/10 escrow** | Every settlement splits 70% worker · 20% protocol · 10% treasury with exact 6-decimal conservation — zero dust loss. |
| **x402 machine payments** | Genuine HTTP `402 Payment Required` with on-chain finality verification (receipt + ERC-20 Transfer log + paymentId non-reuse) before HTTP 200. |
| **Scoped session keys** | Robots and agents sign with ERC-4337 session keys bounded by per-tx cap, daily limit, expiry, and approved targets. |
| **Immutable audit** | Hash-chained, double-entry ledger with row-level tenant isolation and WORM export for SOC 2 evidence. |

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

## Proof

Everything in this README is backed by executable tests, not claims.

| Check | Result |
|-------|--------|
| `tsc --noEmit` | ✅ Clean — 0 errors |
| `vitest run` | ✅ **253 tests passing** across 17 files |
| `forge test` (Solidity) | ✅ **9 tests passing** (caps, kill-switch dual-control, split conservation, dispute/refund) |
| Security suite | ✅ 82 tests: auth, lockout, MFA/TOTP, custody signatures, rate limiting |
| Route integration | ✅ 12 tests: middleware → engine → contract, entity scoping, RBAC |

Run them yourself:

```bash
npm install
npx tsc --noEmit          # 0 errors
npx vitest run            # 253 passing
forge test                # 9 passing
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
npm install @dirgha/abundance-protocol

# Operator authentication
export ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
export ABUNDANCE_ADMIN_PASSWORD=strong-password

# QDay Aevum RPC (required for aevum_live on-chain finality)
export QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# MPC custody (2-of-3 threshold signing)
export LIT_API_KEY=your-lit-api-key
export LIT_HUB_URL=https://cayenne.litprotocol.io

# Database (optional — in-memory fallback if unset)
export DATABASE_URL=postgres://user:pass@host:5432/db

npx tsx src/daemon/index.ts
```

Full configuration reference: see [Configuration](#configuration).

## Architecture

```
src/
├── bank/                 # Treasury engine + auth (the core)
├── routes/               # Hono HTTP routes + RBAC middleware
├── custody/              # 2-of-3 multisig custody (kill switch, beneficiary)
├── mpc/                  # Threshold signing client
├── account-abstraction/  # ERC-4337 smart accounts + session keys
├── payments/             # On-chain x402 finality verification
├── compliance/           # Rate limiting, WAF, KYB/KYC, sanctions, SOC 2 logging
├── identity/             # OIDC/SAML SSO, WebAuthn passkeys, RBAC
├── db/                   # PostgreSQL double-entry ledger + hash-chained audit
├── mesh/                 # libp2p node, gossipsub, discovery, routing
├── consensus/            # Commit-reveal verification engine
└── ...                   # See full tree in README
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

# QDay Aevum RPC (aevum_live finality)
QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

# MPC custody
LIT_API_KEY=your-lit-api-key
LIT_HUB_URL=https://cayenne.litprotocol.io

# Sanctions screening
CHAINALYSIS_API_KEY=your-chainalysis-key
TRM_API_KEY=your-trm-key
```

## Development

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

npm run typecheck    # 0 errors
npm test             # vitest (253 tests)
npm run dev          # tsx watch src/daemon/index.ts
npm run build        # vite build && tsc
```

## Roadmap

This repo is engineered to be **enterprise-grade for any inspector**. The path from localhost prototype to production is documented in [`ENTERPRISE_ROADMAP.md`](./ENTERPRISE_ROADMAP.md): deployment (Coolify), secrets (Infisical), CI (Woodpecker), observability (SigNoz), contract analysis (Slither/Echidna), real MPC custody, and sanctions screening (OpenSanctions) — each mapped to a mature open-source tool with a clear "integrate, don't reinvent" rationale.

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