# Quickstart — your first tUSD8 payment

Five minutes from a clone to a settled x402 payment, with the protocol's own
refusals intact. Nothing here needs a funded wallet or a public chain.

## What you need

- Node 22 or newer and npm.
- Foundry (`forge`, `anvil`) only for the optional on-chain leg; without it the
  demo still completes on the ledger and says so.

## Run it

```bash
git clone https://github.com/salikshah/abundance-2.0
cd abundance-2.0
npm install
npm run demo:first-run          # .env is optional; defaults are enough
```

The demo boots the real HTTP router in-process and walks the five steps a new
operator takes. It prints what each step produced and stops at the first that
fails, naming it:

```
[1/5] Create an entity (the payer)          entity ent-…, agent agt-…, 100.00 tUSD8
[2/5] Fund the entity                       250.00 tUSD8 after a 150 tUSD8 top-up
[3/5] Register an agent session key         sk-…, max 30.00 tUSD8 per tx
[4/5] Publish an x402 resource              listing mkt-… at 25 tUSD8
[5/5] The agent pays for the resource       402 challenge, then settled 25.00 tUSD8
```

The last lines are the proof:

```
First run complete.
  ledger:   payer debited 25.00 tUSD8 for a 25 tUSD8 resource
  on-chain: seller gained 25.00 tUSD8 on Anvil (escrow settlement)
```

With Foundry installed the demo also starts `anvil`, deploys the escrow and a
mock tUSD8, and settles the same 25 tUSD8 through `src/contracts/escrow-client.ts`,
so you see both the ledger debit and the on-chain gain. `-- --no-anvil` skips it.

## What the steps map to

| Step | Route | Why it exists |
| --- | --- | --- |
| 1 | `POST /api/bank/entities` | an entity is the cap-and-allowlist boundary |
| 2 | `PATCH /api/bank/entities/:id/policy` | `depositTusd8` tops up the ledger balance |
| 3 | `POST /api/bank/session-keys` | the agent acts under per-tx and daily caps |
| 4 | `POST /api/bank/market/listings` | a listing is what `/api/x402/resource/:id` sells |
| 5 | `GET /api/x402/resource/:id` | 402 challenge, then the payment settles |

Step 5 allowlists the seller before paying. That is not ceremony: the engine
refuses a payee with no settlement history and no allowlist entry, and the
demo would stop with `Payee Settlement History … refuse` if you removed it.

## Next

- `npm run dev` — the daemon on `PORT` from `.env` (default 3000).
- `npm test` — the suite; tests that need Foundry skip themselves without it.
- `docs/X402.md` — the payment protocol and the Base Sepolia proof.
- `docs/TESTNET_DEPLOY.md` — deploying the escrow for real.
