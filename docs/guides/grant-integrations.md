---
sidebar_position: 6
title: Grant Integrations
---

# Grant integrations

Abundance Bank ships integration surfaces that make it eligible for major open-source grant programs. Each module below maps to a specific funder requirement.

## x402 facilitator (Coinbase x402 grant)

`src/payments/x402-facilitator.ts` — `AbundanceX402Facilitator` bridges the native on-chain verifier with the canonical Coinbase `x402` facilitator interface (`verify` / `settle` / `supported`).

- **Local mode** (default): verifies the ERC-20 transfer on QDay Aevum via `OnchainPaymentVerifier`.
- **Remote mode**: set `X402_FACILITATOR_URL` to delegate to Coinbase CDP or the x402 Foundation facilitator.

A Bazaar manifest is published at `public/x402-bazaar.json` for resource discovery.

## MCP server (Agentic AI Foundation)

`src/mcp/server.ts` — `createAbundanceMcpServer()` exposes treasury operations over the Model Context Protocol:

| Tool | Purpose |
|------|---------|
| `get_state` | Treasury snapshot (optionally entity-scoped) |
| `get_entity` | One entity's policy and balances |
| `list_listings` | Marketplace listings |
| `create_escrow` | Lock funds in 70/20/10 escrow |
| `propose_kill_switch` | Propose a 2-of-3 custody toggle |
| `list_proposals` | Pending custody proposals |

Run with `npm run mcp` (stdio transport).

## USDC settlement (Circle Developer Grants)

`SETTLEMENT_TOKENS` in `src/payments/onchain-verifier.ts` registers both `tUSD8` and `USDC`. `verifyPayment()` accepts a `tokenContract` param, so any ERC-20 stablecoin can settle.

## IPFS audit WORM (Filecoin / IPFS grants)

`src/audit/ipfs-worm.ts` — `IpfsAuditWorm` exports hash-chained audit batches to IPFS (content-addressed, tamper-evident). Set `IPFS_API_URL` to enable real export; otherwise it returns a deterministic CID-equivalent for testing.

## CI pipeline (cross-cutting)

`.woodpecker.yml` runs typecheck + vitest + forge + Slither on every push/PR.

## Formal verification (NSF PESOSE / Safe-OSE)

`spec/kill_switch.spec` — a Certora specification stating the kill-switch dual-control invariant (both sponsor and manager must approve; mismatched targets revert; expired approvals cannot flip).