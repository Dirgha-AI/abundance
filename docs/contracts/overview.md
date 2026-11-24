---
sidebar_position: 1
title: Smart Contract
---

# AbundanceTreasuryEscrow

The on-chain escrow contract (`contracts/AbundanceTreasuryEscrow.sol`, Solidity 0.8.24) enforces the treasury policy on-chain.

## Constants

| Constant | Value |
|----------|-------|
| `WORKER_BPS` | 7000 (70%) |
| `PROTOCOL_BPS` | 2000 (20%) |
| `TREASURY_BPS` | 1000 (10%) |
| `BPS_DENOMINATOR` | 10000 |

## Core functions

| Function | Access | Description |
|----------|--------|-------------|
| `incorporateEntity` | Anyone (becomes sponsor) | Register an entity; manager must differ from sponsor |
| `setKillSwitch` | Sponsor **or** manager | Dual-control: both must approve within 1 day |
| `setPayeeAllowlist` | Sponsor or manager | Add/remove an allowlisted payee |
| `settleX402Payment` | Sponsor or manager | Enforce caps + allowlist, transfer tUSD8 |
| `lockTaskEscrow` | Sponsor or manager | Lock funds for a job |
| `settleTaskEscrow` | Payer / sponsor / manager | 70/20/10 split |
| `raiseDispute` | Payer or worker | Freeze the job |
| `refundEscrow` | Payer or sponsor | Return funds after dispute/timeout |

## Dual-control kill switch

`setKillSwitch` requires **two independent approvals**:

1. First call records an approval (sponsor or manager) with a 1-day expiry.
2. Second call from the *other* party with the same target flips the switch.
3. A mismatched target reverts (`PENDING_ACTION_MISMATCH`); an expired approval resets.

A single party alone can never toggle the kill switch.

## Tests

`test/AbundanceTreasuryEscrow.t.sol` — 9 behavioral tests (caps, dual-control, split conservation via 1000-run fuzz, dispute/refund-once, allowlist). Run with `forge test`.