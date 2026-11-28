---
sidebar_position: 1
title: Smart Contract
---

# AbundanceTreasuryEscrow

The on-chain escrow contract (`contracts/AbundanceTreasuryEscrow.sol`, Solidity 0.8.24) enforces the treasury policy on-chain.

## Constants

| Constant | Value |
|----------|-------|
| `WORKER_BPS` | 7000 (70%) — default split at `incorporateEntity` |
| `PROTOCOL_BPS` | 2000 (20%) — default split at `incorporateEntity` |
| `TREASURY_BPS` | 1000 (10%) — remainder, always |
| `BPS_DENOMINATOR` | 10000 |
| `MAX_WORKER_BPS` | 8000 (80%) — immutable ceiling |
| `MAX_PROTOCOL_BPS` | 2500 (25%) — immutable ceiling |
| `MIN_TREASURY_BPS` | 1000 (10%) — the treasury floor, immutable |

An entity's split starts at 70/20/10 and can be changed with `setEntitySplit`, but never past the
ceilings: worker ≤ 80%, protocol ≤ 25%, treasury ≥ 10%. The three ceilings are `constant`, so no key
— alone or in pairs — can raise them; changing them is a redeploy.

## Core functions

| Function | Access | Description |
|----------|--------|-------------|
| `incorporateEntity` | Anyone (becomes sponsor) | Register an entity; manager must differ from sponsor |
| `setKillSwitch` | Sponsor **or** manager | Dual-control: both must approve within 1 day |
| `setPayeeAllowlist` | Sponsor or manager | Add/remove an allowlisted payee |
| `setCaps` | Sponsor + manager (EIP-712) | Change per-tx, daily and hot-path caps |
| `setEntitySplit` | Sponsor + manager (EIP-712) | Change the entity's split inside the immutable ceilings |
| `settleX402Payment` | Sponsor or manager | Enforce caps + allowlist, transfer tUSD8 |
| `lockTaskEscrow` | Sponsor or manager | Lock funds for a job; adds to `escrowedByEntity` |
| `settleTaskEscrow` | Payer / sponsor / manager; a disputed job only the manager | Split the job by the entity's policy |
| `raiseDispute` | Payer or worker | Freeze the job |
| `refundEscrow` | Payer or sponsor; a disputed job only the manager | Return funds after dispute/timeout |
| `solvency` | Anyone (view) | `(tokenBalance, obligations, solvent)` from `tUSD8.balanceOf(this)` vs `totalEscrowed` |

## Solvency accounting

`lockTaskEscrow` adds the amount to `escrowedByEntity[entityId]` and to `totalEscrowed`;
`settleTaskEscrow` and `refundEscrow` subtract it. `solvency()` compares the token balance the
contract actually holds with those obligations, so a buyer can check that every locked escrow is
backed before trusting the contract with money. Tokens sent directly to the contract raise the
balance above the obligations, which stays solvent; the balance must never fall below them.
`testSolvencyStatementCoversEveryLockedEscrow` and `testRefundClearsTheEntityObligation` prove it.

## Disputed jobs

A disputed job is decided by the entity's manager agent, never by the payer:
`settleTaskEscrow` on a `DISPUTED` job requires `msg.sender == policy.managerAgent`
(`DISPUTE_NEEDS_MANAGER`), and so does `refundEscrow`. Without that, a payer could deliver work,
dispute, and refund itself.

## Dual-control kill switch

`setKillSwitch` requires **two independent approvals**:

1. First call records an approval (sponsor or manager) with a 1-day expiry.
2. Second call from the *other* party with the same target flips the switch.
3. A mismatched target reverts (`PENDING_ACTION_MISMATCH`); an expired approval resets.

A single party alone can never toggle the kill switch.

## Tests

`test/AbundanceTreasuryEscrow.t.sol` — 17 Foundry tests: caps, dual-control, split conservation via a
1000-run fuzz, dispute/refund-once, allowlist, per-entity solvency, and the dual-signed
`setEntitySplit` ceilings. `test/EscrowApproval.t.sol` covers the EIP-712 approval path. Run with
`forge test`.