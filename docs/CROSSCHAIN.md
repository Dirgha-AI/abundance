# Cross-chain settlement — rails, airgap, and supply-chain posture

How Abundance moves value between chains without putting a third-party SDK inside
the process that holds the keys.

Verified 2026-11-27. Every star count, license, and version below was read from
GitHub or npm on that date.

---

## 1. Is there a "LiteLLM for chains"?

LiteLLM's value is one interface over many providers, with fallback and cost
accounting. The cross-chain equivalents exist, and they split into three shapes:

| Option | What it abstracts | Interface | Weight | License |
|---|---|---|---|---|
| **LI.FI SDK** (`@lifi/sdk` 4.13.0) | 20+ bridges and DEX aggregators behind one quote/route API | Closest thing to LiteLLM: you ask for a route, it returns an executable plan | **1 direct dep** — because the routing intelligence runs on LI.FI's servers | Apache-2.0 |
| **Wormhole SDK** (`@wormhole-foundation/sdk` 6.1.6) | 30+ chains and several bridge protocols under one `Chain`/`Tokenbridge` surface | Unified multi-chain SDK, per-chain platform modules | **33 direct deps** (`sdk-btc`, `sdk-sui`, `sdk-xrpl`, `sdk-aptos`, …) | Apache-2.0 |
| **Hyperlane SDK** (`@hyperlane-xyz/sdk` 45.2.0) | Message passing between chains you deploy to yourself | Permissionless interchain messaging | **42 direct deps** (`zod`, `pino`, `viem`, `ethers`, `starknet`, …) | Apache-2.0 |
| **AxelarJS** (`@axelar-network/axelarjs-sdk` 0.22.0) | GMP through Axelar's validator set | Message and token transfer | **19 direct deps** (`ws`, `xrpl`, `bech32`, `clone-deep`, …) | MIT |
| **Circle CCTP** (`circlefin/evm-cctp-contracts`, 236★) | Native USDC burn-and-mint between chains | **Solidity contracts only — no JS SDK required** | Zero JS dependencies: you call `depositForBurn` yourself | Apache-2.0 |
| **x402** (`coinbase/x402`, 185★) | HTTP 402 payment negotiation | Protocol spec + reference implementations | Small | Apache-2.0 |

Other repos worth knowing about, with the caveat that matters for us:

- `safe-global/safe-smart-account` (2,194★) — battle-tested multi-sig and the
  source of the same-address-across-chains pattern, but **LGPL-3.0**, which does
  not fit this repository's Apache-2.0 distribution.
- `pcaversaccio/create2deployer` (306★, MIT) — a deterministic deployer, the
  cleanest way to put the escrow at one address on every chain.
- `wormhole-foundation/wormhole` (1,903★) and `LayerZero-Labs/LayerZero-v2`
  (808★) — the underlying bridge protocols, both with `NOASSERTION` license
  metadata, so the actual terms need reading before use.

## 2. Why none of them belongs in the treasury process

A bridge SDK in the settlement path imports the entire bridge's supply chain into
the process that holds signing keys. `@hyperlane-xyz/sdk` alone pulls 42 direct
dependencies, including a logger and an RPC client of its own. `@lifi/sdk` looks
tiny only because **the routing happens on LI.FI's servers**: every quote tells a
third party which treasury is moving what, where, and when — precisely the leak
to avoid.

The rule this repository follows: **the transport can be untrusted, the
verification cannot.**

## 3. The airgap: courier out, validator in

```
        ┌─────────────── untrusted zone ───────────────┐
        │  courier (optional: LI.FI / Wormhole / manual)│
        │  • builds bridge transactions                │
        │  • submits them, pays gas                    │
        │  • writes an artifact: {chain, txHash,       │
        │    expectedFrom, expectedTo, amount, id}     │
        └──────────────────────┬───────────────────────┘
                               │ one-way artifact channel
                               │ (file / queue — never a call back in)
        ┌──────────────────────▼───────────────────────┐
        │  treasury validator (trusted, holds keys)     │
        │  • viem only, our own code                    │
        │  • re-derives truth from its own RPC          │
        │  • checks token↔chain, finality, non-reuse    │
        │  • refuses anything it cannot prove itself    │
        └──────────────────────────────────────────────┘
```

What the validator does with an artifact, and why each step exists:

1. **Token and chain must agree.** `findChainByTokenAddress` maps a token
   contract to the chain that issued it. Verifying Base USDC against Aevum's RPC
   would "succeed" against the wrong ledger, so a mismatch is refused before any
   RPC call — implemented in `OnchainPaymentVerifier.verifyPayment`.
2. **Finality is the chain's own `finalized` block tag**, not a block count. A receipt is credited
   only when its block is at or below `getBlock({ blockTag: 'finalized' })`, and an RPC that cannot
   report the tag fails closed. The `confirmations` values in `src/config/chains.ts` are advisory
   (operator/dashboard expectations); depth is sequencer trust, not finality.
3. **Non-reuse.** One `paymentId`, one settlement, in memory here and in the
   database in production.
4. **The courier's word is never the evidence.** Its artifact only tells the
   validator *where to look*.

## 4. If a bridge is unavoidable, bridge with contracts, not SDKs

For USDC specifically, CCTP is the smallest possible dependency: it is a
Solidity contract pair, so the treasury keeps its hand-written ABI and its own
viem client, and calls `depositForBurn` directly. Nothing new runs in the
treasury process, and the destination-leg check is the same finality check the
validator already performs.

Message-passing protocols (Hyperlane, Axelar, LayerZero, Wormhole) exist to move
*arbitrary* payloads. A treasury needs to move a stablecoin and prove it arrived;
using a general message protocol for that adds an attack surface without adding
capability.

## 5. Same address on every chain

Deterministic deployment is what makes a multi-chain treasury addressable. With
the same salt and the canonical CREATE2 deployer
(`0x4e59b44847b379578588920cA78FbF26c0B4956C`), the escrow lands at one address
everywhere:

```bash
forge script script/Deploy.s.sol --sig "runDeterministic()" \
  --rpc-url "$BASE_RPC_URL" --broadcast
```

The salt is `keccak256("<ContractName>@0.1.0")` (`DeterministicDeployer.salt`),
so it is not something the operator passes on the command line and cannot drift
between runs. `planDeterministic(config)` prints the address before any
transaction is sent; the script refuses with `ProxyMissing` on a chain without
the proxy, and leaves existing code at the predicted address alone.

`ERC8004ReputationRegistry` takes no constructor arguments, so its address is
identical on every chain: `0xb74Ff1f89D9161f4A69fe0D327dF79677B28c049`. The
escrow's init code includes the settlement token and fee recipients, so it is one
address per *configuration*: `0x63C5398aCE33BCd0441AC77D29D9B417566c55Ab` for the
Aevum testnet tUSD8, and a different one when a chain settles in Base USDC. Same
address across chains therefore means the same token address and recipients —
address equality cannot paper over a different settlement asset.

Record the result in `CHAINS[<chain>].escrow` so the engine can address the same
treasury on any chain. Until a chain has an entry, the engine has no escrow
there — absence is explicit rather than assumed.

## 6. Supply-chain posture

Controls in place, with the command that proves each:

| Control | How to verify |
|---|---|
| One runtime dependency in the settlement path — `viem` | `src/payments/onchain-verifier.ts`, `src/config/chains.ts` imports |
| Chain parameters are constants, not remote config | `src/config/chains.ts` — no fetch, no config service |
| Reproducible install from a lockfile that `npm ci` accepts | `npm ci` (verified on Linux: 810 packages, 32 s) |
| SBOM for every release, 770 components | `npm sbom --sbom-format cyclonedx` |
| Registry provenance for installed packages | `npm audit signatures` |
| Advisory ledger with residual risk | [`SECURITY_ADVISORIES.md`](./SECURITY_ADVISORIES.md) |
| Gates run on our own hardware, not a shared runner | `.github/workflows/ci.yml` |

Adding a bridge SDK means giving that table a new row — and the answer to "what
would this dependency be allowed to do to the treasury?" has to be better than
"route a payment".

## 7. What is built versus what is planned

**Built and tested:** the chain registry (Ethereum, Base, Arbitrum, OP Mainnet,
Polygon PoS, QDay Aevum, Sepolia, Base Sepolia), chain-aware payment
verification with token/chain mismatch refusal and per-chain finality, x402
network advertisement derived from the registry, and the deploy script that
already resolves tUSD8 by chain id.

**Planned:** the courier process itself, CCTP `depositForBurn` integration, and
recording deployed escrow addresses per chain. Each needs a funded chain and an
external audit before it can be called production-ready.
