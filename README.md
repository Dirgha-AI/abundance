<p align="center">
  <img src="assets/banner.png" alt="Abundance — Spend Authority and Payment Rail for AI Agents" width="100%">
</p>

# Abundance

**Non-custodial spend bounds, dual-signature escrow, and payment rails for AI agents.**

When an AI agent pays for compute, APIs, data, or contracted work, giving it a raw private key exposes the entire wallet balance. Abundance enforces per-transaction and UTC-day spending limits the agent cannot raise, routes larger transfers through on-chain dual-signature approvals and a 2-of-3 Safe, and writes an offline-verifiable audit trace for every payment.

Abundance is strictly **non-custodial**. It never holds customer funds and is not a bank: your wallets, Safe multisigs, and escrow contracts hold funds directly, while Abundance enforces spending policies, settlement verification, and cryptographic logging around them.

---

## Why Abundance Exists

- **Protect against runaway agent loops.** Deterministic per-transaction and UTC-day spending limits enforced outside the agent stop retry bugs or prompt injections from draining an account.
- **Add governance around machine payment protocols.** Protocols like `x402` standardize HTTP 402 settlement while leaving spending caps, sanctions screening, pre-spend code checks, and dual-control kill switches to the operator.
- **Record why a payment was approved.** Finance and compliance teams need to know who authorized a transfer and under what ceiling. Abundance binds AP2 mandates (principal, agent, payee, ceiling, purpose, and expiry) to the same EIP-712 domain used for on-chain approvals.

---

## Quick Start

Requires **Node.js 20 or newer** (and [Foundry](https://book.getfoundry.sh/) for smart-contract tests).

```bash
git clone https://github.com/Dirgha-AI/abundance.git
cd abundance
npm ci
npx tsc --noEmit
forge test --summary
```

---

## What Is Enforced Today — and What Is Not

| Control | Current State (`v0.1.1`) | Source |
|---|---|---|
| Per-transaction & UTC-day caps, solvency, allowlist | **Enforced** in treasury engine and smart contracts | `src/bank/engine.ts`, `contracts/AbundanceTreasuryEscrow.sol` |
| On-chain dual-signature approvals & role rotation | **Enforced** via EIP-712 (`sponsor` + `manager` on `settleX402Payment`, policy bounds, splits, and kill switch) + 2-of-3 Safe & Zodiac Roles v2.1.1 | `test/EscrowApproval.t.sol` (`12`), `test/ZodiacRoles.t.sol` (`9`), `test/AbundanceTreasuryEscrow.t.sol` (`17`) |
| Exact-once settlement (`paymentId` replay protection) | **Enforced** in PostgreSQL across restarts and replicas | `src/db/migrations/005_payment_idempotency.sql`, `src/payments/x402-replay.ts` |
| Pre-spend security & sanctions gates | **Enforced fail-closed** — unreachable Arniko scanner or `yente` sanctions service blocks execution | `src/bridge/arniko-bridge.ts`, `src/compliance/sanctions.ts` |
| Deterministic cross-chain deploys & Base default | **Enforced** via canonical CREATE2 proxy (`DeterministicDeployTest`: 6 tests); Base default with finalized-block check and production testnet refusal | `script/Deploy.s.sol`, `test/DeterministicDeploy.t.sol` |
| Policy & agent payment standards | **Enforced** — Cedar policy call site, MCP over HTTP with OAuth 2.1, AP2 mandates (`S5`), MPP over x402 exact (`S6`), ERC-8004 registries (`18` tests) | `src/policy/cedar.ts`, `src/payments/ap2-mandate.ts`, `src/payments/mpp.ts` |
| Hash-chained audit log (edit & deletion detection) | **Enforced** on PostgreSQL + WORM export | `src/db/migrations/004_audit_chain.sql` |
| Native Android client | **Compiles** (Kotlin/Compose + StrongBox/Biometric/Play Integrity scaffolds) | `android/`, `docs/ANDROID_BUILD.md` |
| Direct card/bank fiat rails (Stripe, Razorpay, UPI, ACH) | **Not built yet.** Current rails cover Base/EVM x402 V2, AP2 mandates, MPP, and Bitcoin Lightning / Strike API (`src/payments/strike.ts`). | Roadmap |
| Independent smart-contract audit & penetration test | **Not completed yet.** Slither (`docs/security/SLITHER_REPORT.md`) and 73 Foundry contract tests pass, but external audit is required before real mainnet funds. | Pre-mainnet blocker |

---

## Verified Proof (`v0.1.1`)

- **Foundry smart contracts:** `73` passing tests across `7` suites (`0` failed), including 1,000-run split-conservation fuzzing.
- **TypeScript:** `npx tsc --noEmit` passes with `0` errors; production Vite + TypeScript build passes cleanly on Linux CI.
- **Static analysis:** Slither CEI (`checks-effects-interactions`) finding fixed and full triage recorded in [`docs/security/SLITHER_REPORT.md`](docs/security/SLITHER_REPORT.md).

---

## Part of the Dirgha Suite

- **[`Dirgha-AI/dirgha`](https://github.com/Dirgha-AI/dirgha)** (`v2.0.3`, Apache-2.0) — Runtime, loopback gateway, host execution, and desktop client.
- **[`Dirgha-AI/arniko`](https://github.com/Dirgha-AI/arniko)** (`v0.2.1`, Apache-2.0 OR MPL-2.0) — Pre-release code, IaC, container, and supply-chain verification.
- **[`Dirgha-AI/lokahi`](https://github.com/Dirgha-AI/lokahi)** (`v1.3.1`, Apache-2.0) — Deterministic fail-closed policy engine for MCP and VLA robots.
- **[`Dirgha-AI/abundance`](https://github.com/Dirgha-AI/abundance)** (`v0.1.1` preview, Apache-2.0) — This repository.

Deep technical docs live in [`docs/`](docs/) (including [`docs/research/VERDICTS.md`](docs/research/VERDICTS.md), [`docs/X402.md`](docs/X402.md), [`docs/SANCTIONS.md`](docs/SANCTIONS.md), and [`docs/CI.md`](docs/CI.md)). Earlier pre-hardening working notes are archived under [`docs/archive/`](docs/archive/README.md).

---

## License & Contact

Licensed under the [Apache License 2.0](LICENSE).

- **Website & Docs:** [dirgha.ai/abundance](https://dirgha.ai/abundance)
- **Contact & security reports:** [`hello@dirgha.ai`](mailto:hello@dirgha.ai) *(include `SECURITY` in the subject line for vulnerability disclosures; see [`SECURITY.md`](SECURITY.md))*
