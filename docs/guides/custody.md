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
1. POST /api/bank/custody/policy           # create policy (3 signers)
2. POST /api/bank/custody/propose/kill-switch   # proposer must be a signer
3. POST /api/bank/custody/sign  (signer 1)  # EIP-191 signature verified
4. POST /api/bank/custody/sign  (signer 2)  # threshold reached → approved
5. POST /api/bank/custody/execute           # applies the action
```

## Signature verification

Every signature is verified cryptographically against the signer's wallet address using EIP-191. The signed message binds the proposal's immutable fields (id, entity, action, payload, expiry). Invalid or replayed signatures are rejected.

## Rules

- Exactly 3 signers, one per role; duplicate wallets rejected.
- Proposer must be a signer.
- Double-signing by the same signer rejected.
- Threshold (2) reached → proposal `approved`; only then can it execute.
- Expired proposals cannot be signed or executed.