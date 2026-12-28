<div align="center">
  <img src="assets/banner.png" alt="Dirgha Pay: an agent can pay for things, and cannot decide how much" width="100%">

  <h1>Dirgha Pay (Abundance)</h1>

  <p><strong>An agent can pay for things. It cannot decide how much.</strong></p>
</div>

Dirgha Pay is the payment module of Dirgha. Every agent action gets a rule, an owner, and a receipt. Dirgha is security, control and payment infrastructure for enterprise agents and robots.

This repository is the module's source. It ships as `abundance`, and Dirgha calls it as the module `pay`. It is a preview.

## What it is

Dirgha Pay is the spending boundary for agents: budgeted wallets, per-transaction and per-day caps, dual-signature approval, escrow settlement, and an audit trace for every payment that verifies offline.

Given a raw private key, an agent can move everything. So can a retry loop, or an injected document, or someone who has read the agent's context. Dirgha Pay puts the limits where the agent cannot reach them.

It is strictly non-custodial. It never holds customer funds and is not a bank. Your wallets, Safe multisigs and escrow contracts hold the funds; this module enforces policy, verifies settlement, and keeps the cryptographic log around them.

## What it does

- **Caps spend outside the model.** A per-transaction cap and a UTC-day cap are enforced in the treasury engine and in the contracts, so a retry bug cannot drain a balance.
- **Routes larger transfers through two people.** On-chain EIP-712 approval with separate `sponsor` and `manager` roles, a 2-of-3 Safe, and Zodiac Roles for the execution path.
- **Refuses when a pre-spend check cannot run.** An unreachable scanner or an unavailable sanctions service blocks the payment rather than passing it.
- **Settles exactly once.** `paymentId` replay protection holds in PostgreSQL across restarts and replicas.
- **Binds intent to settlement.** An AP2 mandate (principal, agent, payee, ceiling, purpose, expiry) is signed over the same EIP-712 domain as the on-chain approval, so the off-chain intent and the on-chain approval are one object.

## How it works

```text
agent → spend intent → Dirgha Guard (rules) → pay.spend.decision receipt
                                │ allow
                                ▼
                  caps · allowlist · solvency · sanctions
                                │ pass
                                ▼
             x402 V2 / AP2 mandate → escrow (dual signature) → settlement
                                │
                                ▼
                       hash-chained audit log
```

The policy question and the money question are answered in that order. A spend that Dirgha Guard refuses never reaches a rail, and the refusal is recorded with the rule that produced it.

## Install

Node.js 22 or newer, and Foundry for the contract tests.

Clone recursively, because the Foundry tests need the `forge-std` submodule:

```bash
git clone --recursive https://github.com/Dirgha-AI/abundance.git
cd abundance
npm ci
npx tsc --noEmit
npm test
```

A plain `git clone` leaves the submodule out and the contract tests will not run.

## Quick start

```bash
npm run demo:first-run     # a budgeted wallet, a capped payment, an over-cap refusal
```

```bash
npm run build
npm run contracts:test     # contract tests
```

Configuration is environment-based: RPC endpoint, chain id (Base by default), treasury database URL, and the signer for the manager role. Deploys use a canonical CREATE2 proxy with a finalized-block check, and refuse to run against production mainnet from the test scripts.

## Controls and roadmap

Current enforcement status and roadmap:

| Control | State |
|---|---|
| Per-transaction and UTC-day caps, solvency, allowlist | Enforced in the engine and the contracts |
| Dual-signature approval, role rotation, kill switch | Enforced over EIP-712, 2-of-3 Safe, Zodiac Roles |
| Exactly-once settlement with replay protection | Enforced across restarts and replicas |
| Pre-spend security and sanctions gates | Enforced fail-closed |
| Hash-chained audit log | Enforced on PostgreSQL; the immutable copy needs `IPFS_API_URL` |
| Direct card and bank fiat rails | Planned |
| Bitcoin Lightning through Strike | In progress: invoice creation only; settlement is not wired |
| Manufacturing purchase-order escrow | Written; deployment scheduled: the service refuses to start without an address |
| Verification of inference from third-party providers | Planned; a verification request refuses rather than approving |

## Status and roadmap

- **Preview.** An independent contract audit is scheduled before mainnet funds.
- **Release channel.** Source install from this repository; no public package. The `v0.1.1` tag marks the current preview snapshot.
- **Payout rail scope.** The spend boundary is wired in Dirgha and produces a decision receipt before the rail; the rail is this repository's work.
- **Non-custodial and chain-agnostic.** No token and no chain of its own.
- **Non-custodial software; not a licensed money transmitter or bank.**
- **Test state:** the contract tests cover dual-signature approval, role rotation, deterministic deploy and split conservation, including property-based fuzzing. A Slither finding was fixed, with the triage recorded in [`docs/security/SLITHER_REPORT.md`](docs/security/SLITHER_REPORT.md).

## Links

- **Foundry:** [book.getfoundry.sh](https://book.getfoundry.sh/)
- **Security:** email [hello@dirgha.ai](mailto:hello@dirgha.ai) with `SECURITY` in the subject
- **Dirgha:** [github.com/Dirgha-AI/dirgha](https://github.com/Dirgha-AI/dirgha)

Apache-2.0.
