<div align="center">
  <img src="assets/banner.svg" alt="Abundance banner: non-custodial payment layer for autonomous agents" width="100%">
</div>

# Abundance

Non-custodial payment layer for autonomous agents, with budgeted wallets, spending caps, and dual-signature escrow.

## What is Abundance?

Abundance is the payment layer for autonomous agents: budgeted wallets, spending caps, and dual-signature escrow enforced outside the model that requests payment. Customer wallets and contracts hold the funds; Abundance enforces per-transaction and daily limits, routes larger transfers through dual-signature approval, and keeps an offline-verifiable audit trail for every payment it governs.

## Who is it for?

- Operators whose agents must buy compute, APIs, data, or contracted work without holding a full balance key.
- Finance and compliance teams that need to know who authorized a payment and under what ceiling.
- Agent platforms that need deterministic stop conditions when a loop, retry, or injection goes wrong.
- Builders composing settlement protocols such as x402 with the spending governance above them.

## How it works

1. A principal funds a budgeted wallet or Safe and sets per-transaction and UTC-day caps, an allowlist, and an expiry.
2. An agent requests payment under those bounds. The treasury engine checks caps, solvency, and allowlist outside the model.
3. Transfers above policy bounds route through on-chain dual-signature approval and a multisig, bound by EIP-712 to the same mandate the off-chain intent used.
4. Pre-spend security scanning and sanctions screening run before execution and fail closed when unavailable.
5. Settlement is exact-once per payment identifier, and every decision lands in a hash-chained audit log.

| Control | State |
|---|---|
| Per-transaction and UTC-day caps, solvency, allowlist | Enforced in the treasury engine and contracts |
| On-chain dual-signature approval and role rotation | Enforced via EIP-712, multisig approval, policy bounds, splits, and kill switch |
| Exact-once settlement per payment identifier | Enforced in PostgreSQL, across restarts |
| Pre-spend security and sanctions gates | Enforced fail-closed when scanner or screener is unreachable |
| Deterministic cross-chain deploys | Enforced via a canonical CREATE2 proxy, Base by default |
| Agent payment standards (policy call site, MCP, mandates) | Enforced; see the decision audit for scope |
| Hash-chained audit log | Enforced on PostgreSQL; immutable export needs an IPFS backend |
| Native Android client | Compiles; scaffolds for hardware-backed key protection |
| Direct card and bank fiat rails | Not built. Live rails are EVM settlement paths |
| Mesh peer verification of inference | Not built. Verification requests refuse rather than approve |
| Lightning rail via Strike | Partial. Invoice creation only in this rail |
| Manufacturing purchase-order escrow | Not deployed. No production chain address is configured |
| Immutable audit export | Not built unless an IPFS backend is configured |

The decision audit in [`docs/research/VERDICTS.md`](docs/research/VERDICTS.md) is more current than any summary and lists what the code does not do. Where this README and the audit disagree, the audit is right.

## Install / quick start

Node.js 22 or newer, and [Foundry](https://book.getfoundry.sh/) for the contract tests. Clone recursively so the contract-test submodule is present.

```bash
git clone --recursive https://github.com/Dirgha-AI/abundance.git
cd abundance
npm ci
npm run demo:first-run
```

To see the whole payment path work end to end against synthetic data, with no chain and no keys, run the demo above. To build the composable surfaces:

```bash
npm run build
node dist/cli/abundance.js --help   # serve, mcp, health, status
node dist/cli/abundance.js mcp      # MCP over stdio
```

Production refuses to boot without a reachable PostgreSQL database, and the bank service requires a session secret of at least 32 bytes. Development runs in memory and is not durable.

## Trust and limits

- Abundance is strictly non-custodial. It never holds customer funds and is not a bank. Your wallets, multisigs, and escrow contracts hold the funds.
- An agent never receives a key to an entire balance. Caps are enforced by code the governed entity cannot edit at runtime.
- SOC 2, ISO 27001, an independent penetration test, and an external smart-contract audit are scheduled work, not yet obtained. The smart-contract audit is a gate before production mainnet funds.
- Single sign-on is OIDC; SAML is not supported. Threshold signing integrations described as simulations are not production systems.
- Test and verification results are recorded in releases and the changelog, with the reproducing commands, rather than repeated here.

## How it fits the Dirgha suite

Abundance is the payable segment of the Dirgha spine: agents that can act and prove their actions can also pay, inside bounds a human set and code enforces.

- [Dirgha](https://github.com/Dirgha-AI/dirgha) is the deployable runtime that can invoke payment flows through its MCP and gateway surfaces.
- [Lokahi](https://github.com/Dirgha-AI/lokahi) is the policy segment whose fail-closed pattern Abundance mirrors for spend authority.
- [Arniko](https://github.com/Dirgha-AI/arniko) is the security segment that supplies pre-spend scanning, failing closed when it cannot run.
- [Dirgha Skills](https://github.com/Dirgha-AI/dirgha-skills) distributes open agent skills for the work agents are paid to do.

## Frequently asked questions

### Does Abundance custody customer funds?

No. Funds stay in customer wallets, multisigs, and escrow contracts. Abundance enforces spending policy, verifies settlement, and keeps the cryptographic log around them.

### What stops a runaway agent loop from draining an account?

Deterministic per-transaction and UTC-day limits enforced outside the agent, plus dual-signature approval for larger transfers and a dual-control kill switch. A retry bug or prompt injection cannot raise its own ceiling.

### What happens if the security scanner or sanctions service is unreachable?

Execution blocks. Pre-spend scanning and sanctions screening fail closed in production, so a missing check never reads as a passed check.

### Are card and bank payment rails supported?

Not yet. Direct fiat rails are not built. The live settlement paths are EVM-based agent payment flows, with Lightning support partial and manufacturing escrow not deployed.

### Has the escrow contract been audited externally?

No. An independent smart-contract audit is a stated pre-mainnet gate. Contract behavior is covered by the test suites named in the changelog and releases.

## Canonical links

- [Decision audit](docs/research/VERDICTS.md)
- [x402 payment flow](docs/X402.md)
- [Sanctions screening](docs/SANCTIONS.md)
- [CI](docs/CI.md)
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [Security](SECURITY.md)
- [Support](SUPPORT.md)
- [License](LICENSE)
- [Releases](https://github.com/Dirgha-AI/abundance/releases)

Report vulnerabilities privately to [hello@dirgha.ai](mailto:hello@dirgha.ai) with `SECURITY` in the subject. See [SECURITY.md](SECURITY.md).

---

<div align="center">

[Website](https://dirgha.ai) · [GitHub](https://github.com/Dirgha-AI) · [X](https://x.com/salik) · [Sponsor](https://github.com/sponsors/Dirgha-AI) · [Contact](mailto:hello@dirgha.ai)

<sub>Dirgha builds open runtime, security, and payment infrastructure for enterprise agents and robots.</sub>

</div>
