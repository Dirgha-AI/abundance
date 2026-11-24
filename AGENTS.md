# AGENTS.md — Abundance Protocol 2.0

Guidance for AI coding agents (Claude, Cursor, Copilot, OpenCode, etc.) working in this repository.

## What this repo is

Abundance Bank is a **zero-human treasury for autonomous AI companies and robotics fleets**. The treasury's rules — spend caps, 2-of-3 custody, 70/20/10 escrow, kill switch — are enforced by code and cryptography, not by trusting an operator. The core thesis: *the rules are a program, not a policy document.*

Primary language: TypeScript (Node, Hono). Smart contract: Solidity 0.8.24 (Foundry).

## Ground rules

- **Never push, publish, or open a PR without explicit human permission.** Local commits are fine. This is a hard rule.
- **No GPU assumed.** Everything runs on CPU. Use MuJoCo/SVG/WebGL patterns, not GPU renderers.
- **Verify before you claim.** Run `npx tsc --noEmit`, `npx vitest run`, and `forge test` before saying something works. Several tests were historically no-op assertions (`assert(true)`) — treat passing tests with suspicion until you've read them.
- **The engine is the source of truth.** `src/bank/engine.ts` drives physics, policy, ledger, and audit. If two things disagree, the engine is right.

## Architecture map

| Path | Responsibility |
|------|----------------|
| `src/bank/engine.ts` | Treasury engine — the single source of truth |
| `src/bank/auth.ts` | Auth, MFA/TOTP, lockout, JWT, sessions |
| `src/routes/bank.ts` | HTTP routes + RBAC/entity-scope middleware |
| `src/custody/two-of-three.ts` | 2-of-3 multisig with real EIP-191 signature verification |
| `src/mpc/lit-client.ts` | Threshold signing (simulation mode — see roadmap) |
| `src/account-abstraction/` | ERC-4337 session keys |
| `src/payments/onchain-verifier.ts` | x402 on-chain finality |
| `src/compliance/` | Rate limiting, WAF, KYB, sanctions, SOC 2 |
| `src/identity/` | OIDC/SAML, WebAuthn, RBAC roles |
| `contracts/AbundanceTreasuryEscrow.sol` | Escrow, splits, caps, dual-control kill switch |
| `test/AbundanceTreasuryEscrow.t.sol` | 9 behavioral Foundry tests |

## Security-critical invariants (do not break)

1. **Entity scoping** — a credential bound to `entityId=X` must never act on `entityId=Y`. Enforced in both route middleware and engine (`enforceEntityScope`).
2. **Dual-control kill switch** — requires independent sponsor + manager approval. One party alone cannot toggle it.
3. **Custody signatures** — every signature is verified against the signer's wallet via EIP-191. No string is trusted.
4. **Lockout accumulation** — failed logins accumulate; correct credentials do not bypass an active lock.
5. **MFA one-time challenge** — password login with MFA enrolled returns an opaque `challengeId`, never a token, until TOTP succeeds.
6. **Rate-limit blocks** — a temporary block survives request-window rollover.
7. **paymentId non-reuse** — each x402 payment settles exactly once.

## How to run

```bash
npm install
npx tsc --noEmit     # must be clean
npx vitest run       # 253 tests
forge test           # 9 tests
npm run dev          # tsx watch src/daemon/index.ts
```

## Environment

- Python 3.12.6, `uv` on PATH. No GPU. CPU only.
- Foundry at `D:\programs\foundry\forge.exe`.
- Chrome for headless screenshots (puppeteer-core pattern in sibling projects).

## When adding a feature

1. Put the logic in the engine (or the relevant subsystem), not the route.
2. Add a test that would fail if the invariant broke (not `assert(true)`).
3. Update `CHANGELOG.md` under `[Unreleased]`.
4. If it touches a security-critical invariant above, add a security test in `tests/security/`.

## What NOT to do

- Don't weaken a security invariant to make a test pass.
- Don't add a dependency without checking the license (AGPL is CI-only, never embed in the distributed product).
- Don't claim "tested" without running the test.
- Don't push to any remote.