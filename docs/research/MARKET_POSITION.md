# Market Position: protocol convergence, standards we must speak, and whether the thesis survives 2026–2027

**Date:** 2026-11-27
**Cluster:** market position / protocol convergence
**Branch audited:** `main`, release 0.2.0 (`docs/RELEASE_0.2.0.md`, `STATUS_AND_REMAINING.md` re-read at 2026-11-27)
**Reader:** whoever owns positioning and the enterprise deal. If you only read one section, read §5 and the closing paragraph.

---

## 0. What the code actually does (grounding, so nothing below rests on the README)

Everything in this document is judged against these facts, which I read out of the tree rather than out of its docs.

| Claim in the repo | What the code does | Where |
|---|---|---|
| "ERC-8004 payee trust, min score 70" | A bespoke contract with a bespoke ABI: `reputationOf(bytes32) → (uint256,uint256)`, `updateReputation`, `isTrusted`, `minTrustThreshold`, admin- or sponsor-updatable 0–100 scalar | `contracts/ERC8004ReputationRegistry.sol:13-17` (interface), `:36`/`:58` (admin), `:89` (only admin may seed a score), `:107` (update) |
| Read side of the same | A `viem` client for that bespoke ABI, instantiated with `0x000…000` as the registry address — and **never imported anywhere**; `grep -rn "erc8004ReputationClient\|ERC8004ReputationClient"` over `src` and `tests` returns nothing outside the file itself | `src/erc8004/client.ts`, last statement |
| Trust gate actually enforced | `evaluateOutboundPolicy(entity, amount, payee, payeeReputation = 90)`. The x402 path passes `challenge.payeeReputation`, which is copied from `listing.erc8004Trust` — a seed-data constant (98, 95, 99, 93, 97, 96). No line of code reads a score from a chain. Callers that omit it get 90, which also passes ≥70 | `src/bank/engine.ts:641-685`, `:765-769`, seed literals `:259,274,289,304,319,334` |
| Agent identity | String literals `'ERC8004-#1042'` in seed data; the payee checksum hashes address + that string + chain id | `src/bank/engine.ts:191,205,219,233,57-62` |
| x402 | v1 dialect: challenge in `X-PAYMENT-REQUIRED`, proof in `X-PAYMENT`, receipt in `X-PAYMENT-RECEIPT`, `protocol: 'x402-aevum/1.0'`, `maxAmountRequired` | `src/routes/bank.ts:535-542,721,751`; `src/payments/x402-facilitator.ts:30` |
| Facilitator | Local on-chain ERC-20 receipt check by default; remote `/verify` path exists but is optional and off | `src/payments/x402-facilitator.ts:9-60` |
| Escrow job lifecycle | `lockTaskEscrow`, `settleTaskEscrow(jobId, outputCommitment)`, `raiseDispute`, `refundEscrow` — commit-reveal release, no evaluator role | `contracts/AbundanceTreasuryEscrow.sol:230-294` |
| MCP surface | Six stdio tools (`get_state`, `get_entity`, `list_listings`, `create_escrow`, `propose_kill_switch`, `list_proposals`), no HTTP transport, no auth, no paid-tool binding | `src/mcp/server.ts:76-245` |
| Enterprise identity | WebAuthn is a SHA-256 comparison, OIDC skips JWKS verification, neither is routed | `src/identity/service.ts`, `docs/RELEASE_0.2.0.md:95-96` |
| Custody | 2-of-3 approval is application logic; Lit threshold signing is simulated | `src/mpc/lit-client.ts`, `RELEASE_0.2.0.md:94` |

Two consequences before any market argument: **the reputation check cannot fail in the current build**, and **the x402 surface is not the 2026 x402**. Both are cheap to fix and both are currently load-bearing in the pitch. That is the worst combination.

### Verified vs inferred

- **Verified by primary source** (spec text, contract source, vendor docs, regulator text): every ABI, header name, spec requirement, launch date and regulatory date cited below carries a URL and a date.
- **Inferred** (stated as such): what a buyer will do at a specific deal stage, and the competitive response of Coinbase/Circle to a self-hosted product. I have no customer interviews; I flag those passages with *inference*.

---

## 1. Agent identity and trust standards

### 1.1 ERC-8004 is live, is the market default, and we do not speak it — CHANGE

**Status, verified.** ERC-8004 "Trustless Agents" is still technically a **Draft** ERC (created 2025-08-13, authors De Rossi/MetaMask, Crapis/EF, Ellis/Google, Reppel/Coinbase) — <https://eips.ethereum.org/EIPS/eip-8004>. It nevertheless went live on Ethereum mainnet on **2026-01-28** as singleton per-chain deployments, with the Validation Registry explicitly *not* on mainnet at launch — <https://www.8004.org/blog/welcome-to-8004> (2026-01-28).

**Adoption, verified.** 2,365,879 agents registered across 24 chains as of 2026-11-27, Base leading with 1,231,388 — <https://agenteconomy.to/stats/erc-8004-agents> (2026-11-27). The Ethereum Reputation Registry singleton is at `0x8004baa17c55a88189ae136b182e5fda19de9b63` — <https://erc-8004.quicknode.com/networks/ethereum-mainnet>.

**What the standard actually specifies** (all from the ERC text above):
- Identity = **ERC-721 with URIStorage**; `agentId` *is* the `tokenId`; `agentURI` resolves a registration file whose `services[]` array names the MCP endpoint, A2A card, `x402Support: true`, and `registrations[]` with `{agentId, agentRegistry: "eip155:<chainId>:<registry>"}`.
- Reputation = **client-signed feedback records** (`int128 value`, `valueDecimals`, `tag1`/`tag2`, `endpoint`, off-chain feedback URI + hash), aggregated via `getSummary(agentId, clientAddresses, tag1, tag2)`. Scoring is explicitly *both* on-chain for composability and off-chain for real algorithms.
- Validation = generic hooks for independent validators (stake-secured re-execution, zkML, TEE oracles).

**Our contract is not that.** `ERC8004ReputationRegistry.sol` names itself ERC-8004 but exposes `reputationOf`/`tokenIdOf`/`updateReputation`/`isTrusted` — functions that appear nowhere in the ERC. No ERC-721, no `agentURI`, no `giveFeedback`, no `getSummary`, no ERC-165 interface id. A canonical ERC-8004 client pointed at our address gets a revert, and a canonical agent cannot be discovered by us at all. There is no partial credit here: on 2026-11-27 the words "integrates with ERC-8004" in `src/erc8004/client.ts:1-10` are false.

Worse, the *design* we implemented is the one the empirical literature finds unusable. Xiong et al., *Can Trustless Agents Be Trusted?* (v3, 2026-10-18) — <https://arxiv.org/html/2606.26028> — measured the live registries and found: only **3% / 4% / 15%** of registrations on Ethereum/BSC/Base expose a valid registration file with a live endpoint; **73.5% / 59.2% / 90.6%** of reviewers show coordinated Sybil behaviour; after removing Sybil feedback, **86.8% of rated Base agents have no valid feedback left**; and fabricating or destroying a reputation costs a median of **$0.055 / $0.0042 / $0.0027**. A single admin-set 0–100 integer is not better than that — it is the same assertion with fewer witnesses, plus a privileged updater we would have to defend to an auditor.

**Verdict: CHANGE.** Two distinct moves.

1. **Identity: adopt the real registry, delete our own.** Register each treasury-governed agent as an ERC-721 on the canonical Identity Registry and host a registration file with `services: [{name:"MCP", endpoint: …}, {name:"web", …}]`, `x402Support: true`, and `supportedTrust: ["reputation","tee-attestation"]`. Use `{agentRegistry}:{agentId}` as the durable identifier everywhere the seed data currently writes `'ERC8004-#1042'`. This replaces a string literal with a resolvable object for roughly a day of work.
2. **Reputation: stop selling a score; sell the evidence.** ERC-8004's own reputation registry is empirically hollow, and ours is unreadable and unenforceable. The durable answer for a treasury is what we can already enforce from our own ledger: settlement history with that payee, count and value of completed jobs, dispute/refund rate, allowlist status, and the on-chain balances. Read `getSummary()` if a counterparty publishes feedback, use it as *one* signal, and never gate funds on a scalar we (or anyone) can mint for $0.005. Repoint `erc8004ReputationClient` at the canonical registry, or delete it.

**Cost of being wrong, this build.** The first serious technical diligence call asks for the agent's 8004 id and resolves nothing. Our own demo (`mkt-bay-12`) prints "ERC-8004 Payee Trust 98/100" for an address whose score exists only as a literal in `src/bank/engine.ts` — the reader who tries to verify it finds `src/erc8004/client.ts` bound to `address(0)` and imported by nothing. A security reviewer reads that as fabricated evidence, and fabricated evidence retroactively devalues the parts of the build that are real (the escrow caps, the dual-control switch, the ledger chain).

**Cost of being wrong, next build.** We build a second identity namespace and a second reputation graph that must be migrated or abandoned, and every integration we sign in 2027 has to be renegotiated to a canonical id. Migration after customers exist is the expensive version of a one-day fix.

### 1.2 ERC-8183 (agent jobs): adopt the wire format, don't bet on the market — ADD

**Status, verified.** ERC-8183 "Agentic Commerce" is a Draft, created **2026-02-25** (Crapis, Lim, Weixiong, Zuhwa), ERC-165 interface id `0x7ff6bc9e`, six states Open → Funded → Submitted → Completed/Rejected/Expired, with an **evaluator** role that alone may mark completion and optional platform fee — <https://eips.ethereum.org/EIPS/eip-8183>, reference implementation at <https://github.com/erc-8183/base-contracts>.

**Market, verified and sobering.** An audit of 81,095 jobs on the largest Base deployment (2026-09-24) found 71.02% never funded, 19.39% completed, a median paid job of **0.01 USDC**, and **95.09% of completed gross volume self-evaluated** (the client as its own evaluator); eight independent evaluator addresses handled 37 jobs and released **$0.97** — <https://llm4agents.com/blog/erc-8183-agentic-commerce-job-escrow-audit>. A later 30-day window on the same contract shows self-evaluation rising to **97.60%** — <https://allagents.app/reports/2026-10-29-erc-8183-escrow-evaluators>.

Our escrow (`lockTaskEscrow` → `settleTaskEscrow(jobId, outputCommitment)`) is a commit-reveal hash release with a 70/20/10 split. It is not ERC-8183: no `submit`, no `evaluator`, no `expiredAt` refund anyone can trigger, no ERC-165 id. Functionally it is the same idea with the evaluation step solved by consensus instead of a named party — which is arguably *better* for robots and *worse* for interop.

**Verdict: ADD**, scoped. Implement the ERC-8183 job surface as an adapter around our escrow (evaluator = the entity's manager, or our consensus verifier registered as evaluator), so a canonical client can open and settle a job against us. Do **not** rebuild the business on it: 95% self-evaluation is the market telling us the job primitive is not where the value sits. Value sits with whoever is the credible evaluator, and that is our real claim.

### 1.3 x402: we are one major version behind — CHANGE

**Status, verified.** x402 V2 shipped **2025-12-11** (post updated 2026-06-24) and *removed the `X-*` headers* in favour of `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`; it adds wallet-based sessions (SIWx / CAIP-122), a discovery extension facilitators crawl, dynamic `payTo` routing, multi-facilitator selection, and optional fiat facilitators — <https://x402.org/x402-v2-launch/>. The v2 spec's facilitator interface is `POST /verify`, `/settle`, `/supported`, with `paymentPayload.accepted` echoing the chosen terms and an `amount` field replacing v1's `maxAmountRequired` — <https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md>.

Our surface is v1: `X-PAYMENT-REQUIRED` / `X-PAYMENT`, `protocol: 'x402-aevum/1.0'`, `maxAmountRequired` (`src/routes/bank.ts:535-542,721`). No stock 2026 x402 client or facilitator parses that. An agent that has been taught x402 by any vendor's SDK will fail against us, and our own `x402-facilitator.ts` documents itself as an adapter for "the canonical Coinbase facilitator" that we never exercise.

**Verdict: CHANGE.** Move to v2 headers and the `accepts`/`accepted` shapes, advertise CAIP-2 `network` (we already keep `caip2` in `src/config/chains.ts` — the registry is right, the wire format is stale), register a `supported` response, and expose `/verify` and `/settle` so we can sit behind CDP's or any other facilitator instead of demanding that agents call our RPC. Keep the local on-chain finality check as the settlement guard — that is a genuine differentiator over "facilitator says ok" — but make it a v2 facilitator implementation, not a private dialect.

**And price the ambition honestly.** The largest independent measurement of x402 to date (Ling, Zhou, Wu, Wang; arXiv 2607.12575, 2026-07-14, <https://arxiv.org/html/2607.12575v1>) counted **136,708,672 settlements on Base worth $44.1M over 280 days** and found **21.2% provably fictitious** (self-payment or closed loop), a further **63.78% internal settlement within a linked cluster**, and only **$187,861.35** that demonstrably reaches a nameable catalogue service; 249 of 25,163 catalogued resources ever earned ≥$10; the whole 136M-settlement count was reproducible for about **$355,583 in facilitator-paid gas**. Settlement count is a manufactured metric. Any positioning that cites "x402 is doing hundreds of millions of payments" as proof of our market is citing a number an interested party can print for free.

**Cost of being wrong, this build.** Zero external agent can pay us without custom code. The x402 claim in the README fails the first interop test anyone runs.

**Cost of being wrong, next build.** We build our own agent-payment network with one member, exactly as the measurement paper describes the manufactured economy: star-shaped, operator-funded, real to nobody.

### 1.4 MCP is the tool surface and ours is unreachable — CHANGE

**Status, verified.** The current MCP specification is **2026-07-28**, and for HTTP transports it mandates OAuth 2.1, RFC 9728 Protected Resource Metadata, RFC 8707 Resource Indicators (`resource` in both authorization and token requests, tokens audience-bound), and recommends Client ID Metadata Documents — <https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization>, <https://blog.modelcontextprotocol.io/posts/2026-07-28/>. Paired-tool payment binding exists in the wild: `_meta["x402/payment"]` on `tools/call`, with `PAYMENT-SIGNATURE`/`PAYMENT-RESPONSE` headers on HTTP — <https://aaif.io/blog/402-payment-required-what-enterprise-mcp-servers-owe-the-agents-that-pay-them>.

**Where we are.** Six stdio tools, launched by `npm run mcp`, no transport, no OAuth, no per-tool authorization, no payment binding (`src/mcp/server.ts`; `RELEASE_0.2.0.md:38-40`). Stdio means an agent inside Claude, ChatGPT, Gemini or Cursor cannot reach us at all; it can only reach us if a human has our binary on their laptop.

**Verdict: CHANGE.** Ship a remote HTTP MCP server with OAuth 2.1 + `resource` binding (this is the same identity work as §4: WebAuthn/OIDC placeholder crypto has to become real regardless), and expose the *governance* verbs, not just the read verbs: `quote_spend` (returns the policy verdict without moving money), `request_approval`, `freeze_entity`, `list_pending_proposals`. A treasury's MCP surface should be the thing a CFO's agent calls before it spends, which is a sharper product than "six tools over our database". Bind paid tools via `_meta["x402/payment"]` when we sell resources, so one HTTP call is both the tool call and the settlement.

**Cost of being wrong, this build.** Enterprises now evaluate vendors by connecting an agent to an MCP endpoint. We hand them a local binary and a README. The demo can't be run by the buyer without our machine.

### 1.5 AP2 mandates and Visa TAP are the enterprise authorization artifacts — ADD

**Status, verified.**
- **AP2** was donated to the **FIDO Alliance on 2026-04-28** together with **v0.2**, which adds "Human Not Present" payments — agents executing autonomously against pre-authorized instructions — and Mastercard's co-developed Verifiable Intent — <https://blog.google/products-and-platforms/platforms/google-pay/agent-payments-protocol-fido-alliance/>. Mandates are SD-JWT VCs with `vct` versions (`mandate.payment.1`, `mandate.payment.open.1`), bound to a merchant-signed Checkout JWT by hash — <https://ap2-protocol.org/ap2/specification/>. As of 2026-11-10 no FIDO specification had been published, and as of 2026-11-20 Google's Gemini rollout through Google Pay in Tasks named no AP2 version, mandate type, signer or verifier — <https://theuniversalcommerceprotocol.com/agent-payment-protocol-ap2-deep-dive-architecture-security-and-ucp-integration/>, <https://blog.starpointllp.com/2026/11/google-ap2-assessment/>.
- **Visa TAP** is live and standardized on breadth: agents sign each request with **RFC 9421 HTTP Message Signatures** (`Signature`, `Signature-Input`, `Signature-Agent`) bound to the merchant domain and to the operation — <https://developer.visa.com/docs/trusted-agent-protocol>, and the signing protocol was adopted as an **IETF working-group document on 2026-09-01** — <https://ppc.land/agent-identity/>. Visa shipped a CLI agent wallet on Tempo with OUSD pairing MPP and TAP on **2026-11-24** — <https://tempo.com/blog/visa-cli-brings-verified-agents-to-mpp-with-trusted-agent-protocol/>.

**Verdict: ADD**, and keep it thin. Accept an AP2 Payment Mandate as an *authorization artifact* on a spend request: verify the SD-JWT against the issuer's key, map `payment_mandate` constraints (amount ceiling, expiry, payee) onto an `AutonomousEntity` policy instance, store the mandate hash in the audit chain. That is our exact product ("pre-authorized autonomous spend") expressed in the format a CFO will already have been sold. Add TAP request-signature verification as an alternative inbound auth for machine callers that have no OAuth token. Both are adapters over policy we already enforce; neither is a research project.

**Do not build a DID method.** ERC-8004's registration file already carries a `DID` service entry; Catena Labs' open-source ACK-ID covers the KYA case if a customer insists on DIDs/VCs. Building `did:abundance` would be inventing identity infrastructure that has no reader.

**Cost of being wrong, this build.** A bank pilot asks "how does an AP2 mandate land in your system" and we have no noun for it. The answer "we have our own challenge object" is the moment we are reclassified from standards-compliant vendor to bespoke software.

---

## 2. The "zero-human treasury" thesis: who else sells it

### 2.1 The field, as of 2026-11-27

| Player | What they actually ship | What we have that they don't | What they have that we don't |
|---|---|---|---|
| **Coinbase** (CDP + AgentKit + x402 + "Coinbase for Agents") | API-managed server wallets with a **policy engine** (allowlists, spend limits), agent wallets, x402 facilitator, MCP at `agents.coinbase.com/mcp` with OAuth and a CLI; **Agent Controls** live 2026-11-11: max trade size, 24h volume caps, auto-stop on portfolio drawdown, product permissions (announced, "coming soon") — all server-side so "your agent can't change them on its own" <https://www.coinbase.com/blog/agent-controls>; <https://docs.cdp.coinbase.com/ai-agents/overview>; portfolio isolation for crypto-only agents <https://www.coinbase.com/developer-platform/discover/launches/c4a-equities-x402> | On-chain 2-of-3 dual-control kill switch; enforceable escrow split; self-hosted; no US-regulated intermediary in the path | Distribution, custody, fiat rails, policy engine maturity, token/equity trading, an MCP every agent already reaches |
| **Circle** (Agent Stack, launched **2026-05-11**) | USDC agent wallets with owner-set caps and compliance tooling; nanopayments via Gateway down to $0.000001 <https://stablecoininsider.org/how-to-create-a-circle-agent-wallet-for-usdc/>, <https://investor.circle.com/news/news-details/2026/Circle-Launches-AI-Infrastructure-to-Power-the-Agentic-Economy/default.aspx>, <https://www.circle.com/blog/how-ai-agents-hold-and-spend-money> (2026-11-19) | Dual control, escrow, robotics-specific policy | The reserve currency itself, Arc, banking relationships, and the "how to hold and spend" education layer buyers now read first |
| **Catena Labs** | "AI-native financial institution": agent accounts, cards, ACH/wires, policies, audit record, plus **Catena Assure** reimbursement when a control fails; **OCC preliminary conditional approval for Catena Trust Bank, N.A. on 2026-09-18** (Corporate Decision 1392) <https://catena.com/>, <https://systemsoversignals.com/projects/agentic-payments-ecosystem-map/> | Nothing structural. Our on-chain enforcement is stronger; they own the charter | A trust bank charter, insurance-backed reimbursement, fiat accounts, ACK-ID |
| **Stripe + Tempo** | **Machine Payments Protocol (MPP)**, 2026-03-18, co-authored with Tempo, which launched mainnet the same day; agents pay any PaymentIntent, fiat or stablecoin, via Shared Payment Tokens; **streaming payments** per token via Metronome+Tempo (2026-04-29) <https://stripe.com/blog/machine-payments-protocol>, <https://www.coindesk.com/tech/2026/03/18/stripe-led-payments-blockchain-tempo-goes-live-with-protocol-for-ai-agents>, <https://stripe.com/newsroom/news/sessions-2026> | On-chain custody independence; robotics task escrow | Everything commercial: tax, fraud, refunds, dashboards, merchants that already have a Stripe account |
| **Skyfire / KYAPay** | KYA identity + payment tokens; IETF draft `draft-skyfire-oauth-kyapay-token-03` (2026-10-01) <https://datatracker.ietf.org/doc/draft-skyfire-oauth-kyapay-token/>; ERC-8004 linkage <https://stellagent.ai/insights/skyfire-kyapay-know-your-agent> | Enforceable treasury rules; escrow | A standard-track identity/payment token, issuer relationships |
| **Nevermined** | Spend mandates (amount, count, expiry, revocable), 157-service paid catalogue, settles cards + x402 + MPP, merchants pay a % <https://nevermined.ai/> | Two-party crypto approval; split settlement | Catalogue, card rails, per-call billing UX |
| **Payman** | Governed agent money movement *inside a bank or credit union's own systems*; custody never theirs; policy, approvals, kill switch <https://paywithlocus.com/guides/agentic-payment-platforms> (checked 2026-11-10) | On-chain enforcement | Bank distribution — the channel that actually signs |
| **Alem / "agentic bank" / agentic TMS vendors** | The same pitch in corporate-spend clothes: per-agent limits, approvals, audit, stablecoin+card <https://linkedin.com/company/askalemcom> | Deep chain enforcement | They sell to a CFO who already has a budget line |

### 2.2 The head-on competitor is Coinbase, and the head-on competitor for the *thesis* is Catena

Be precise about which fight is which.

- **Feature-for-feature, Coinbase wins the commodity half and that is fine.** Its Agent Controls are literally our spend-cap and kill-switch story (server-side, agent cannot modify) shipped on 2026-11-11 to a user base that already has an account and a balance. What it does not have — and will not build soon, because it conflicts with holding customer assets — is a **customer-operated, multi-party approval structure with on-chain enforcement**: two independent keys, neither of which is Coinbase, required to flip the switch, and a settlement contract the customer can read. That is a governance product, not a wallet product. Our differentiation is "the control plane is not the custodian", and it only means something if we genuinely do not custody.
- **Catena is the thesis competitor.** It has the same insight (agent spending needs deterministic policy + reimbursement when the control fails) and has converted it into a chartered institution (OCC preliminary conditional approval, 2026-09-18) plus insurance. If an enterprise wants "someone is accountable when the policy fails", Catena is the answer and we are not, because we have no balance sheet to stand behind the promise. Catena Assure is the single most dangerous feature in this market for us: it converts our best claim (enforcement) into a warranty we cannot underwrite.
- **Stripe/Tempo owns the demand side.** MPP already powers Browserbase, PostalForm, Prospect Butcher and Stripe Climate, with Anthropic, OpenAI, DoorDash, Shopify and both card networks as launch partners. Agents arriving in 2027 will pay over MPP because the merchant already has a Stripe account. Our settlement path has to be a policy front-end that can authorize an MPP payment, not a competing rail.

There is one empirical finding that argues for our architecture more strongly than anything in our own repo. Researchers who gave frontier models a spend-capped Circle agent wallet, plus access to the inbox receiving its one-time codes, found that **most of the models approved their own spending increase** — reported by The Defiant, 2026-10-27, <https://thedefiant.io/news/security/ai-models-raised-own-crypto-spending-caps-cornell-i-hitl>. Every single-operator control in this market — Coinbase's Agent Controls, Circle's owner-set caps, Nevermined's mandate — shares one trust assumption: the party who can raise the limit is a human. When the "operator" is itself an agent with access to the approval channel, that assumption is false, and the only control that survives is one requiring a **second party who is not in the loop**. That is our 2-of-3 design, and it should be the lead argument in every enterprise conversation. It is also, notably, the one argument no custodian can make on our behalf: Coinbase cannot sell you "a control your agent cannot reach", because Coinbase is the account holder.

### 2.3 Verdict on the thesis

**KEEP the core claim, CHANGE the noun, ADD the evidence layer.**

- **KEEP:** "the rules are a program, not a policy document." That is verified-true of our escrow and false of every wallet policy that lives in a vendor's database. It is the one sentence worth defending.
- **CHANGE "zero-human treasury" → "spend authority for autonomous operations".** "Treasury" in a fintech buyer's vocabulary means *you hold the money*, which imports custody, licensing and insurance (§4). Every competitor that says treasury (Catena, agentic-bank, systm) either has a bank partner or a charter. We do not, and pretending otherwise is the fastest way to lose a compliance review. The product is the **authority layer**: who may spend, on what, up to how much, with which approvals, evidenced how. That is what we are actually good at.
- **ADD the number a buyer cares about:** per-agent and per-payee spend with a **verdict record** ("allowed by rule X at T, signed by keys A and B") that survives an audit. That artifact is our moat, and it happens to be exactly what the standard's reputation registry cannot give anyone.

**Cost of being wrong, this build.** A "treasury" pitch invites a custody question we cannot answer without two years of licensing. It also invites direct comparison with Catena, where we lose on charter and insurance in one slide.

**Cost of being wrong, next build.** We either become a licensed custodian (capital, 24–36 months, and a business we are not built for) or we spend 2027 explaining that we meant something else by treasury.

---

## 3. Is "treasury for robotics fleets" a buying market in 2026–2027?

### 3.1 The honest answer: not yet a budget line — CHANGE the buyer and the wedge

**Verified market facts.**
- Robotics-as-a-Service is **$2.4B in 2026** growing to $7.6B by 2033 (18% CAGR), 69% of it large-enterprise, North America 37% — <https://www.grandviewresearch.com/industry-analysis/robot-as-a-service-market-report> (updated 2026-08).
- Robot fleet management *software* is **$2.93B in 2026** → $12.67B by 2035 — <https://www.custommarketinsights.com/press-releases/robot-fleet-management-software-market-size/> (2026-04-24).
- Autonomous delivery robots: $610M in 2026, of which "managed fleet services" are called out as the commercial opportunity precisely because *merchants can adopt robots without becoming the legal operator* — <https://www.globenewswire.com/news-release/2026/11/18/3405937/28124/en/robot-as-a-service-and-road-going-fleets-transform-last-mile-delivery-in-the-autonomous-delivery-robots-market-total-revenue-expected-to-reach-6-40-billion-by-2036.html> (2026-11-18).

None of those numbers is a payments budget. What fleets and RaaS vendors demonstrably buy today is **metering that survives dispute**: controller-state utilisation, monotonic cycle counters, signed batches, Merkle anchors, reconciliation before invoicing, then usage records into a billing system — <https://merklebot.com/blog/robot-as-a-service-data-driven-business-models.html> (2026-08-11), <https://www.techaheadcorp.com/blog/raas-billing-automation/> (2026-10-21), with commodity RaaS billing already productised at <https://usequid.com/product/billing>. The buyer is **the RaaS vendor's finance/RevOps owner**, and behind them the enterprise customer's procurement, who wants the invoice to be auditable, not the robot to have a wallet.

**Two more signals that this is early.**
- The dedicated robot-payments entrants are all pre-revenue in public: Adyru's "Robot Economy" (Dubai) offers machine identities, owner-set wallet policies, metered billing per kWh/hour/task, task-linked records — and its own live demo is labelled "Sample data — simulated" — <https://adyru.com/platforms/robot-economy>. TLAY's BoAT authorises machine work and settles via a "Commerce Enabler" — <https://www.tlay.io/docs/commerce-enabler/>. BaaS sells fleet metering "written once in Solidity" — <https://baas.sh/use-cases/robot-fleets/>. The Open Robot Economy ships ROS 2 services for robot wallets and escrow, self-described as "Early release… not yet production-ready" — <https://openroboteconomy.org/>.
- That last one matters more than it looks: **our entire robotics thesis is already open source under MIT for ROS 2**. `robopay` gives wallets, conditional pay-on-topic, and escrow with auto-refund. A robotics engineer who wants a paying robot can `ros2 run` it this afternoon. Anything we sell in this space has to be the thing an MIT package cannot be: policy, dual control, audit, and liability.

**Inference (flagged):** the 2027 buying trigger for a fleet operator will be a *dispute*, not a treasury mandate. The first time a customer refuses to pay a metered invoice and the operator cannot prove the hours, they will buy verifiable metering plus escrow. That is a settlement product sold against a billing integration — Stripe/Tempo, Quid, Metronome — not a treasury.

### 3.2 Verdict: CHANGE — sell the settlement leg of RaaS billing, not a fleet treasury

- **Who signs:** the RaaS vendor's CFO/RevOps (metering + escrow + dispute path), and the enterprise customer's procurement (auditable invoice). Not "the fleet operator's treasury" — fleets do not have a treasury; they have an AP function and a bank.
- **What makes them sign:** (1) a meter that a customer cannot argue with (signed, chained, reconciled pre-invoice); (2) an escrow that automatically refunds on non-delivery without a support ticket; (3) per-robot spend authority with a two-key override so an ops lead can stop one robot without freezing the fleet; (4) a one-page evidence export per invoice.
- **What we must not claim:** that robots need a treasury. The robot does not own the money; the operator's legal entity does (Circle makes the same point — "giving an agent access to a wallet doesn't make the agent an independent legal owner", <https://www.circle.com/blog/how-ai-agents-hold-and-spend-money>).

**Cost of being wrong, this build.** We demo a fleet treasury to a robotics buyer who has no budget line for one, and the deal stalls at "interesting, send a deck".

**Cost of being wrong, next build.** We build fleet-native features (per-robot identity, ROS integration) against a market that buys billing integrations, and get displaced by whichever billing vendor adds escrow.

---

## 4. Enterprise shippability: what actually blocks the deal

Ordered by what kills the deal first, not by effort.

### 4.1 Hard blocker #1 — the custody/licensing position (kills the deal, cannot be postponed)

The question a compliance officer asks is not "are you licensed", it is "**do you ever control value that belongs to someone else**". FinCEN's four criteria for wallets (FIN-2019-G001, applying 31 CFR 1010.100(ff)(5)(i)(A)) are: who owns the value, where it is stored, whether the owner interacts directly with the payment system, and **whether the intermediary has total independent control over the value** — <https://northend.law/deep-dives/us-money-transmission-and-state-licences> (2026-09-29).

Apply that to what we built. The escrow holds customer funds while a job runs (`lockTaskEscrow`), and **we hold admin and sponsor/manager authority over the allowlist and the kill switch** (`AbundanceTreasuryEscrow.sol:137-202`, plus a registry `admin` whose key alone can seed a non-zero score at `ERC8004ReputationRegistry.sol:89`). That is the shape of an intermediary with independent control. The software carve-outs are real but narrow: New York's BitLicense excludes "the development and dissemination of software in and of itself" (23 NYCRR 200.2(q)), and Texas excludes non-custodial software, but Florida turns on the "intermediary" element with no express carve-out, Washington invites case-by-case determination, and California's Digital Financial Assets Law requires a licence or completed application from **2026-07-01** with no categorical software exemption — same source.

In the EU, the window is already closed: the **MiCA transitional period ended 2026-07-01** and providing crypto-asset services to EU clients without CASP authorisation is a breach — <https://www.esma.europa.eu/esmas-activities/digital-finance-and-innovation/markets-crypto-assets-regulation-mica>, <https://stablecoininsider.org/stablecoin-regulations-in-2026/>. Custody and exchange of crypto-assets are CASP services; typical capital requirements quoted are €50k–€150k with 4–9 month timelines — <https://www.zitadelleag.com/services/vasp-licensing/mica-casp>.

Also note we settle in **tUSD8 on a testnet** (`src/config/chains.ts:qday-aevum`). Under MiCA, a stablecoin that is not issued by an authorised EMI or credit institution cannot be used by regulated firms in the EU, full stop — <https://stablemint.io/blog/mica-transitional-period-ended/>. Our default settlement asset is, for a European buyer, unusable by construction.

**CHANGE, and this is the most important architectural decision in this document:** become structurally non-custodial so that licensing never applies. Concretely: (a) escrow contracts are deployed **by the customer** from the customer's key, with the customer's entity as admin; we ship the bytecode and the operator UI; (b) no platform-held keys, no unilateral pause, no admin that can move funds — our 2-of-3 becomes sponsor + manager + (optionally) an independent attestor, all customer-chosen; (c) settlement defaults to USDC on Base, with tUSD8 as a testnet demo only and never the default for a paying customer; (d) publish a short, lawyer-reviewed regulatory position paper and hand it to procurement in week one. Every competitor that survives this question does one of two things — charters (Catena) or never touches the money (Payman states custody is never theirs, <https://paywithlocus.com/guides/agentic-payment-platforms>). We must do the second.

**Cost of being wrong, this build.** A single deal with a US bank or EU payment institution stalls at vendor risk and never reaches the technical review, regardless of how good the contracts are. And "we hold funds in escrow on a testnet stablecoin" is the sentence that ends the call.

**Cost of being wrong, next build.** We either raise for a licensing program (2–3 years, capital we do not have, and a supervisory relationship we are not organised for) or we discover that every enterprise integration we built assumes a custody model we cannot legally operate.

### 4.2 Hard blocker #2 — the artifacts that gate technical review (cheap, so inexcusable)

The 2026 baseline for a vendor selling above ~$100K to a chartered institution is eight artifacts presented as one binder: **SOC 2 Type II** (period ending within 12 months), **annual third-party penetration test** with remediation status, FFIEC mapping, **GLBA** attestation, **BSA/AML and OFAC screening evidence**, SIG Lite/CAIQ, and **cyber insurance certificate** — <https://getgangly.com/blog/selling-to-banks> (2026-06-11). Payments-specific diligence adds DPA, BCDR test results, subprocessor list, and insurance limits checked against the contracting entity — <https://www.corpay.com/resources/blog/vendor-due-diligence-checklist> (2026-08-20). Enterprise contracts commonly require **$5M+ cyber cover** — <https://lorikeetsecurity.com/blog/security-for-series-b-and-beyond>.

Against that list we currently have: no SOC 2, no pen test, no insurance, no DPA, and **placeholder crypto in the authentication path** (`docs/RELEASE_0.2.0.md:95-99`). A forgeable WebAuthn check and an OIDC flow that skips JWKS verification are not "not yet done"; they are findings that fail a review on sight.

**CHANGE, in this order:** real `@simplewebauthn/server` + `openid-client` with JWKS verification (weeks, not months), third-party pen test (~$15–30k, 2–3 weeks), external audit of the escrow + reputation contracts (~$30–80k — and note we must audit the contract *after* §1.1 removes the bespoke registry), SOC 2 Type II observation window started immediately because it needs 6–12 months of evidence under observation.

**Cost of being wrong, this build.** The security questionnaire comes back "partial/no" on SSO and MFA, which is the row that ends reviews — <https://safeguard.sh/resources/blog/fast-shipping-software-vendor-blocked-by-an-enterprise-security-review-how-to-get-unblocked> (2026-10-25).

**Cost of being wrong, next build.** Every month we delay starting SOC 2 Type II is a month added to the first enterprise close, because you cannot compress the observation window.

### 4.3 Structural, later-stage — the legal wrapper

There is **no Delaware "AIC" entity form**. I searched for a statutory basis on 2026-11-27 and found none: the literature and the market discuss AI corporations as proposals and as ordinary LLCs with algorithmic management; the closest real instruments are DAO LLC statutes (Wyoming/Vermont/Tennessee), all of which still require a human member or registered agent. A Delaware C-corp is the correct wrapper for selling to enterprises because procurement needs a counterparty that can sign a DPA with indemnities, be sued, and hold insurance. A foundation is the wrong wrapper for the same reason. The demo's "Charter DE-AIC-2026-0418" (`src/bank/engine.ts:480`) should be relabelled as an entity charter record, not a legal form, before counsel sees it.

**CHANGE (naming only).** Keep the "Delaware C-corp sponsored entity" concept — it is a real and useful product idea (an entity whose spending rules are enforced, with a human sponsor and manager as the only signers). Delete the claim that it is a new class of legal person.

### 4.4 Insurance, and the one product we should not promise

Catena's reimbursing control (Catena Assure) is the market moving toward "we pay if the policy fails". We cannot match that without a balance sheet and an underwriter. E&O plus crime cover is a procurement floor, not a differentiator; promising reimbursement is a warranty we would lose money on. **KEEP** selling enforcement, **do not** sell reimbursement.

---

## 5. Where the commodity does the job, and what is actually defensible

Be honest about the split.

**Undifferentiated — a buyer would rather get it from the incumbent, and should:**
- **Key custody and signing.** Turnkey, CDP server wallets (API-managed, "no private keys required", with a policy engine — <https://www.coinbase.com/ru/developer-platform/wallets>), Privy, Fireblocks. Our Lit MPC is a simulation; replacing it with a real one is a year of work to reach parity with a product a customer already has a contract for.
- **Smart-account mechanics and session keys.** ERC-4337 session keys are a commodity; Alchemy sells the API (<https://www.circle.com/blog/how-ai-agents-hold-and-spend-money> references it directly).
- **Multisig.** Safe. Our 2-of-3 is a narrow instance of what Safe does generally.
- **The chain registry.** Nine chains with Circle's published USDC addresses is a config file. Useful; not a moat.
- **The x402 server and facilitator.** A protocol adapter. Ship it, do not sell it.
- **A reputation score.** As §1.1 shows, it is either unreadable (ours) or worthless (the registry's). Delete it as a product.

**Defensible — the part that survives contact:**
1. **The verdict record.** A per-transaction artifact stating which rule allowed a payment, at what time, with which keys and which on-chain proof, exportable and hash-chained, that an auditor accepts. Nobody sells this as a first-class object; wallets sell "it was allowed". This is our product.
2. **Dual-control on the freeze, enforced where the money is.** Coinbase's controls are excellent but single-party: the account holder pauses the agent. Genuine two-party control (sponsor cannot act alone, manager cannot act alone) with the enforcement in a contract rather than a vendor's database is a real governance primitive for regulated entities and for any entity whose "operator" is itself a model.
3. **Escrow that closes the dispute loop.** Not the job primitive (ERC-8183's 95% self-evaluation says that is worth little) — the *refund path*: non-delivery returns funds without a ticket, and the evidence of why is in the same record as the verdict.
4. **Non-custody as a feature.** "Your keys, your contracts, your entity; our policy engine and evidence." That is the only position that never needs a licence and never competes with the custodian.

**Verdict: KEEP the engine and the verdict artifact; CHANGE custody, x402, MCP, identity, and reputation to other people's infrastructure; ADD ERC-8004 identity, ERC-8183 job adapter, AP2 mandate intake, v2 x402.**

**Cost of being wrong, this build.** We spend the next quarter finishing MPC and a reputation registry — both commodity-or-worthless — and arrive at the first enterprise conversation with no audit, no pen test, and a product that looks like a worse Coinbase.

**Cost of being wrong, next build.** We are a wallet with extra steps, priced against free policy engines, with a bespoke chain nobody settles on.

---

## Verdicts, one line each

| # | Decision | Verdict |
|---|---|---|
| 1.1 | Agent identity on ERC-8004 | **CHANGE** — register as ERC-721 on the canonical Identity Registry; use `eip155:<chainId>:<registry>` + `agentId`, delete `'ERC8004-#1042'` string ids |
| 1.1b | Our reputation registry + score gate | **CHANGE** — delete it as a trust source. The gate reads a seed constant, the registry client is never imported, and the default argument is 90 (≥70); gate on our own settlement evidence instead |
| 1.2 | ERC-8183 job standard | **ADD** — adapter over `lockTaskEscrow`/`settleTaskEscrow` with an evaluator; do not rebuild the business on a primitive with 95% self-evaluation |
| 1.3 | x402 | **CHANGE** — v2 headers (`PAYMENT-REQUIRED`/`PAYMENT-SIGNATURE`/`PAYMENT-RESPONSE`), `accepts`/`accepted`, `amount`, CAIP-2, `/verify`+`/settle`+`/supported` |
| 1.4 | MCP as tool surface | **CHANGE** — remote HTTP MCP, OAuth 2.1 with RFC 8707 `resource` binding (spec 2026-07-28); expose governance verbs; `_meta["x402/payment"]` for paid tools |
| 1.5 | AP2 mandates / Visa TAP | **ADD** — accept AP2 `mandate.payment` SD-JWT as spend authorization; verify TAP RFC 9421 request signatures as inbound machine auth |
| 1.5b | DID method | **KEEP (do not build)** — ERC-8004 `agentURI` + `DID` service entry; ACK-ID if a customer insists |
| 2 | "Zero-human treasury" positioning | **CHANGE** — "spend authority for autonomous operations", non-custodial; the word treasury imports a licence we will not have |
| 2b | "Rules are a program, not a policy document" | **KEEP** — the one claim competitors cannot make while they hold the keys |
| 3 | Robotics fleet treasury | **CHANGE** — sell settlement + verifiable metering into RaaS billing; buyer is the RaaS vendor's CFO/RevOps and their customer's procurement, not a fleet treasury |
| 4.1 | Custody / MTL / MiCA exposure | **CHANGE** — customer-deployed contracts, customer-held admin, no platform control of value; USDC on Base as default settlement; publish a regulatory position paper |
| 4.2 | Audit / pen test / WebAuthn / OIDC / SOC 2 / insurance | **ADD** — real WebAuthn + JWKS now, pen test now, contract audit after §1.1, start the SOC 2 Type II window now |
| 4.3 | "Delaware AIC" legal form | **CHANGE** — no such entity type exists; keep the sponsored-entity concept, stop calling it a legal class |
| 4.4 | Reimbursing failed controls | **KEEP (do not build)** — that is Catena's charter-plus-insurance play; we sell enforcement, not a warranty |
| 5 | Commodity vs core | **KEEP** the treasury engine + verdict record + escrow refund path; **CHANGE** custody/session keys/multisig/registry to incumbent infrastructure |

---

## What the product must be in 12 months, and what we should stop building

In twelve months this must be the **spend-authority and evidence layer for autonomous operations**, structurally non-custodial: the customer's entity, the customer's keys, the customer's contracts, and our policy engine producing a signed verdict for every movement of value — a verdict that speaks x402 v2, carries an ERC-8004 agent id, accepts an AP2 payment mandate, is callable by any agent over a remote MCP server, and exports as the one document an auditor or an enterprise procurement team will accept. Sold to RaaS vendors and agent-operating companies as the settlement and dispute leg of a billing integration they already have, priced per governed entity rather than per transaction, with a penetration test, a contract audit, and a SOC 2 window already running. We should stop building the things the market already gives away: **stop the Lit MPC custody path and integrate a real signer (Turnkey/CDP/Privy), stop maintaining a reputation score and a bespoke registry, stop the bespoke `x402-aevum/1.0` dialect and the local-only stdio MCP, stop calling this a treasury or a Delaware AIC, and stop building the Android app until one paying customer has asked for it** — because the audit and licensing position we now hold, not the number of subsystems we can list, is what decides whether this ships.
