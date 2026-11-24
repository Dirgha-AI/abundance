---
sidebar_position: 2
title: Architecture Overview
---

# Architecture overview

Abundance Bank is built around a single source of truth: the treasury engine. The physics, policy, ledger, and audit all derive from it, so they cannot disagree.

## Layers

| Layer | Path | Responsibility |
|-------|------|----------------|
| Treasury engine | `src/bank/engine.ts` | Balances, policy evaluation, ledger writes, audit |
| Auth | `src/bank/auth.ts` | Login, MFA/TOTP, lockout, JWT, sessions |
| HTTP routes | `src/routes/bank.ts` | Endpoints + RBAC/entity-scope middleware |
| Custody | `src/custody/two-of-three.ts` | 2-of-3 multisig with EIP-191 verification |
| MPC | `src/mpc/lit-client.ts` | Threshold signing client |
| Session keys | `src/account-abstraction/` | ERC-4337 scoped keys |
| Payments | `src/payments/onchain-verifier.ts` | x402 on-chain finality |
| Compliance | `src/compliance/` | Rate limiting, WAF, KYB, sanctions, SOC 2 |
| Identity | `src/identity/` | OIDC/SAML, WebAuthn, RBAC |
| Contract | `contracts/AbundanceTreasuryEscrow.sol` | Escrow, splits, caps, dual-control kill switch |

## Request flow

```
Client → WAF → CORS → Auth middleware (Bearer/API key) → RBAC + entity scope
       → CSRF (state-changing) → Route handler → Engine → Policy → Ledger + Audit
```

## Design principle

The engine is the only place that mutates treasury state. Routes validate identity and permission; the engine validates policy. This separation means a bug in a route cannot bypass a spending cap — the engine re-checks every time.