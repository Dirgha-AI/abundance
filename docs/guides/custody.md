---
sidebar_position: 5
title: Custody (2-of-3)
---

# 2-of-3 custody

High-value actions (kill switch, wind-down beneficiary) require **two independent approvals** from a three-signer policy.

## Signers

A policy has exactly three signers, one per role:

| Role | Who |
|------|-----|
| `sponsoring_member` | The entity owner |
| `trusted_third_party` | Registered agent / law firm |
| `backup_guardian` | Hardware key / secondary entity |

## Flow

```
1. POST /api/bank/custody/policy                 # create policy (3 signers)
2. POST /api/bank/custody/propose/kill-switch    # proposer must be a signer; returns typedData
3. POST /api/bank/custody/sign  (signer 1)       # EIP-712 signature verified
4. POST /api/bank/custody/sign  (signer 2)       # threshold reached → approved
5. POST /api/bank/custody/execute                # applies the action
```

## What a signer signs

Approvals are **EIP-712 typed data**, not prose. `POST /api/bank/custody/propose/kill-switch` returns a
`typedData` object that a wallet can sign directly:

```json
{
  "domain": {
    "name": "Abundance 2-of-3 Custody",
    "version": "1",
    "chainId": 44005,
    "verifyingContract": "0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa"
  },
  "types": {
    "Approval": [
      { "name": "chainId", "type": "uint256" },
      { "name": "escrow", "type": "address" },
      { "name": "entityId", "type": "string" },
      { "name": "action", "type": "string" },
      { "name": "nonce", "type": "uint256" },
      { "name": "deadline", "type": "uint256" }
    ]
  },
  "primaryType": "Approval",
  "message": {
    "chainId": 44005,
    "escrow": "0xbE681B9d70bf6E1cD6623D869714A49845DA3fFa",
    "entityId": "ent-helios-aic",
    "action": "kill_switch_toggle",
    "nonce": 0,
    "deadline": 1795891379
  }
}
```

Real output of `custodyApprovalTypedData()` on a fresh proposal (deadline values differ per proposal).

The **domain** binds the signature to one chain and one escrow deployment: an approval signed for
another `chainId`, or against a different `verifyingContract`, fails verification. The **message**
binds the entity, the action, a per-entity `nonce` and the `deadline` (unix seconds; defaults to the
proposal expiry).

Sign it on the client and post the signature:

```ts
import { signTypedData } from 'viem/accounts';

const { proposalId, typedData } = await propose(); // POST /api/bank/custody/propose/kill-switch
const signature = await signTypedData({ privateKey, ...typedData });

await fetch('/api/bank/custody/sign', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ proposalId, signerId: 'signer-1', signature }),
});
```

## Chain and escrow binding

`propose` accepts optional `chainId`, `escrow` and `deadline` fields. Defaults come from the chain
registry in `src/config/chains.ts`: the settlement chain (`DEFAULT_CHAIN_KEY`, Base) when its escrow is
deployed, otherwise the escrow-bearing chain (QDay Aevum). Proposing on a chain with no recorded escrow
fails closed with a message naming the chain — custody operations cannot be created against a
deployment that does not exist.

## Rules

- Exactly 3 signers, one per role; duplicate wallets rejected.
- Proposer must be a signer.
- Double-signing by the same signer rejected.
- Threshold (2) reached → proposal `approved`; only then can it execute.
- Expired proposals cannot be signed or executed.
- An approval past its EIP-712 `deadline` is rejected even when the proposal itself has not expired.
