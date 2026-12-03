<div align="center">
  <img src="assets/banner.png" alt="Abundance — budgeted wallets, spending caps and dual-signature escrow for autonomous agents" width="100%">

  <h1>Abundance</h1>

  <p><strong>An agent can pay for things. It cannot decide how much.</strong></p>
</div>

Abundance is the payment layer for autonomous agents: budgeted wallets, spending caps, and dual-signature escrow. It is for anyone whose agent needs to buy compute, APIs, data or contracted work without handing it a private key to an entire balance.

Given a raw private key, an agent — or a retry loop, or a prompt injection, or an attacker who has read the agent's context — can move everything. Abundance puts the limits somewhere the agent cannot reach: per-transaction and UTC-day caps enforced outside the model, larger transfers routed through on-chain dual-signature approval and a 2-of-3 Safe, and an offline-verifiable audit trace for every payment.

Abundance is strictly **non-custodial**. It never holds customer funds and is not a bank. Your wallets, Safe multisigs and escrow contracts hold the funds; Abundance enforces policy, verifies settlement, and keeps the cryptographic log around them.

**Contents** · [Why this exists](#why-this-exists) · [Quick start](#quick-start) · [What is enforced today](#what-is-enforced-today) · [Verified proof](#verified-proof) · [Compliance and audit](#compliance-and-audit)

## Why this exists

- **A runaway agent loop should not be able to drain an account.** Deterministic per-transaction and UTC-day limits enforced outside the agent stop a retry bug or a prompt injection from doing it.
- **Machine payment protocols standardize settlement, not governance.** `x402` defines HTTP 402 settlement and leaves spending caps, sanctions screening, pre-spend code checks and dual-control kill switches to the operator.
- **Finance and compliance need to know who authorized a payment and under what ceiling.** Abundance binds AP2 mandates (principal, agent, payee, ceiling, purpose, expiry) to the same EIP-712 domain the on-chain approvals use, so the off-chain intent and the on-chain approval are the same object.

## Quick start

Node.js 22 or newer, and [Foundry](https://book.getfoundry.sh/) for the contract tests.

The Foundry tests need the `forge-std` submodule, so clone recursively — a plain `git clone` leaves it out and the tests below will not run:

```bash
git clone --recursive https://github.com/Dirgha-AI/abundance.git
cd abundance
npm ci
npx tsc --noEmit        # TypeScript, 0 errors
npm test                # vitest
forge test --summary    # Solidity
```

To see the whole payment path work end to end against synthetic data, with no chain and no keys:

```bash
npm run demo:first-run
```

Build once to get the composable surfaces:

```bash
npm run build
node dist/cli/abundance.js --help   # serve | mcp | health | status
node dist/cli/abundance.js mcp     # MCP over stdio; also installed as `abundance-mcp`
```

## What is enforced today

The distinction that matters in a payment system is between what the code enforces and what is planned. This is the enforced set at `v0.1.1`.

| Control | State at `v0.1.1` | Evidence |
|---|---|---|
| Per-transaction and UTC-day caps, solvency, allowlist | **Enforced** in the treasury engine and the contracts | [`src/bank/engine.ts`](src/bank/engine.ts), [`contracts/AbundanceTreasuryEscrow.sol`](contracts/AbundanceTreasuryEscrow.sol) |
| On-chain dual-signature approval and role rotation | **Enforced** via EIP-712 (`sponsor` + `manager` on `settleX402Payment`, policy bounds, splits, kill switch), 2-of-3 Safe, Zodiac Roles v2.1.1 | [`test/EscrowApproval.t.sol`](test/EscrowApproval.t.sol) (12), [`test/ZodiacRoles.t.sol`](test/ZodiacRoles.t.sol) (9), [`test/AbundanceTreasuryEscrow.t.sol`](test/AbundanceTreasuryEscrow.t.sol) (17) |
| Exact-once settlement (`paymentId` replay protection) | **Enforced** in PostgreSQL, across restarts and replicas | [`src/db/migrations/005_payment_idempotency.sql`](src/db/migrations/005_payment_idempotency.sql), [`src/payments/x402-replay.ts`](src/payments/x402-replay.ts) |
| Pre-spend security and sanctions gates | **Enforced fail-closed** — an unreachable Arniko scanner or `yente` sanctions service blocks execution | [`src/bridge/arniko-bridge.ts`](src/bridge/arniko-bridge.ts), [`src/compliance/sanctions.ts`](src/compliance/sanctions.ts) |
| Deterministic cross-chain deploys, Base default | **Enforced** via a canonical CREATE2 proxy (6 tests); Base default with a finalized-block check and production-testnet refusal | [`script/Deploy.s.sol`](script/Deploy.s.sol), [`test/DeterministicDeploy.t.sol`](test/DeterministicDeploy.t.sol) |
| Policy and agent payment standards | **Enforced** — Cedar policy call site, MCP over HTTP with OAuth 2.1, AP2 mandates (S5), MPP over x402 exact (S6), ERC-8004 registries (18 tests) | [`src/policy/cedar.ts`](src/policy/cedar.ts), [`src/payments/ap2-mandate.ts`](src/payments/ap2-mandate.ts), [`src/payments/mpp.ts`](src/payments/mpp.ts) |
| Hash-chained audit log (edit and deletion detection) | **Enforced** on PostgreSQL; the immutable WORM copy requires `IPFS_API_URL` (see below) | [`src/db/migrations/004_audit_chain.sql`](src/db/migrations/004_audit_chain.sql) |
| Native Android client | **Compiles** (Kotlin/Compose, StrongBox/Biometric/Play Integrity scaffolds) | [`android/`](android/), [`docs/ANDROID_BUILD.md`](docs/ANDROID_BUILD.md) |
| Direct card and bank fiat rails (Stripe, Razorpay, UPI, ACH) | **Not built.** The live rails are Base/EVM x402 V2, AP2 mandates and MPP; Bitcoin Lightning is partial (below) | [`src/payments/strike.ts`](src/payments/strike.ts) |
| Mesh-LLM peer verification of inference | **Not built.** A verification request refuses rather than approving, so a job that asks for verification is reported `verified: false`. Local Ollama fallback is reported as `verificationMode: "local-trust"`, never as independently verified | [`src/mesh-llm/adapter.ts`](src/mesh-llm/adapter.ts) |
| Strike rail (Bitcoin Lightning via Strike) | **Partial.** Invoice creation only; `payInvoice` returns `success: false` and `getBalance` returns `0`. The default Lightning backend is LND, so with no LND configured the service runs credit-only | [`src/payments/lightning/client.ts`](src/payments/lightning/client.ts) |
| Manufacturing PO escrow contracts (Polygon) | **Not deployed.** No mainnet or testnet address is configured; the service refuses to start rather than operating against the zero address | [`src/manufacturing/escrows.ts`](src/manufacturing/escrows.ts) |
| WORM audit export to immutable storage | **Not built** unless `IPFS_API_URL` is set. With no backend the export returns `cid: null` / `exported: false` instead of a count that reads like a completed write | [`src/audit/ipfs-worm.ts`](src/audit/ipfs-worm.ts), [`src/db/ledger.ts`](src/db/ledger.ts) |

## Verified proof

- **Foundry:** 73 passing tests across 7 suites, 0 failed, including 1,000-run split-conservation fuzzing.
- **TypeScript:** `npx tsc --noEmit` passes with 0 errors, and the production Vite and TypeScript build passes cleanly on Linux CI.
- **Static analysis:** the Slither CEI (`checks-effects-interactions`) finding is fixed, with the full triage recorded in [`docs/security/SLITHER_REPORT.md`](docs/security/SLITHER_REPORT.md).

## Compliance and audit

Every row below is scheduled work, not something held today.

| Item | Status | Next milestone |
|---|---|---|
| SOC 2 Type I and II | Roadmap — scheduled post-pilot | Agree the control scope with a design partner, then appoint an auditor. |
| ISO 27001 | Roadmap | Complete a gap assessment and set the certification boundary. |
| Independent penetration test | Roadmap | Scope an engagement across the treasury engine, the escrow contracts and the on-prem console. |
| External smart-contract audit | Pre-mainnet gate | Commission an independent review before holding production mainnet funds. |

The same status is published in the [DPA](https://dirgha.ai/dpa) and on the [security page](https://dirgha.ai/security).

Deep technical docs live in [`docs/`](docs/) — including [`docs/research/VERDICTS.md`](docs/research/VERDICTS.md), [`docs/X402.md`](docs/X402.md), [`docs/SANCTIONS.md`](docs/SANCTIONS.md) and [`docs/CI.md`](docs/CI.md). Pre-hardening working notes are archived under [`docs/archive/`](docs/archive/README.md).

---

## Part of the Dirgha Suite

- **[`Dirgha-AI/dirgha`](https://github.com/Dirgha-AI/dirgha)** (`v2.0.3`, Apache-2.0) — Runtime, loopback gateway, host execution, and desktop client.
- **[`Dirgha-AI/arniko`](https://github.com/Dirgha-AI/arniko)** (`v0.2.1`, Apache-2.0 OR MPL-2.0) — Code, IaC, container and supply-chain scanning that states what it proved.
- **[`Dirgha-AI/lokahi`](https://github.com/Dirgha-AI/lokahi)** (`v1.3.1`, Apache-2.0) — The deterministic, fail-closed policy engine for MCP and VLA robots.
- **[`Dirgha-AI/abundance`](https://github.com/Dirgha-AI/abundance)** (`v0.1.1` preview, Apache-2.0) — This repository.

## License and contact

Licensed under the [Apache License 2.0](LICENSE).

- **Website and docs:** [dirgha.ai/abundance](https://dirgha.ai/abundance)
- **Contact and security reports:** [`hello@dirgha.ai`](mailto:hello@dirgha.ai) — for a vulnerability disclosure, put `SECURITY` in the subject line and see [`SECURITY.md`](SECURITY.md).
