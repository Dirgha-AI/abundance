---
sidebar_position: 4
title: Session Keys
---

# Session keys (ERC-4337)

Session keys are scoped signing keys held by robots and AI agents. Each key is bound to a smart account and enforces policy before any operation.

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

## Listing and revoking

```bash
GET    /api/bank/session-keys?entityId=ent-helios-aic
DELETE /api/bank/session-keys/:id
```

Both require `session_key:manage` permission and entity scope.