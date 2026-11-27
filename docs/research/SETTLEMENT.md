# SETTLEMENT — chain, rails, escrow, upgrade story

Research date: **2026-11-27**. Every external claim carries a URL and the date the source states or was
retrieved. Claims about our own code were read from the files named, not from READMEs.

Repo files read for this audit:

| File | What it actually does |
|---|---|
| `src/config/chains.ts` | 8-chain registry, `DEFAULT_CHAIN_KEY = 'base'` with a production testnet guard (A2.1), per-token decimals, per-chain `confirmations` |
| `contracts/AbundanceTreasuryEscrow.sol` | 311-line immutable escrow: hardcoded 70/20/10, per-entity caps, dual-control kill switch, payee allowlist |
| `script/Deploy.s.sol` | Deploys with `new` (CREATE). Refuses chains other than 44005/31337 unless `DEPLOY_ALLOW_ANY_CHAIN` |
| `src/payments/onchain-verifier.ts` | Receipt + ERC-20 `Transfer` log matching, depth check, optional 2-RPC cross-check, in-memory `paymentId` set |
| `src/payments/x402-facilitator.ts` | `verify`/`settle`/`supported` shape, V1 field names (`maxAmountRequired`) |
| `src/routes/bank.ts:528–760` | The 402 endpoint: `X-PAYMENT` in, `X-PAYMENT-REQUIRED` / `X-PAYMENT-RECEIPT` out |
| `src/bank/engine.ts:800–900, 1176–1470` | Off-chain escrow lifecycle and 70/20/10 arithmetic; `isPaymentIdUsed` gate |

---

## Premise corrections before the verdicts

Three of the four decisions were described to me in terms the code does not support. Getting these
straight changes what "fix it" means.

1. **There is no CREATE2.** `grep -rn "CREATE2|create2" src contracts script test` returns **zero hits**.
   `script/Deploy.s.sol:89` uses `new AbundanceTreasuryEscrow(...)`, i.e. CREATE with the deployer nonce.
   Addresses therefore differ per chain and per deploy order, and the escrow address in
   `chains.ts:170` is a single one-off QDay deployment. Decision 4 is not "our CREATE2 salt is wrong",
   it is "we have no deterministic address story at all".
2. **tUSD8 is 6 decimals, not 8.** `chains.ts:166` and `src/bank/types.ts` (`tusd8Decimals: 6`) both say 6,
   and the contract docstring says "6 decimals". The name is a leftover. This matters because
   `onchain-verifier.ts:337` builds the expected amount as `BigInt(expectedValueMicro)` and **never reads
   `token.decimals`** — the decimals field in the registry is decorative on the verification path. Add one
   8- or 18-decimal token to the registry and amounts silently compare against the wrong scale.
3. **The custom escrow is not wired into the product.** `grep -rn "AbundanceTreasuryEscrow|ABUNDANCE_ESCROW_ADDRESS"
   --include=*.ts src` returns exactly one hit: a comment in `src/custody/two-of-three.ts:367`. There is no
   viem client, no ABI import, no `writeContract` to this contract anywhere in `src/`. Real escrows in the
   daemon run through `src/bank/engine.ts` in TypeScript; the Solidity contract is a demo island that the
   Foundry tests exercise and the product never calls. That is a legitimate first step, but nothing may
   claim on-chain enforcement of the 70/20/10 rule until a path exists from the daemon to the contract.

---

## Verdicts

| # | Decision | Verdict |
|---|---|---|
| 1 | QDay Aevum (44005) as the default settlement chain | **CHANGE** — Aevum stays a rail; Base/USDC becomes the default |
| 2 | x402-only, V1 wire format, client-broadcast-then-present-txHash | **CHANGE** — x402 V2 + EIP-3009/Permit2, dual-advertise MPP |
| 3 | Bespoke 70/20/10 escrow with payer-controlled disputes | **CHANGE** (semantics + parameterization) and **ADD** (confidentiality, per-entity accounting) |
| 4 | CREATE2 + upgrade model | **CHANGE** (there is no CREATE2) — deterministic deploy, immutable code, published migration |
| — | Chain-aware finality depth as an integer constant | **CHANGE** — use the chain's `finalized` block tag |

---

## 1. Chain: an unknown testnet as the default is the wrong primary target

**Verdict: CHANGE.**

What the code did when this was written (fixed in M2/A2.1): `DEFAULT_CHAIN_KEY = 'qday-aevum'` with `testnet: true`,
`confirmations: 1`, and a single settlement token `tUSD8`. `onchain-verifier.ts` is instantiated with
that default (`line 388`), and `SETTLEMENT_TOKENS.tUSD8` is the first entry. So every default-path
verification and every default 402 challenge targets chain 44005.

What Aevum is, from the operator's own pages: an EVM-compatible L2 built on Polygon's CDK over Abelian,
a PoW quantum-resistant L1, with **mainnet "scheduled for Q1 2027"** (https://qday.io/, retrieved
2026-11-27), chain id 44005 and `rpc-test.qday.info` published as the only endpoint
(https://qday.io/official-links, retrieved 2026-11-27), and — stated plainly by the project —
"tUSD8 has no real value" (https://qday.io/news/stablecoin-payments, retrieved 2026-11-27).

That last sentence is the whole problem. A treasury product whose default settlement asset has no value
cannot be piloted with a customer's money, and cannot be the rail a procurement or audit process signs
off on. It is a fine *development* target; it is not a *settlement* default.

### Where machine-to-machine stablecoin money actually is

- **Base carries the dollars.** 402radar, updated 2026-11-27, attributes 30-day x402 settlement of
  $131,901 to Base and $8,447 to Solana — **94% of dollars on Base**, over 3.1M Base payments
  (https://402radar.io/stats). Agent GDP's "organic" screen (excluding closed-loop self-dealing) puts
  Base at **73% of organic volume** across six chains, with $295,479 organic and $502,586 total on-chain
  in 30 days (https://agentgdp.io/chains), and the 21Shares Dune tracker puts cumulative transaction
  share at Base 56%, Solana 31%, Polygon 12% (https://dune.com/21sharesresearch/agentic-economy-on-chain-tracker-erc-8004-agent-payments,
  retrieved 2026-11-27). Treat the absolute numbers as contested — Bitquery claims $2.6B/month across
  five chains (https://bitquery.io/investigations/x402-ai-agent-payments-audit) which is two to three
  orders of magnitude above the organic screens. **Inferred:** the gap is wash/closed-loop flow, and the
  honest conclusion is that *organic* agent payments are a low-hundreds-of-thousands-per-month market
  concentrated on Base, not a billions market. Both facts matter: Base is where counterparties are, and
  the revenue on the table today is small enough that a chain nobody else uses costs you all of it.
- **Facilitators define reachability, and they list Base, Polygon, Arbitrum, Monad, World, Solana.**
  Coinbase's CDP facilitator `/supported` covers those mainnets with `exact`, `upto` and
  `batch-settlement`, and has processed >100M transactions and $28M (https://docs.cdp.coinbase.com/x402/seller/facilitator,
  retrieved 2026-11-27; network list confirmed by https://docs.cdp.coinbase.com/x402/network-support and
  cross-checked at https://xenarch.com/x402-facilitators). No facilitator lists chain 44005.
- **Stripe's own x402 path settles on Base through CDP.** "x402 mainnet payments settle through the
  Coinbase Developer Platform (CDP) facilitator… create a crypto deposit address… `-d network=base`"
  (https://docs.stripe.com/payments/machine/x402, retrieved 2026-11-27). Stripe also tells sellers to add
  MPP if they want cards alongside stablecoins, same page.
- **The dedicated payment chains are now real.** Tempo (Stripe/Paradigm) launched mainnet 2026-03-18 with
  fees "typically less than USD 0.001", native privacy and account-level controls
  (https://www.coindesk.com/tech/2026/03/18/stripe-led-payments-blockchain-tempo-goes-live-with-protocol-for-ai-agents;
  https://docs.stripe.com/stablecoins/ecosystem/tempo), and shipped the T13 upgrade on mainnet
  2026-11-03 (https://tempo.com/developers/docs/protocol/upgrades/t13). Circle's Arc launched mainnet
  2026-09-16 with **gas paid in USDC**, sub-second deterministic finality, opt-in confidential transfers
  (still "in development for network-wide release"), and post-quantum signature support
  (https://www.circle.com/pressroom/circle-launches-arc-mainnet-an-economic-operating-system-for-the-internet).
  Note the second-order point: Arc shipping USDC-as-gas and Tempo shipping stablecoin fee tokens means
  "users must hold a volatile gas token" is now a competitive defect, and Aevum's tQDAY faucet model is
  the same defect with no market behind it.

### Cost of being wrong

- **This build.** A customer's buyer agent receives our 402 with `network` resolving to Aevum. It holds
  USDC on Base. No facilitator, no wallet default, no onramp gets it tQDAY, and tUSD8 is worthless. The
  integration fails on the *first* paid call, and the demo only works because we mint the counterparty
  ourselves. Every "settled" number in the product is play money, which is disqualifying in security
  review and procurement, both of which will read `testnet: true` on the default chain.
- **Next build.** Flipping the default is not a config change: the escrow and ERC-8004 registry are
  deployed once at fixed addresses on 44005 (`chains.ts:170–171`), every payee allowlist is per-entity
  per-contract state, and the reputation registry's history lives there. Moving is a re-deploy plus a
  state-migration script plus a re-audit of the migration. Doing it now costs a day. Doing it after an
  enterprise pilot costs a migration project.

### What to do instead

1. Set `DEFAULT_CHAIN_KEY = 'base'` and make `getChain` refuse a `testnet: true` chain whenever
   `NODE_ENV=production` (or an explicit `ALLOW_TESTNET_SETTLEMENT` is unset). Right now nothing stops a
   production process from settling on Sepolia or Aevum.
2. Keep Aevum as a first-class **additional** rail — it is our own chain and the post-quantum migration
   story is a genuine differentiator, but it should be advertised as a second `accepts` entry, never the
   default. `qday-aevum` already works as a registry entry; that is the codebase's best idea here and it
   survives unchanged.
3. Add USDC on Base as the primary token and treat tUSD8 as the test asset it is.
4. Stop encoding finality as a block count (see below).

### Finality: the integer `confirmations` field is not a finality guarantee

`chains.ts` sets Base 10, Arbitrum 1, OP 1, Polygon 128, Ethereum 12. On 2026-11-05 Base's `finalized`
block was ~4,458 blocks behind `latest` — about 15 minutes at Base's block time
(https://www.dwellir.com/blog/exchange-deposit-detection-across-chains). Ten Base blocks is a few
seconds: pure sequencer trust. One Arbitrum or OP block is the same. Both chains publish the real
answer as block tags — Arbitrum's `safe`/`finalized` are inherited from the parent chain
(https://docs.arbitrum.io/how-arbitrum-works/reference/finality-and-reorgs), and OP Stack hard finality
means the batch is on Ethereum and that Ethereum block is finalized
(https://docs.optimism.io/op-stack/transactions/transaction-finality).

**CHANGE:** replace the depth comparison in `onchain-verifier.ts:274–290` with
`client.getBlock({ blockTag: 'finalized' })` and require `receipt.blockNumber <= finalized.number`,
keeping the integer only as a floor for chains without a `finalized` tag. A treasury that treats ten
Base blocks as settled is one sequencer restart away from paying out on a reorged transfer, and an
auditor will find that line in ten minutes.

---

## 2. Payment protocol: right bet on x402, wrong generation of it, and one missing counterparty class

**Verdict: CHANGE (wire format and settlement flow), ADD (MPP dual-advertisement, AP2 mandates as the
authorization artifact).**

### What we implement

`src/routes/bank.ts` emits `X-PAYMENT-REQUIRED` with a JSON body, reads `X-PAYMENT`, returns
`X-PAYMENT-RECEIPT`, and describes the price as `maxAmountRequired` (`x402-facilitator.ts:30`,
`bank.ts:721`). `x402-facilitator.ts` then calls the settlement "the canonical Coinbase x402 interface",
and the flow is: **the client broadcasts an ERC-20 transfer itself, then hands us a `txHash`**, which
`OnchainPaymentVerifier` matches against the expected `from`/`to`/`value` in the receipt logs.

That is **x402 V1**. V2 shipped 2025-12-11 (https://x402.org/x402-v2-launch/) and the migration is
mechanical but total: `X-PAYMENT` → `PAYMENT-SIGNATURE`, `X-PAYMENT-RESPONSE` → `PAYMENT-RESPONSE`,
`maxAmountRequired` → `amount`, friendly network names → CAIP-2, `x402Version: 2`, and payment data
moves into base64 headers (https://docs.x402.org/guides/migration-v1-to-v2,
https://docs.x402.org/core-concepts/http-402). The protocol is now governed by the x402 Foundation
under the Linux Foundation, operational 2026-07-14 with 40 members including Adyen, AWS, American
Express, Circle, Cloudflare, Coinbase, Fiserv, Google, Mastercard, Shopify, Solana Foundation, Stellar
and Visa (https://www.linuxfoundation.org/press/linux-foundation-announces-operational-launch-of-x402-foundation-to-standardize-internet-native-payments-for-ai-agents-and-applications).
It is not an obscure bet that might die; it is the default, and we are speaking its previous dialect.

The deeper problem is the settlement flow, not the header names. V2 `exact` on EVM is a **signed
authorization**: EIP-3009 `transferWithAuthorization` where the token supports it, otherwise Permit2
through a deployed proxy, with the **facilitator submitting the transaction and sponsoring gas**
(https://docs.x402.org/core-concepts/network-and-token-support). We require the opposite — the payer must
broadcast and pay gas, and we verify after the fact. Consequences, in order of severity:

- **Incompatible with the facilitator economy we claim to join.** CDP, Circle Gateway, Stripe's x402
  deposit-address flow and `mppx` all produce signatures, not pre-broadcast hashes. `x402.org/facilitator`
  never sees our payload shape.
- **No compliance screening on the payer.** CDP's facilitator runs "OFAC and Know Your Transaction (KYT)
  checks [that] identify and decline payments involving sanctioned or high-risk addresses"
  (https://docs.cdp.coinbase.com/x402/seller/facilitator). Our verifier matches logs and stops. There is
  no address screening anywhere in `src/payments/*` or the x402 route (grep for sanction/OFAC/chainalysis
  in those paths: nothing). For a treasury whose selling point is compliance, we would be the one
  facilitator in the market that does not screen.
- **Sub-cent settlement is impossible.** Payer-pays-gas means each micro-payment carries a transaction
  cost on the buyer. That is exactly what the market moved away from: Circle Gateway nanopayments settle
  batched, gas-free, down to $0.000001, with x402 compatibility and off-chain EOA authorizations
  (https://developers.circle.com/gateway-nanopayments, retrieved 2026-11-27), and x402 now has a
  `batch-settlement` scheme with onchain escrow and off-chain cumulative vouchers
  (https://docs.x402.org/schemes/batch-settlement). Circle's limitation is worth noting for our account
  model: **Gateway nanopayments and x402 batch settlement require EOA signatures and do not support
  ERC-1271** — so an ERC-4337 smart-account treasury (which `src/account-abstraction/` implies we are)
  cannot use the cheapest rail without an EOA surface.
- **`upto`, sessions and discovery are unreachable.** Dynamic pricing, `upto`, wallet-based sessions
  (SIWx), and the Bazaar discovery catalog are V2-only (https://x402.org/x402-v2-launch/,
  https://docs.x402.org/extensions/bazaar). A V2-only client will not parse our V1 challenge at all; the
  reference SDKs keep backward compatibility with V1 *servers*, which is best-effort interop, not a
  promise that the ecosystem's new capabilities work against us.

### Two concrete blockers to check this week

1. **Does tUSD8 implement EIP-3009?** Nothing in the repo says. If it does not, V2 `exact` on Aevum needs
   Permit2 plus the `x402ExactPermit2Proxy` deployment, or the scheme cannot run there at all. This is a
   one-call RPC check (`transferWithAuthorization` on the token) and it gates the whole V2 migration.
2. **`paymentId` non-reuse is in-memory only.** `onchain-verifier.ts:119` is a `Set`, described in a
   comment as "Backed by PostgreSQL idempotency keys in production" — it is not: the only consumer is
   `engine.ts:802`, which reads the same set. A daemon restart between verify and serve re-opens every
   paymentId. Fails invariants #7 at audit, and it is a ten-line fix (unique index + `INSERT … ON
   CONFLICT DO NOTHING` as the gate).

### The protocol landscape, and whether x402-only strands counterparties

Filtered to what is actually live as of 2026-11-27:

| Protocol | What layer it is | Status (verified) |
|---|---|---|
| **x402 V2** | settlement handshake over HTTP 402 | Live, LF-governed since 2026-07-14, ~199M lifetime transactions as of 2026-11-12 (https://agenteconomy.to/x402 via https://www.taskade.com/blog/x402-protocol-explained) |
| **MPP** (Tempo + Stripe) | settlement handshake over HTTP auth headers, method-per-rail | Live; production methods: Tempo, Stripe, **Card (Visa)**, Lightning; available: EVM, Solana, XRPL, Stellar, Monad, NEAR Intents (https://mpp.dev/payment-methods, last updated 2026-11-19) |
| **AP2** | authorization evidence (signed Mandates/VDCs) *inside* a commerce protocol | Donated to FIDO Alliance 2026-04-28 with v0.2 adding human-not-present mandates (https://blog.google/products-and-platforms/platforms/google-pay/agent-payments-protocol-fido-alliance/, https://fidoalliance.org/google-donates-agent-payments-protocol-to-fido-alliance/); Gemini "now uses" AP2 on Visa/Mastercard tokens from 2026-11-17, no named volume (https://blog.starpointllp.com/2026/11/google-ap2-assessment/) |
| **ACP** (OpenAI/Stripe/Meta) | merchant checkout | Apache-2.0, still **beta**, no foundation donation (https://www.agenticcommerce.dev/, https://github.com/agentic-commerce-protocol/agentic-commerce-protocol); OpenAI retreated from native Instant Checkout in March 2026 toward retailer-run checkout inside ChatGPT (https://cmr.berkeley.edu/2026/11/the-discovery-to-transaction-layer-what-retailers-must-protect-in-ai-commerce/) |
| **UCP** (Google) | discovery→checkout, hosts AP2 | Live in AI Mode/Gemini; release v2026-08-25 (https://developers.google.com/merchant/ucp, http://ucp.dev/documentation/announcements/) |
| **Visa TAP / Mastercard Agent Pay** | agent identity + tokenized card credential, under checkout protocols | Visa Agentic Ready expanded 2026-11-17 to 175+ issuers in 45 markets (https://corporate.visa.com/content/VISA/visacorporate/global/en/home/sites/visa-perspectives/newsroom/visa-agentic-ready-expansion.html); first live buyer/supplier agent invoice pilot with BILL/Billtrust 2026-10-20 (https://usa.visa.com/about-visa/newsroom/press-releases.releaseId.22856.html); Mastercard in regional pilots plus early live use (https://atlas.merces.ai/p/mastercard-agent-pay/, retrieved 2026-11-21); Visa+Mastercard+Ant publishing a Know-Your-Agent interop framework (https://www.reuters.com/technology/payment-firms-visa-mastercard-ant-international-team-up-ai-agent-trust-framework-2026-09-10/) |

How they fit together, which is the part our framing misses: **AP2 is not a competitor to x402, it is the
signed-intent layer that rides inside UCP/ACP and explicitly treats stablecoin rails as first-class**
(https://c9group.dev/en/articles/acp-ucp-ap2-agentic-commerce-protocols-compared — "operates as a security
feature within a Commerce Protocol", designed to be compatible with UCP). Visa's TAP became an MPP payment
method — "Visa CLI … pairs MPP with Visa's Trusted Agent Protocol" (https://tempo.com/blog/visa-cli-brings-verified-agents-to-mpp-with-trusted-agent-protocol/).
And MPP's EVM method runs **x402 exact flows inline on the same route**, so one endpoint can answer both
(https://mpp.dev/payment-methods/evm; the dual-challenge pattern is documented at
https://tempo.com/learn/mpp-vs-x402/).

So yes — x402-only leaves a class of counterparties unreachable, but not the class we might fear. We lose
**(a)** buyers whose stack is MPP-only (every card-funded agent, i.e. the Visa CLI / Stripe customer base)
and **(b)** enterprise buyers who need a signed mandate as evidence of authorization. We do *not* need AP2
or ACP to be a machine-to-machine payee; ACP is merchant checkout and AP2 is the artifact inside it.

**CHANGE:** migrate the 402 endpoint to V2 (`PAYMENT-REQUIRED`/`PAYMENT-SIGNATURE`/`PAYMENT-RESPONSE`,
base64, `amount`, CAIP-2), accept an EIP-3009 authorization and broadcast it ourselves (or delegate to a
facilitator and keep our on-chain check as second-source verification — which is what `receipt-crosscheck.ts`
already does well), and keep our verifier as the independent confirmation rather than the settlement
mechanism. **ADD:** one route that returns both an MPP challenge (`WWW-Authenticate: Payment`) and an x402
challenge — `mppx` implements this in a wrapper, so it is a dependency and a config, not a rewrite.

**ADD (audit-relevant):** store a signed authorization artifact per payment. Our audit trail today is a
receipt log match plus a compliance event; there is no cryptographic proof that the entity's sponsor
authorized *this* payment at *this* amount. AP2's Payment Mandate (an SD-JWT VDC binding user instruction
to checkout) is the market's answer to that and is the artifact an enterprise auditor will ask for
(https://safeguard.sh/resources/blog/agent-payments-protocol-ap2-explained-mandates-verifiable-credentials-and-risks).
We can emit the same shape without adopting the whole protocol.

**Cost of being wrong.** This build: the "any x402 client can settle against an Abundance resource"
claim in `x402-facilitator.ts` is false in Nov 2026 — V2 clients send no `X-PAYMENT`, so the endpoint
either 402s forever or works only for a client we wrote. Also, our test suite pins V1
(`src/bank/engine.test.ts:98–143` asserts `X-PAYMENT`), so the tests will keep passing while interop rots.
Next build: the authorization, idempotency and settlement-ordering assumptions are baked into
`engine.ts`'s transaction lifecycle; adding `upto`/sessions later means reworking the challenge model, and
each rail added later (Gateway, MPP card method) wants a different payer identity than "an address that
sent a tx".

---

## 3. Escrow: bespoke is defensible, this bespoke is not

**Verdict: CHANGE the semantics and parameterization. ADD confidentiality and per-entity accounting. Do
not buy a streaming protocol to replace it.**

### What the contract actually does, and the three things that will fail review

`AbundanceTreasuryEscrow.sol` is immutable, non-upgradeable, single-token, with `WORKER_BPS = 7000`,
`PROTOCOL_BPS = 2000`, `TREASURY_BPS = 1000` as constants, per-entity `perTxCap`/`dailyCap`, a sponsor+
manager dual-control kill switch (correctly implemented, including the 1-day pending window and the
distinct-approver rule — that part is genuinely good and is the repo's strongest invariant on-chain), and
a job state machine `NONE → LOCKED → SETTLED | DISPUTED → REFUNDED`.

Three defects I'd expect to be top findings in any audit:

1. **A dispute makes the worker unpayable, and the payer can trigger it and then self-refund.**
   `raiseDispute` (`:286`) is callable by payer or worker and sets `DISPUTED`. `refundEscrow` (`:294`)
   allows `DISPUTED` with `msg.sender == job.payer || sponsoringMember`. But `settleTaskEscrow` requires
   `status == LOCKED` (`:263`). So: payer locks funds, worker delivers, payer calls `raiseDispute` then
   `refundEscrow` and keeps both the money and the work. There is no adjudication path, no bond, no
   window, and the test `testDisputedEscrowCanOnlyRefundOnce` blesses the shape instead of catching it.
   ERC-8183 gets this right by design: the **evaluator** alone decides once work is `Submitted`, and the
   evaluator can be the client only when both sides agreed to that at creation
   (https://github.com/ethereum/ERCs/blob/master/ERCS/erc-8183.md, Draft, created 2026-02-25).
2. **Funds can be frozen forever.** Settlement needs payer, manager or sponsor; refund after the deadline
   needs payer or sponsor. If the sponsoring member's key is lost and the manager is a different address,
   the manager can settle but the deadline path has no permissionless escape. ERC-8183's
   `claimRefund` is callable by **anyone** after `expiredAt` for exactly this reason.
3. **No per-entity accounting.** All entities' funds sit in one balance. `dailySpent` is tracked per
   entity, and the transfers are per job, so the happy path conserves value — but the contract cannot
   prove `sum(entity obligations) == balance`, and any bug in one job's accounting drains another
   entity's money. In a multi-tenant treasury that is a solvency question, not a bug.

Two smaller ones: `incorporateEntity` is permissionless with an arbitrary `entityId` and no signature
linking it to the off-chain entity record (anyone can squat an id); and the three split constants make the
split a protocol property instead of a commercial term, so an enterprise that negotiates 85/10/5 gets a
different contract at a different address — which breaks every integration that allowlisted the escrow.

### Compare, honestly

| Option | Fits our need? | Evidence |
|---|---|---|
| **ERC-8183 job escrow** | Yes for the lifecycle. Minimal: client funds, provider submits, evaluator attests, expiry refunds. Composable with ERC-8004 reputation (which we already deploy). Explicitly v0.1 "dispute-free" — evaluator's call is final | https://github.com/ethereum/ERCs/blob/master/ERCS/erc-8183.md |
| **x402 `batch-settlement`** | Yes for high-frequency, not for job escrow. Buyer deposits into onchain escrow, signs cumulative vouchers, seller redeems in batches | https://docs.x402.org/schemes/batch-settlement |
| **0xSplits v2** | Only the 70/20/10 distribution primitive. No escrow, no dispute, no caps. Audited (obront, Feb 2024), non-upgradeable, zero fees, 13+ chains; there is now a CLI **with an MCP server**, which matters for agent integration | https://splits.org/protocol/help/audit-reports/, https://github.com/0xSplits/splits-cli |
| **Sablier Lockup v4 / Flow v3** | Time-based streaming only. **Do not build on it:** Sablier Labs entered maintenance mode 2026-07-13, serving users to June 2028 — the contracts are immortal and permissionless, but there is no vendor behind new features | https://blog.sablier.com/sablier-labs-is-entering-maintenance-mode (2026-07-13); audits: Cantina 2026-03-18, Cyfrin 2026-03-25 |
| **Superfluid** | Continuous per-second flows. Wrong model for milestone escrow; also thin and drifting — $5.31M TVL, and a co-founder announced in Oct 2026 that he is leaving crypto | https://dappsatlas.com/dapp/superfluid (2026-11-04), https://forum.superfluid.org/t/superfluid-update/1770 (2026-10-07) |
| **Juicebox v4/v5** | Fundraising treasury with revnets. Different problem | https://docs.juicebox.money/dev/ |
| **Safe + Zodiac Roles** | The enterprise "standard", and the cautionary tale: on 2026-11-16 a Safe lost ~$6.45M through a Zodiac Roles module — one compromised role key moved funds with **no owner signatures** | https://thedefiant.io/news/hacks/safe-wallet-drained-of-6-4-million-via-roles-module, https://unchainedcrypto.com/hacker-drains-6-4-million-from-a-multisig-through-permissions-its-owners-set/ |

That last row is the argument for our own contract. A module that can move funds without the owners is a
hole in exactly the invariant we sell (dual control). Our kill switch requires two distinct approvers
inside the contract; putting the treasury behind a Safe module would reintroduce the single-key path we
designed out. **Keep the bespoke core. Fix the state machine.**

### Confidentiality

Amounts are public on every rail we support. The market already has answers: Zama's FHE protocol is in
production on Ethereum mainnet since December 2025 with ERC-7984 confidential fungible tokens
(https://www.taurushq.com/blog/tokenization-privacy-solutions-an-institutional-review/,
https://blockeden.xyz/blog/2026/03/14/zama-fhe-1b-unicorn-gsr-confidential-otc-trade-ethereum-institutional-privacy/),
Aztec is a live private L2, and Circle's Arc ships opt-in confidential transfers with view keys —
explicitly "in development for network-wide release" as of the 2026-09-16 launch
(https://www.circle.com/pressroom/circle-launches-arc-mainnet-an-economic-operating-system-for-the-internet).
**ADD**, not build: a `confidential` flag on the token config and an adapter seam, so a robotics customer
paying supplier invoices does not have its margins published. Building FHE now would be gold-plating.

### Cost of being wrong

This build: a customer's first dispute simulation ends with the worker unpaid and the funds returned to
the payer, which reads as theft in a demo and is unfixable by argument once someone finds it. Also, hardcoded
splits mean the first enterprise that negotiates different terms needs a new deployment, i.e. a new address
to allowlist in their ERP. Next build: 70/20/10 is implemented **twice** — Solidity constants and
`engine.ts:46` "exact 70/20/10 split in micro-tUSD8" with its own conservation test — so parameterizing one
without the other creates a divergence where on-chain and off-chain ledgers disagree, and the audit story
("the rules are a program") becomes a story about which program.

---

## 4. Upgradeability, determinism, account model

**Verdict: CHANGE (build the deterministic deploy you think you have) — and keep immutability, but
publish the migration.**

### Accepted patterns in late 2026

- Upgradeable default for new EVM projects is a **UUPS** proxy over OpenZeppelin, with the upgrade gated
  by a multisig and a timelock (https://23stud.io/blog/upgradeable-smart-contracts-proxy-patterns); ERC-1967
  storage slots are the invariant, and proxy/upgradeability bugs now have their own OWASP entry —
  **SC10:2026**, covering hijacked proxy admin, re-initialization, and storage-layout drift
  (https://owasp.github.io/www-project-smart-contract-top-10/2026/en/src/SC10-proxy-and-upgradeability-vulnerabilities.html).
  Auditors expect: `_authorizeUpgrade` guarded, initializer locked, storage gaps, and an upgrade
  compatibility check in CI.
- The **immutable + migration** pattern is equally accepted and is the right one when the upgrade authority
  would contradict the product's promise. Sablier's governance page states the posture plainly and treats
  it as a feature: distribution logic non-upgradeable, admin cannot tamper, no escape hatch
  (https://docs.sablier.com/concepts/governance). For a treasury whose entire pitch is "no operator can
  rewrite the rules", a UUPS proxy behind a 2-of-3 is a **contradiction**: whoever holds `_authorizeUpgrade`
  can raise the caps.
- **Deterministic addresses across chains** are the enterprise expectation for allowlisting: deploy via a
  deterministic deployer with a salt (e.g. `pcaversaccio/create2deployer`, MIT, 306★, as already noted in
  `docs/CROSSCHAIN.md`) so `treasury.mycorp.eth` is one address on every chain. We have none of this.

### What we should ship

1. **CREATE2 for real.** A small Foundry script using a canonical deterministic deployer, with the salt
   derived from a versioned label (`keccak256("AbundanceTreasuryEscrow.v1")`) so the address is reproducible
   from the repo and identical on every chain. This is a ~40-line change and it is what makes the 8-chain
   registry meaningful: right now each chain would get a different address, which defeats the purpose of a
   registry.
2. **Immutable implementation, versioned by address, with a published migration.** Keep
   `AbundanceTreasuryEscrow` non-upgradeable — that is consistent with the kill-switch invariant and it is
   what auditors like. Then the obligation is the *other* half of the pattern, which we have not built:
   a `withdrawEntity` / `drainTo(entityId, successor)` path gated by sponsor+manager, plus a written
   migration runbook (freeze → export allowlist and live jobs → deploy v2 → replay → re-point registry
   entry). Without it, "immutable" means "unfixable", and the dispute bug above can only be fixed by
   abandoning escrowed funds.
3. **Say it in the docs and in the tests.** `docs/DEPLOYED_TESTNET.md` and the README should state
   "non-upgradeable by design, vN at 0x…, migration procedure at …". An auditor's first question on a
   money contract is "what happens when you find a bug", and the answer must not be improvised.
4. **Account model note.** Circle Gateway and x402 batch settlement require **EOA signatures and do not
   support ERC-1271** (https://developers.circle.com/gateway-nanopayments). Since we run ERC-4337 session
   keys (`src/account-abstraction/`), we need a documented EOA "settlement key" per entity for the cheap
   rails, or we accept per-payment settlement on the smart account and lose sub-cent economics. Decide
   this now; it determines how the treasury signs.

### Cost of being wrong

This build: without CREATE2 every chain gets a different escrow address, so a customer's ERP allowlist, our
own `chains.ts` "escrow" field, and the ERC-8004 registry all diverge per chain — and the 8-chain registry
advertises a portability we cannot deliver. With no migration path, finding a bug in an immutable contract
means abandoned escrow. Next build: a proxy introduced later forces re-auditing storage layout and every
integration; a CREATE2 salt introduced later changes every address anyway, i.e. the cost is paid twice.

---

## Ordered next actions

1. Flip `DEFAULT_CHAIN_KEY` to Base, add a production guard against `testnet: true`, and stop treating
   tUSD8 as the settlement asset in default paths. (Half a day; unblocks every real counterparty.)
2. Check whether tUSD8 supports EIP-3009. If not, x402 V2 on Aevum needs Permit2 — or V2 there is
   impossible and Aevum must be documented as devnet-only. (One RPC call.)
3. Move finality to `blockTag: 'finalized'`; drop the misleading integer depths for Base/Arbitrum/OP.
4. Fix the escrow: evaluator-only settlement on submitted work, permissionless refund after expiry,
   per-entity accounting, split as a parameter. Re-derive the off-chain `engine.ts` split from the same
   config so the two cannot disagree.
5. Migrate the 402 endpoint to V2 wire format with EIP-3009 signatures; make `paymentId` non-reuse a
   database constraint, not a `Set`.
6. Add `mppx`'s dual-challenge wrapper to the same route so card-funded agents can pay us.
7. Replace `new` with a salted CREATE2 deploy, publish the escrow address derivation, and write the
   migration runbook.

## Open questions I could not settle from public sources

- The real split of *organic* x402 volume. 402radar, Agent GDP and Bitquery differ by two orders of
  magnitude; the trackers disagree on methodology and none publishes a complete audit trail. Flagged as
  contested rather than resolved, because a number in a deck that a customer can't reproduce is worse than
  no number.
- Whether QDay mainnet lands in Q1 2027. The only source is QDay's own roadmap page; there is no
  independent confirmation, and the parity between `qday.io/news/*` and this repo's docs suggests the
  roadmap and the product are the same team, so it is not independent evidence.
- Aevum's actual sequencer/finality guarantees. The CDK + "pessimistic proof" description
  (https://qday.io/news/aevum-testnet-getting-started) does not state an L1-anchoring time, so
  `confirmations: 1` there is unverified either way.
