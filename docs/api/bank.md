---
sidebar_position: 2
title: Bank API
---

# Bank API

All `/api/bank/*` routes require a Bearer token or `x-api-key`, pass RBAC + entity-scope checks, and (for state-changing methods) a CSRF token.

## State

| Method | Path | Permission |
|--------|------|-----------|
| `GET` | `/api/bank/state` | `treasury:read` |

Returns entities, agents, escrows, schedules, ledger, and audit log (filtered by entity scope).

## Marketplace

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/market/listings` | `treasury:write` |
| `POST` | `/api/bank/market/earn` | `x402:execute` |

## Escrow

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/escrows` | `escrow:create` |
| `POST` | `/api/bank/escrows/:id/advance` | `escrow:settle` / `escrow:dispute` / `escrow:refund` (by `action`) |

`action` ∈ `execute | verify | settle | dispute | refund`.

## Payroll

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/schedules` | `payroll:run` |
| `PATCH` | `/api/bank/schedules/:id` | `payroll:run` |
| `POST` | `/api/bank/payroll/run` | `payroll:run` |

## Entities

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/entities` | `entity:incorporate` |
| `PATCH` | `/api/bank/entities/:id/policy` | `kill_switch:toggle` (if `killSwitchActive` present) else `entity:update_policy` |

## Session keys (ERC-4337)

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/session-keys` | `session_key:manage` |
| `GET` | `/api/bank/session-keys?entityId=` | `session_key:manage` |
| `DELETE` | `/api/bank/session-keys/:id` | `session_key:manage` |

## Custody (2-of-3)

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/custody/policy` | `admin:all` |
| `GET` | `/api/bank/custody/policy?entityId=` | `kill_switch:toggle` |
| `POST` | `/api/bank/custody/propose/kill-switch` | `kill_switch:toggle` |
| `POST` | `/api/bank/custody/propose/beneficiary` | `kill_switch:toggle` |
| `POST` | `/api/bank/custody/sign` | `kill_switch:toggle` |
| `POST` | `/api/bank/custody/execute` | `kill_switch:toggle` |
| `GET` | `/api/bank/custody/proposals?entityId=` | `kill_switch:toggle` |

## KYB / compliance

| Method | Path | Permission |
|--------|------|-----------|
| `POST` | `/api/bank/kyb` | `entity:update_policy` |
| `GET` | `/api/bank/kyb` | `audit:read` |
| `POST` | `/api/bank/kyb/:id/review` | `admin:all` |
| `GET` | `/api/bank/compliance/summary` | `audit:read` |

## x402 settlement

| Method | Path | Auth |
|--------|------|------|
| `GET` | `/api/x402/resource/:id` | Public challenge (402); settlement requires Bearer or API key with `x402:execute` |

See [x402 guide](/docs/guides/x402).