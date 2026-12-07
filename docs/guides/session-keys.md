---
sidebar_position: 4
title: Session Keys
---

# Session keys (ERC-4337)

Session keys are scoped signing keys held by robots and AI agents. Each key is bound to a smart account and is checked against policy before any operation routed through this server.

## Creating a key

```bash
POST /api/bank/session-keys
{
  "entityId": "ent-helios-aic",
  "agentId": "agt-helios-cfo",
  "sessionSigner": "0x...",
  "smartAccountAddress": "0x...",
  "role": "robot_amr",
  "maxPerTxMicro": 500000,
  "dailyLimitMicro": 2000000,
  "expiresAt": 1735689600000,
  "approvedTargets": ["0x..."]
}
```

## Policy checks

Before a session key can authorize an operation, it must pass:

| Check | Rule |
|-------|------|
| Active | Key not revoked |
| Not expired | `expiresAt` in the future |
| Per-tx cap | `amountMicro <= maxPerTxMicro` |
| Daily cap | `dailySpentMicro + amountMicro <= dailyLimitMicro` |
| Approved target | Target contract in `approvedTargets` |

## Enforcement boundary (trust assumption)

Session-key caps are enforced off-chain only: the PostgreSQL session-key store (`src/account-abstraction/session-key-store.ts`) plus the pre-RPC gate in `src/account-abstraction/smart-account.ts` check the per-tx cap, daily cap, expiry and target allowlist before this server signs or submits anything. No on-chain validator or Safe guard enforces them yet — there is no ERC-4337 `validateUserOp` session validator and no Safe `checkTransaction` guard in this codebase today, and on-chain enforcement is a future step. A compromised host that holds the raw session key and bypasses this server can exceed the caps; the chain will not stop it. Do not describe these caps as chain-enforced.

For the same reason, custody execution never invents a result: an approved 2-of-3 proposal executes only through the Safe adapter (`src/payments/safe-protocol.ts`) with owner signatures over the SafeTx itself, and refuses with a typed error when no Safe is configured.

## Listing and revoking

```bash
GET    /api/bank/session-keys?entityId=ent-helios-aic
DELETE /api/bank/session-keys/:id
```

Both require `session_key:manage` permission and entity scope.