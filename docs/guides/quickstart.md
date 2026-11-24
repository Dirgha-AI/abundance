---
sidebar_position: 3
title: Quickstart
---

# Quickstart

## Prerequisites

- Node.js 20+
- npm
- (Optional) PostgreSQL for durable ledger
- (Optional) Foundry for contract tests

## Install and run

```bash
npm install @dirgha/abundance-protocol

export ABUNDANCE_ADMIN_EMAIL=treasury@company.ai
export ABUNDANCE_ADMIN_PASSWORD=strong-password
export QDAY_AEVUM_RPC_URL=https://rpc-test.qday.info

npx tsx src/daemon/index.ts
```

## Verify

```bash
npx tsc --noEmit     # 0 errors
npx vitest run       # 253 tests
forge test           # 9 tests
```

## First API call

```bash
# 1. Get auth status
curl http://localhost:3002/api/auth/status

# 2. Claim first-run admin
curl -X POST http://localhost:3002/api/auth/setup \
  -H 'content-type: application/json' \
  -d '{"email":"treasury@company.ai","password":"strong-password"}'

# 3. Read treasury state (with Bearer token from step 2)
curl http://localhost:3002/api/bank/state \
  -H "Authorization: Bearer <token>"
```

Next: [Authentication](/docs/api/authentication).