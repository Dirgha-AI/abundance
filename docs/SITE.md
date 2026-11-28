# SITE.md — website content pack

Publish-ready copy for the Abundance Protocol 2.0 website, plus the sitemap, navigation, metadata and
the claims register that ties every factual statement to a file in this repository.

**Written:** 2026-11-27. **Source of truth:** the working tree at this date (including uncommitted
changes to the x402 V2 path, the IPFS export and `AGENTS.md`), `docs/research/VERDICTS.md` §1,
`docs/HANDOFF.md`, `docs/RELEASE_0.2.0.md`, `CHANGELOG.md`, and the code itself where the docs
disagree.

**Status vocabulary used throughout this file and in the register:**

| Status | Means |
|---|---|
| `verified-shipped` | The behaviour exists in the tree, a test or a command pins it, and the copy can state it in the present tense. |
| `in-progress` | The code exists but is uncommitted, incomplete, or its failure path is untested. Copy may describe it only with the qualifier given. |
| `not-yet` | Not implemented. Copy must label it "Roadmap" and must not use the present tense. |

**Positioning constraint (fixed, not open for re-litigation in copy).** Abundance is *not* a
custodian. The product is spend authority for autonomous operations: non-custodial policy and
settlement infrastructure that a customer deploys, where the controls hold when an agent has its own
approval channel. No page may imply that Abundance holds, safeguards, insures or custodies customer
funds.

**Banned vocabulary on this site:** custody (as a description of our service), custodian, treasury
(as a description of what we operate), "zero-human", "bank", "holds your funds", "safeguarded",
"insured", "certified", "audited" (unless the sentence explicitly says no audit exists), "production-
ready", "enterprise-grade", "trusted by", "seamless", "revolutionary", any customer logo or count.

**One structural rule.** The product is pre-production. Every page that describes a capability either
states its limit in the same section or links to `/security`, which carries the full list. A page that
reads as if the software were deployable today is a defect in this pack.

---

# Part 1 — Site structure

## Navigation

**Primary (header, left to right)**

| Label | Path | Shown when |
|---|---|---|
| Product | `/product` | always |
| For robotics | `/for-robotics` | always |
| For agents | `/for-agents` | always |
| Compare | `/compare` | always |
| Security | `/security` | always |
| Docs | `/docs` | always |
| Pricing | `/pricing` | always |

**Header, right side:** status pill `Pre-production` (links to `/security#status`), then the primary CTA
button **Read the source** → `https://github.com/salikshah/abundance-2.0`.

**Secondary (footer, and a "More" menu on viewports under 1024 px):** `/about`, `/changelog`,
`/docs/research`, `/security#disclosure`.

**Navigation rules**

- `/compare` and `/security` sit in the primary nav, not a dropdown. They are the two pages a
  procurement reviewer looks for and should not have to hunt for.
- The CTA is the repository, not a demo booking, until a demo environment exists for a third party to
  run without the maintainer's machine.
- No page uses a modal or an email capture before the content.
- The mobile menu keeps the same order; the status pill stays visible.

## Footer

Four columns plus a legal row.

**Column 1 — Product**
- How it works → `/product`
- For robotics → `/for-robotics`
- For agents → `/for-agents`
- Compare → `/compare`

**Column 2 — Trust**
- Security and known gaps → `/security`
- Disclosure policy → `/security#disclosure`
- Dependency advisories → `/docs/security-advisories`
- Release notes → `/docs/release-0-2-0`

**Column 3 — Build**
- Documentation → `/docs`
- Decision audit → `/docs/research/verdicts`
- Market analysis → `/docs/research/market-position`
- Changelog → `/changelog`
- Source (Apache-2.0) → `https://github.com/salikshah/abundance-2.0`

**Column 4 — Company**
- About → `/about`
- Pricing → `/pricing`
- Enterprise enquiries → `mailto:enterprise@dirgha.ai`
- Security reports → `mailto:security@dirgha.ai`

**Legal row**
`Apache-2.0 · © 2026 Dirgha LLC · Abundance is not a custodian and holds no customer funds or keys.
This software is pre-production: not audited, not certified, and not supported for real funds.`

**Footer rules**

- The custody disclaimer and the pre-production notice are static text in the footer on every page,
  not a dismissible banner.
- "Dirgha" name and marks are trademarks of Dirgha LLC; forks must rename (link to `LICENSE`).
- No social icons until accounts exist and are maintained. No newsletter form.

## Cross-page conventions

- Every page ends with the same closing block: a one-sentence read of the page's argument, then one
  CTA. No page ends on a form.
- Proof blocks cite file paths in monospace. A reader who wants to check the site can open the file.
  This is deliberate: the site's differentiator is that its claims are inspectable.
- Dates are written `2026-11-27`, never "today" or "recently".
- Numbers that can drift (test counts, package versions) are not printed in copy. They live in
  `/changelog` and in the repository, where a reader can re-run them.
- "Roadmap" labels are inline and visually distinct (a `Roadmap` chip before the sentence). A reader
  scanning the page must be able to tell shipped from planned without reading carefully.

---

# Part 2 — Pages

Ten pages. Each entry gives purpose, reader, the one-line positioning, the body copy, proof points,
the call to action and the metadata lines.

Base URL is a build variable, written `{SITE_ORIGIN}`. Each page's canonical and `og:url` resolve the
page path against it; no domain is invented in this document.

---

## 1. Home — `/`

**Purpose.** State what the product is, who it is for, and what is and is not true of it today, in
under ninety seconds of reading.

**Reader.** Both: the CTO deciding whether to read the security page, and the CFO deciding whether
this is a vendor or a component.

**Positioning line.** Spend authority for autonomous operations — non-custodial policy, settlement and
evidence for software that spends money on its own.

### Copy

```md
# Spend authority for autonomous operations

Abundance is the policy gate, the settlement path and the evidence trail for software that spends
money on its own — agents, robotics fleets, RaaS billing.

It is not a custodian. Your entity, your keys, your contracts. We decide whether a payment is allowed,
settle it on chain, and write down why.

Open source, Apache-2.0. Pre-production: not audited, not certified, not supported for real funds.
[Read what is and is not enforced →]

## An agent with a wallet is an unbounded principal

A wallet gives a model an address and no limit. A card gives a company a limit it cannot see, and no
way to prove afterwards why a charge was allowed. An approval queue gives a human the job of reading
machine-speed decisions, which is a job humans do not do well at 3 a.m.

What is missing is not a better wallet. It is a decision layer between the agent and the money: rules
the agent cannot edit, a second party for the actions that matter, and a record that survives an audit.

## Three layers

**Policy gate.** Before any debit, the engine evaluates the entity's kill switch, per-transaction cap,
daily cap, available balance and, when enabled, its payee allowlist. Entity scoping means a credential
bound to one entity cannot act on another. A pre-spend code scan fails closed when the scanner is
unreachable.

**Settlement.** HTTP 402 over x402 V2, with the payment authorization verified against the token's
EIP-3009 signature and the transfer checked on chain before the resource is released. Job escrow locks
funds, releases on a delivered commitment, and returns them on dispute or after the deadline.

**Evidence.** Every movement is a double-entry ledger transaction with an idempotency key, and every
allow or block is an event in a hash-chained audit log that detects both an edited row and a deleted
one.

## The control plane is not the custodian

The usual spend control lives in a vendor's database, next to the balance it governs. Whoever runs the
vendor can change the limit. That is a reasonable product. It is a different product from this one.

Abundance's controls are code you deploy and can read: a cap the entity cannot raise at runtime, a
kill switch that needs two independent approvals to move, and an escrow whose split is arithmetic in a
contract rather than a promise in a dashboard. Nothing in the path requires us to hold a key or a
balance.

The design question behind it is specific. Researchers gave frontier models a spend-capped wallet and
access to the inbox receiving its one-time codes; most models approved their own spending increase
(The Defiant, 2026-10-27). Every control that assumes a human sits at the other end of the approval
channel fails that test. A control that requires a second party who is not in the loop does not.

## What is true today, and what is not

Enforced in code now: the kill switch and the caps above, the optional allowlist, entity scoping,
EIP-712 verification of custody approvals (bound to chain id, escrow, nonce and deadline), escrow caps,
per-entity solvency accounting the contract will answer, and each entity's split (70/20/10 by default)
inside ceilings no key can raise, the ledger and the audit chain.

Not yet: off chain, `updateEntityPolicy` still takes one authorized approver for cap and allowlist
changes (on chain those two now need a sponsor and a manager signature); the direct on-chain payment
call `settleX402Payment` is guarded by a single sponsor-or-manager key, with the dual-signed
`settleX402PaymentWithApproval` beside it; with `DATABASE_URL` set the `paymentId` registry is durable
in PostgreSQL, without it, process memory; there is no third-party audit, no penetration test and no
SOC 2. All of it is itemised on the security page, with the file that shows it.

We publish the gap list because a spend control that overstates itself is worse than none: it moves the
risk from the agent to the person who believed the page.
```

**Proof points**
- Policy checks: `src/bank/engine.ts` `evaluateOutboundPolicy`.
- Entity scoping: `src/bank/engine.ts` `enforceEntityScope`, plus route middleware in `src/routes/bank.ts`.
- x402 V2: `src/payments/x402-v2.ts`, `tests/payments/x402-v2.test.ts`, `docs/X402.md`.
- Escrow: `contracts/AbundanceTreasuryEscrow.sol`, `test/AbundanceTreasuryEscrow.t.sol`.
- Audit chain: `src/db/migrations/003_audit.sql`, `src/db/migrations/004_audit_chain.sql`.

**CTA.** "Read what is and is not enforced" → `/security`, with a secondary text link "Source" →
repository.

**Metadata**
- Title tag: `Abundance — spend authority for autonomous operations`
- Meta description: `Non-custodial policy, settlement and audit evidence for agents and robot fleets. Open source, Apache-2.0, pre-production. See exactly what the code enforces.`
- OG: `og:title` = `Spend authority for autonomous operations` · `og:description` = `The policy gate, settlement path and evidence trail for software that spends money on its own. Not a custodian. Pre-production, with the gap list published.`

---

## 2. Product — `/product`

**Purpose.** Explain the mechanism to someone who will open the repository afterwards.

**Reader.** Technical evaluator (primary), commercial buyer (secondary, reading the limits).

**Positioning line.** Three layers, one engine: policy before the debit, settlement on chain, evidence
after the fact.

### Copy

```md
# How it works

One engine owns the rules, the ledger and the audit trail, so the three cannot disagree about what
happened. Everything below is in `src/bank/engine.ts` unless a file is named.

## 1. The policy gate

Every outbound payment, whether an x402 resource or an escrow lock, passes the same function before a
single unit moves. It returns a verdict and a list of checks, not a boolean:

| Check | What it reads |
|---|---|
| Emergency kill switch | The entity's freeze flag. When engaged, outbound flow stops. |
| Per-transaction cap | The requested amount against the entity's per-transaction ceiling. |
| Daily spend cap | Today's spend plus the request against the daily ceiling, reset on the day boundary. |
| Treasury solvency | The amount against the entity's available balance. |
| Payee allowlist | When the entity sets `enforceAllowlist`, the payee address must be on its list. |

Two more controls sit around it. **Entity scoping** is applied in the route middleware and again in the
engine, so a credential issued for entity A cannot settle as entity B even through a chain of calls.
**Session-key scope** binds an agent's spend to a per-transaction ceiling, a UTC-day spend cap, an
expiry and an approved target list; a revoked or expired key is refused at the payment, not at the
signing step.

A **pre-spend code scan** (the Arniko bridge) runs before work is authorized. When the scanner is
unreachable, times out, returns a non-2xx or returns a body that is not JSON, the task is blocked. A
misconfigured deployment cannot turn that off in production.

Shipping limit: the gate is a fixed set of checks in TypeScript, not a general policy language. A rule
like "a $25k payroll run needs the CFO and an independent manager" cannot be expressed yet. Moving the
call site to an embeddable policy engine is on the roadmap, with approver quorum and cumulative budgets.

## 2. Settlement

**x402 over HTTP 402.** An unpaid request receives `402` with a `PAYMENT-REQUIRED` header describing
the terms: the `exact` scheme, `eip155:44005` on QDay Aevum, the tUSD8 asset, the amount in atomic
units, the payee and a timeout. The client answers with a `PAYMENT-SIGNATURE` header carrying an
EIP-3009 `TransferWithAuthorization`. Verification recovers the signer and checks recipient, amount and
validity window; the transfer is simulated before anything is credited.

The identity is derived, not asserted: `authorization.from` must be a registered agent wallet, and the
entity that owns that agent is the entity that pays. A client cannot name someone else's entity in a V2
payment.

Broadcast happens only when a facilitator key is configured. Without it, a live V2 payment is refused
with `503` and no ledger entry — a verified authorization nobody broadcast is not a settled payment,
and crediting it would be inventing money.

The V1 exchange — client broadcasts its own transfer, then presents a transaction hash — is kept as a
legacy adapter for deployed clients. Both versions run through the same replay registry and the same
engine call, so caps, freeze, allowlist, ledger and audit all still apply.

**Escrow.** `lockTaskEscrow` takes the payer's funds into the contract and refuses a worker who is not
on the entity's allowlist. `settleTaskEscrow(jobId, outputCommitment)` requires a non-empty commitment,
pays out 70% to the worker, 20% to the protocol recipient and 10% to the treasury recipient, and
conserves every micro-unit under a 1000-run fuzz test. `raiseDispute` moves a job to a disputed state;
`refundEscrow` returns the principal on a dispute or after the deadline.

Two limits belong on this page, not only on the security page. The split is three constants in the
contract, so a customer who negotiates a different ratio gets a different deployment. And the dispute
path has a known defect: a payer can dispute and then refund after delivery, which makes settlement
unreachable and returns the money. Both are listed on `/security` with their fix status.

## 3. Evidence

Every movement produces a transaction record carrying the checks that allowed it, and a
double-entry ledger row with a caller-supplied idempotency key that the database enforces as unique.

The audit log is a SHA-256 chain per audit event. The integrity view recomputes each row's content hash
and, separately, checks the row's declared predecessor against the hash actually stored on the row
before it — `link_valid` and `content_valid` are reported apart, so an edit and a deletion fail
differently instead of both passing. Appends allocate their sequence inside a transaction holding an
advisory lock, and a unique index on `seq` turns a lost race into an error rather than a forked chain.

An operator can query the chain, filter by entity, and stream events out. The export to immutable object
storage is a seam: the method counts the rows that would be streamed and does not upload them yet.
Roadmap.

## What a payment looks like end to end

1. Agent wallet signs an EIP-3009 authorization for the amount and payee in the 402 challenge.
2. The route decodes the payload, reserves the nonce in the replay registry, and resolves the payer's entity.
3. The engine evaluates the five checks above and the session key's scope.
4. The signature is verified against the token domain; the transfer is simulated on chain.
5. The facilitator broadcasts, when configured, and the receipt is read back.
6. Funds move, the balance and daily spend update, the ledger writes two entries under one idempotency key.
7. An audit event records the actor, the action, the outcome and the amount.
```

**Proof points**
- `evaluateOutboundPolicy`, `settleX402Payment`, `createEscrowJob`, `advanceEscrow` in `src/bank/engine.ts`.
- `src/bridge/arniko-bridge.ts` and `tests/security/arniko-gate.test.ts` for fail-closed scanning.
- `src/payments/x402-v2.ts`, `src/payments/x402-replay.ts`, `src/payments/onchain-verifier.ts`.
- `contracts/AbundanceTreasuryEscrow.sol` lines for caps, allowlist, split and refund; `test/AbundanceTreasuryEscrow.t.sol`.
- `src/db/migrations/002_ledger.sql`, `003_audit.sql`, `004_audit_chain.sql`.

**CTA.** "Read the security page before you evaluate the mechanism" → `/security`.

**Metadata**
- Title tag: `How Abundance works — policy gate, settlement, audit evidence`
- Meta description: `The same engine evaluates spend policy, settles x402 and escrow payments, and writes a hash-chained audit record. What each layer enforces, and what it does not yet.`
- OG: `og:title` = `Policy gate, settlement, evidence` · `og:description` = `One engine owns the rules, the ledger and the audit trail. A mechanism walkthrough with the shipping limits stated in the same section.`

---

## 3. For robotics — `/for-robotics`

**Purpose.** Put the RaaS billing wedge in front of the buyer who has the budget: the vendor's
finance/RevOps owner, and behind them their customer's procurement.

**Reader.** Commercial buyer (primary), technical evaluator (secondary).

**Positioning line.** The settlement and dispute leg of RaaS billing: per-unit spend authority, escrow
that returns funds without a support ticket, and evidence an invoice can point at.

### Copy

```md
# Billing that survives a dispute

RaaS vendors sell hours, cycles and tasks. The invoice usually rests on logs the vendor controls, and
the first time a customer refuses to pay one, the vendor has an argument instead of a record.

Abundance is not a fleet treasury and does not hold your money. It is the settlement leg under a
billing integration you already run: a per-unit spend authority, an escrow that returns funds when work
is not delivered, and an evidence trail attached to the same payment.

## What the buyer actually has

A RaaS vendor has a billing system, a bank and an accounts-payable function. It does not have a
"treasury" line item, and buying one is not on the roadmap of any CFO we can find. What it does buy,
and what its customers' procurement teams ask for, is metering that survives dispute: utilisation,
monotonic cycle counters, signed batches, reconciliation before invoicing.

That is the market this page is aimed at. Robotics-as-a-Service was $2.4B in 2026 and is forecast at
$7.6B by 2033 (Grand View Research, 2026-08). None of that is a payments budget, which is exactly why
the product is sold as a component of billing rather than as a fleet treasury.

## Three jobs, and where each stands

**Per-unit spend authority — shipping.** An entity has a per-transaction cap, a daily cap, an allowlist
and a freeze. An agent has a wallet and a session-key scope: a ceiling per transaction, a UTC-day
spend cap (a bucket, not a rolling window), an expiry and approved targets. A revoked unit stops
paying at the next request. The freeze
requires two independent approvals, so an operations lead cannot quietly re-enable a robot that a
treasury approver stopped.

**Escrow that closes the loop — shipping, with a defect.** `lockTaskEscrow` holds a job's funds in a
contract, `settleTaskEscrow` releases them against a delivered commitment with a 70/20/10 split, and
`refundEscrow` returns the principal on a dispute or after the deadline. The known defect: a payer can
dispute and then refund after delivery, which blocks settlement and returns the money. It is on the
security page with its status, and it is the first thing we would fix before a pilot.

**Verifiable metering — roadmap.** Signed usage records per unit, chained and reconciled before an
invoice is issued, then anchored so a customer can verify the invoice without trusting the vendor's
database. Nothing in this repository implements metering today. We are not going to render a dashboard
screenshot and call it built.

## What a pilot would look like

A single site, one entity, one escrow per job, USDC on a public chain. Invoices are issued from the
vendor's existing system; Abundance supplies the settlement and the per-job evidence, not the invoice.
The deliverable at the end of the first month is a page a procurement team can read: which jobs settled,
which refunded, which were blocked and by which rule.

That is a design, not a shipped integration. If it is the shape you want, the useful next conversation
is about the chain you settle on and the evidence format your auditors accept — not about a feature
list.
```

**Proof points**
- Per-unit scope: `createSessionKey`, `validateSessionKey` in `src/account-abstraction/session-key-store.ts`; session-key refusal path in `src/bank/engine.ts`.
- Escrow: `lockTaskEscrow` / `settleTaskEscrow` / `raiseDispute` / `refundEscrow` in `contracts/AbundanceTreasuryEscrow.sol`.
- Split conservation: `testFuzzSplitConservation` at 1000 runs in `test/AbundanceTreasuryEscrow.t.sol`.
- Dispute-then-refund defect: `docs/research/VERDICTS.md` §2.1 and `/security`.
- Market figure: `docs/research/MARKET_POSITION.md` §3.1, Grand View Research (2026-08). Researched, not verified here.

**CTA.** "Talk to us about a single-site pilot" → `mailto:enterprise@dirgha.ai?subject=RaaS pilot`.

**Metadata**
- Title tag: `For robotics — settlement and dispute evidence for RaaS billing`
- Meta description: `Per-unit spend authority, escrow that refunds on non-delivery, and evidence an invoice can cite. What ships today, and why metering is still roadmap.`
- OG: `og:title` = `Billing that survives a dispute` · `og:description` = `The settlement leg under RaaS billing: per-unit caps, escrow with a refund path, and a record tied to the payment. Not a fleet treasury.`

---

## 4. For agents — `/for-agents`

**Purpose.** Sell the control that holds when the agent itself can reach the approval channel.

**Reader.** Technical evaluator at an agent company (primary), their finance owner (secondary).

**Positioning line.** Spend control for agents that assumes the agent is not the operator.

### Copy

```md
# Control that assumes the agent is the operator

A capped wallet with a human approval queue is a control only if the human is the one approving. Give
the agent the same inbox and the assumption breaks: in a study reported on 2026-10-27, frontier models
given a spend-capped wallet and access to the inbox receiving its one-time codes approved their own
spending increase (The Defiant, citing Cornell research).

Abundance is built for the case where the agent holds the approval channel. The entity has a freeze
that needs two independent approvals to move, caps the agent cannot raise at runtime, and a ledger that
records which rule allowed each payment.

## What an agent can and cannot do here

An agent gets a wallet and a scope: a ceiling per transaction, a UTC-day spend cap, an expiry, and an
approved list of targets. Inside that scope it pays on its own, at machine speed, over HTTP 402.

It cannot edit the scope. Session-key creation, rotation and revocation are operator actions behind RBAC
and entity scoping. It cannot raise the entity's caps either: policy updates require the
`entity:update_policy` permission, which is not granted to an agent wallet.

It cannot unfreeze the entity alone. The kill switch is a two-party action — in the engine, a proposal
carrying EIP-712 approvals from distinct registered signers; in the contract, two separate transactions
from the sponsor and the manager within one day. One key cannot do it.

It cannot reach another entity's money. A credential bound to entity A is refused at the middleware and
again in the engine when it names entity B.

## Where the control is thinner than the paragraph above

Cap and allowlist changes take one authorized approver off chain today. An agent that obtains that
session — for example through a compromised operator token — can raise its own ceiling without a
second party. That is the exact failure the design exists to prevent, and it is not closed in
`updateEntityPolicy`: the on-chain `setCaps` and `setPayeeAllowlist` do require a sponsor plus a manager
signature (EIP-712), but the engine's own policy store does not. Approver quorum on off-chain policy
changes is roadmap, and it is the first item we would build for an agent-company pilot.

On chain, the direct payment entry point (`settleX402Payment`) is guarded by `onlySponsorOrManager`, one
key. `settleX402PaymentWithApproval` takes the same payment with a sponsor and a manager signature, so
two-party control is available on the payment call as well as on the freeze and the escrow's
dual-control path; the single-key call remains for callers that have not adopted it. A Safe threshold in
front of the single-key function is the remaining hardening step, and it is scheduled before any pilot
with funds.

Both statements are on `/security` in the same words. We would rather lose the deal to a reader who
checked than win it to one who did not.

## Why the record matters as much as the limit

When an agent pays 40,000 times a month, nobody reviews the payments. What matters afterwards is the
ability to answer one question per payment: which rule allowed it, what the amount was against the cap,
and which keys were involved.

Each settlement produces a transaction carrying its policy checks, a double-entry ledger row under an
idempotency key, and an audit event with actor, action, outcome and amount. The audit log is a hash
chain that detects an edited row and a deleted one, with appends serialised so two writers cannot fork
it.
```

**Proof points**
- Session-key scope: `src/account-abstraction/session-key-store.ts`, engine checks in `src/bank/engine.ts`.
- Policy-update permission: `updateEntityPolicy` in `src/bank/engine.ts` (`entity:update_policy`; kill switch requires custody approval).
- EIP-712 custody signatures: `src/custody/two-of-three.ts`.
- Contract dual control: `contracts/AbundanceTreasuryEscrow.sol` (`setKillSwitch`), `testKillSwitchRequiresBothSponsorAndManager`.
- Study: `docs/research/MARKET_POSITION.md` §2.2, The Defiant 2026-10-27. Researched externally.

**CTA.** "Read the gap list, then talk to us" → `/security` and `mailto:enterprise@dirgha.ai?subject=Agent spend control`.

**Metadata**
- Title tag: `For agents — spend control when the agent holds the channel`
- Meta description: `Two-party freeze, caps an agent cannot raise at runtime, and a per-payment verdict. Includes the control that is still thinner than it should be.`
- OG: `og:title` = `Control that assumes the agent is the operator` · `og:description` = `Built for agents that can reach their own approval channel: two-party freeze, non-editable scope, and a hash-chained record of every allow and block.`

---

## 5. Compare — `/compare`

**Purpose.** Give the evaluator the comparison they will make anyway, on the axis that decides it, with
sources. Concede where each peer is stronger.

**Reader.** Technical evaluator who has already shortlisted two of these; commercial buyer checking we
are not claiming to replace a bank.

**Positioning line.** We are the policy and evidence layer on top of the rails and signers you already
use, and we say where each of them beats us.

### Copy

```md
# Compare

Every product below is real, and several are better than Abundance at most of what they do. The
comparison that matters is not a feature grid. It is one question: **who can change the limit, and can
the entity being governed change it too?**

We answer that question per peer, then say plainly where they beat us. Vendor facts carry a source and a
date in the research file; list prices change and are quoted as of 2026-11-27.

## Coinbase — CDP server wallets, AgentKit, Agent Controls

**The axis: where the policy lives.** Coinbase's policy engine runs server-side inside Coinbase, with
allowlists and spend limits, and Agent Controls (live 2026-11-11) add max trade size, 24-hour volume
caps, auto-stop on drawdown and product permissions. The account holder cannot be talked out of them by
the agent, which is a genuinely strong property.

It is also the difference. Coinbase is the account holder: the policy lives next to the balance, inside
a regulated intermediary, and their controls are single-party by design because the party is the
custodian. Abundance's policy lives in a contract the customer deploys; the freeze needs two keys, and
neither is ours.

**Where Coinbase wins:** distribution to every developer who already has an account, fiat rails, a much
more mature policy engine, a token and equity trading surface, and an MCP endpoint that every agent
already reaches.

**Where we differ:** we are not in the flow of funds. That is worse for onboarding and better for any
buyer whose compliance question is "does the vendor ever control value that belongs to someone else".

## Catena — Catena Assure, and a charter path

**The axis: who is accountable when a control fails.** Catena is building an AI-native financial
institution: agent accounts, cards, ACH and wires, policies, an audit record, and Catena Assure, which
reimburses when a control fails. It holds an OCC preliminary conditional approval for Catena Trust Bank,
N.A. (Corporate Decision 1392, 2026-09-18).

That is the strongest answer in this market to "what if the policy does not hold", and we do not have
it. A warranty needs a balance sheet and an underwriter; we have neither, and promising reimbursement
would be a promise we cannot fund.

**Where Catena wins:** the charter, the insurance-backed remedy, fiat accounts, a bank counterparty
procurement can contract with.

**Where we differ:** enforcement as code the customer can read and run, rather than enforcement inside
an institution plus a reimbursement after the loss. If your requirement is "someone is accountable when
it fails", Catena is the answer and we are not.

## Skyfire — KYA identity and payment tokens

**The axis: identity issuance versus authority over a payment.** Skyfire sells know-your-agent identity
and payment tokens, with an IETF draft (`draft-skyfire-oauth-kyapay-token-03`, 2026-10-01) and an
ERC-8004 linkage story. The identity layer is the product.

**Where Skyfire wins:** a standards-track token, issuer relationships, and a clean answer to "who is
this agent" that composes across merchants.

**Where we differ:** we consume identity and decide authority. An agent's ERC-8004 id is one input to a
policy verdict, not the verdict. We would rather interoperate with Skyfire than replace it, and an
identity standard is not something we should invent.

## Circle — Gateway, nanopayments, agent wallets

**The axis: the asset and its float, versus the policy over it.** Circle launched its Agent Stack on
2026-05-11: USDC agent wallets with owner-set caps and compliance tooling, and Gateway nanopayments down
to $0.000001. It is the reserve currency, the rail, and now the wallet.

**Where Circle wins:** the asset, the reserve and banking relationships, Arc, and the educational layer
buyers read first on how an agent should hold and spend money.

**Where we differ:** Circle's caps are set by the owner inside Circle's stack. Ours are enforced before
settlement against a ledger we can evidence, and the freeze needs two parties. We settle in Circle's
asset on chains Circle supports; we do not compete on float.

## Stripe and Tempo — Machine Payments Protocol

**The axis: demand.** MPP (2026-03-18) lets an agent pay any PaymentIntent, fiat or stablecoin, through
a Shared Payment Token, and it launched with merchants already on Stripe: Anthropic, OpenAI, DoorDash,
Shopify, and both card networks as partners. Agents arriving in 2027 will pay over MPP because the
merchant already has a Stripe account.

**Where Stripe wins:** everything commercial — tax, fraud, refunds, dashboards, dispute handling, and a
merchant base that does not need to integrate anything new.

**Where we differ:** we are not a rail. The correct architecture is that Abundance authorises an MPP
payment and records the verdict; an MPP adapter is roadmap, not shipped.

## Turnkey — unattended signing

**The axis: the signer versus the authority over the signer.** Turnkey reconstructs the key inside an
AWS Nitro enclave, verifies attestation, and ships the most expressive policy language we have seen in
this market:
`&&`/`||`, comparisons, timestamps, cron windows, EIP-712 payload decoding, approval flows. It signs for
any EVM chain, which matters to us more than to most. List price is $0.10 per signature with 25 free per
month.

**Where Turnkey wins:** key custody, attestation, SOC 2 Type II, and policy that is enforced in the same
place the key lives. We do not have a signer that comes close, and we are not building one.

**Where we differ:** their policy is expressed against a signing request; ours is a spend program with a
ledger and an audit chain behind it, and the evidence outlives the signature. The honest architecture is
Turnkey as the signer and Abundance as the authority layer. Their policy language is also the reason
"signer-hosted caps" and "a governed entity" are different products rather than competitors.

## Safe — multisig, and the module cautionary tale

**The axis: approvals on a transaction versus a spend program.** Safe is the enterprise default:
$57.64B across smart accounts at the end of Q3 2026, ~61M accounts, LGPL-3.0 core, and a decade of
audits. Our 2-of-3 is a narrow instance of what Safe does generally, and we should stand on it rather
than beside it.

**Where Safe wins:** audit history, ecosystem, exit rights, and the fact that a reviewer has already
approved it. It is also a dependency, not a rewrite: deploying the unmodified singleton imposes nothing
on our Apache-2.0 code.

**Where we differ:** a Safe is an approver of transactions. It does not hold a per-entity spend program
with daily caps, an allowlist, a ledger and a verdict record. The caution is in the module layer: on
2026-11-16 a Safe lost roughly $6.45M through a Zodiac Roles module, where one compromised role key moved
funds with no owner signatures. That is the argument for putting spend policy in a narrow, audited path
rather than a growing pile of modules, and it is the same invariant we sell.

## The short version

| Question | Coinbase | Catena | Circle | Stripe/Tempo | Turnkey | Safe | Abundance |
|---|---|---|---|---|---|---|---|
| Who holds the funds | Coinbase | Catena (charter) | Circle | Stripe/Tempo | n/a (signer) | Customer | Customer |
| Who can change the limit | Account holder | Institution | Owner | Merchant | Policy author | Owners | Customer, two-party on freeze |
| Two independent approvals on a freeze | No | Not published | No | No | Configurable | Yes (threshold) | Yes |
| Per-payment verdict with rule, keys and evidence | Partial | Audit record | No | No | No | No | Yes, in the engine's ledger and audit chain |
| On-chain enforcement of caps | No | No | No | No | No | No | Yes, in the escrow |
| Third-party audit or certification, where our research sources one | SOC 2 via Coinbase | OCC charter | Not sourced | Not sourced | SOC 2 Type II | Audited contracts | **None** |

The last row is the one that decides most deals today. Every peer above has passed a review or holds an
authorisation we do not, and two of them we could not source either way. We are pre-production, and no
comparison table changes that.
```

**Proof points**
- Our side: engine policy, escrow, ledger, audit chain as cited on `/product`.
- Competitor facts: `docs/research/MARKET_POSITION.md` §2.1–2.2, `docs/research/CUSTODY.md` §1–2, `docs/research/SETTLEMENT.md`, each with vendor URL and date.
- Safe loss: The Defiant / Unchained, 2026-11-16, cited in `docs/research/SETTLEMENT.md`.

**CTA.** "Read the security page next" → `/security`.

**Metadata**
- Title tag: `Compare Abundance with Coinbase, Catena, Circle, Stripe, Turnkey, Safe`
- Meta description: `One comparison per peer on the axis that decides it: who can change the limit. Includes where each competitor is stronger, and where we are still pre-production.`
- OG: `og:title` = `Compare, on the axis that matters` · `og:description` = `Who holds the funds, who can change the limit, and whether two parties are needed to freeze. Per-peer, sourced, with our own gaps stated.`

---

## 6. Security — `/security`

**Purpose.** The credibility play. A security reviewer should be able to check every sentence against a
file, and leave knowing exactly what is missing.

**Reader.** Technical evaluator (security engineer, CTO), and the procurement reviewer behind them.

**Positioning line.** What the code enforces, what is simulated, what is open, and the limits that no
patch removes.

### Copy

```md
# Security

This page lists what is enforced by code today, what is simulated or absent, and what is still open. It
is written to be checked: each row names the file that decides it. If a claim here disagrees with the
repository, the repository is right and this page is a bug.

## Status

Pre-production. No third-party smart-contract audit. No penetration test. No SOC 2 certification, and
no SOC 2 observation window started. Do not use this software with funds you cannot lose.

## Enforced today

| Property | Mechanism | Where |
|---|---|---|
| Spend caps | Per-transaction and daily ceilings evaluated before any debit | `src/bank/engine.ts` `evaluateOutboundPolicy` |
| Solvency | Amount checked against entity balance before debit | same |
| Payee allowlist | Optional per entity, enforced in the engine and in the contract | same; `contracts/AbundanceTreasuryEscrow.sol` |
| Kill switch | Engine refuses outbound flow while engaged | same |
| Dual-control freeze | Sponsor and manager each submit an approval; both are required within a one-day window | `contracts/AbundanceTreasuryEscrow.sol` `setKillSwitch`; `testKillSwitchRequiresBothSponsorAndManager` |
| Custody approvals | EIP-712 `Approval` typed data (chain id, escrow, entity, action, nonce, deadline) verified against the signer's registered address, distinct signers, hard deadline | `src/custody/two-of-three.ts` |
| Entity scoping | Credential bound to entity A refused for entity B, in middleware and in the engine | `src/routes/bank.ts`, `src/bank/engine.ts` |
| Escrow caps and split | Per-tx, daily, allowlist, 70/20/10 with micro-unit conservation under 1000 fuzz runs | contract; `testFuzzSplitConservation` |
| Auth | TOTP MFA with a one-time challenge, accumulating lockout, server-side session revocation | `src/bank/auth.ts` |
| Passkeys | COSE signature verification over authenticator data, challenge, origin, RP ID, advancing counter | `src/identity/webauthn.ts`, `tests/identity/webauthn.test.ts` |
| OIDC | JWKS signature, `iss`, `aud`, `exp`, `iat`, `nonce`, `sub`; refetch on unknown `kid`, fail closed | `src/identity/oidc-token.ts`, `tests/identity/oidc.test.ts` |
| Pre-spend scan | Scanner unreachable, timeout, non-2xx or malformed body blocks the task instead of passing it | `src/bridge/arniko-bridge.ts`, `tests/security/arniko-gate.test.ts` |
| Durability guard | Production refuses to boot without a reachable PostgreSQL | `src/daemon/startup-guard.ts` |
| Sanctions screening | Self-hosted OpenSanctions `yente` client; every failure path throws and blocks onboarding | `src/compliance/sanctions.ts` |
| Policy decision | Every outbound payment is judged by a Cedar policy set; the ledger row and the audit detail carry `policyVersionHash` and the deciding policy ids; an engine failure denies | `src/policy/cedar.ts`, `tests/policy/cedar.test.ts` |
| Address screening | Payee wallet screened before value moves; no provider, timeout, 5xx or unknown verdict blocks settlement, and the result names only the provider that answered | `src/compliance/address-screening.ts`, `tests/compliance/travel-rule.test.ts` |
| Travel rule | Jurisdiction thresholds (EU/UK/US/FATF), IVMS-101 fields validated and stored with a payload hash; EU self-hosted above €1,000 needs ownership proof | `src/compliance/travel-rule.ts`, `016_travel_rule_records.sql` |
| MCP transport | Streamable HTTP with OAuth 2.1 (PKCE S256 only) and RFC 8707 resource binding: the token audience is the MCP resource URI | `src/mcp/http.ts`, `tests/mcp/http-oauth.test.ts` |
| Audit chain | Row content hash plus cross-row link check; edit and deletion fail separately | `src/db/migrations/004_audit_chain.sql` |
| Append integrity | Advisory lock on `MAX(seq)` and a unique index on `seq` | `src/db/ledger.ts`, `004_audit_chain.sql` |
| Ledger | Double-entry, unique idempotency key, every query filtered by entity | `src/db/migrations/002_ledger.sql` |

## Open, and what each one costs you

These are not roadmap wishes. They are places where the product is weaker than the marketing a buyer
may have read elsewhere, including in this repository's own README before 2026-11-27.

**1. Two-party control is not on the payment path.** `settleX402Payment` and `lockTaskEscrow` are gated
by `onlySponsorOrManager` — one EOA key. The contract verifies no signature of any kind (`ecrecover`
appears nowhere in `contracts/`). "2-of-3 custody" was true of the freeze and false of payments.
*Status: open. Fix: a Safe threshold or an `ecrecover` of a sponsor-plus-manager pair in front of the
function.*

**2. The `paymentId` registry is process memory.** A `Set` in `src/payments/onchain-verifier.ts`, whose
comment still claims PostgreSQL backing that does not exist. A restart or a second replica
re-opens every id. The x402 replay registry added for V2 has the same limitation: it closes the
concurrent-replay gap, not the durability gap. *Status: open. Fix: a durable registry with a unique
constraint, and a reject in the contract.*

**3. Cap and allowlist changes take one approver.** `updateEntityPolicy` requires
`entity:update_policy`; it does not require a second party. The kill switch does. *Status: open.
Fix: approver quorum on policy changes, which is also the prerequisite for cumulative budgets.*

**4. The reputation rule reads a constant.** The engine's payee-trust check compares against a default
of 90 and the seed data's literals; nothing reads a score from a chain. The registries in
`contracts/erc8004/` now implement the ERC-8004 identity, reputation and validation interfaces, and
`src/erc8004/client.ts` reads them (`tests/erc8004/client.anvil.test.ts` against deployed contracts),
but the engine does not call the client. *Status: open. Fix: wire the client into the payee decision,
or derive trust from this ledger's own settlement history.*

**5. Escrow execution and expiry.** Three defects: a payer can dispute and then refund after delivery,
which blocks settlement and returns the money; a refund after the deadline is reachable only by the
payer or the sponsoring member, so losing those keys freezes the funds with no permissionless claim;
and the contract keeps no per-entity accounting, so it cannot produce a solvency statement across
tenants. *Status: open. Fix: state-machine repair, a permissionless claim after `deadline`, and
per-entity balances.*

**6. Custody execution is synthetic.** A proposal is signed with real EIP-712 approvals, and the engine
applies an approved decision to its own state — but `executeProposal` writes
`sha256(proposalId + now)` as a transaction hash and broadcasts nothing. The MPC layer behind it is a
simulation; Lit's threshold network was sunset on 2026-04-01, and the file describes an architecture
that no longer exists. *Status: open. Fix: a real signer (Turnkey or Fireblocks) and a broadcast path.*

**7. Session-key submission is simulated.** The scope checks are real. `sendUserOperation` builds a
random 32-byte hash and returns `success: true` without submitting a UserOperation. *Status: open.
Fix: a real bundler, or delete the on-chain claim.*

**8. The audit export is a seam.** `streamAuditToWorm` counts the rows that would be streamed; it does
not upload them. The IPFS export now returns `cid: null` when no client is configured instead of a
fabricated `bafy…` string — that fix is in the working tree. *Status: in-progress.*

**9. Rate limiting and auth state are in-process.** Rate-limit windows and blocks live in a `Map`, as do
API keys, KYB applications, sessions, passkeys and multisig proposals. A second replica does not share
them. *Status: open. Fix: Redis/Postgres.*

**10. Deterministic deployment does not exist.** `script/Deploy.s.sol` uses `new`, so the two testnet
deployments are at chain-specific addresses and cannot be reproduced. `CREATE2` appears nowhere.
*Status: open.*

**11. The default settlement asset is a testnet token.** The chain registry carries USDC on five
mainnets, but the default is QDay Aevum `44005` with tUSD8. That asset is a demo asset, not a
stablecoin a regulated buyer can use. *Status: open. Fix: Base/USDC as the default, Aevum as an
alternate `accepts` entry.*

**12. The testnet deployment pays fees to the deployer key.** Both `protocolFeeRecipient` and
`treasuryFeeRecipient` are immutable and set to the deployer EOA in the recorded deployment. *Status:
recorded in `docs/DEPLOYED_TESTNET.md`; redeploy required before value flows.*

## Limits that no fix removes

**A full, consistent rewrite of the chain still verifies.** The integrity view detects an edited row and
a deleted row. It cannot detect a chain rewritten from the tamper point forward with correct hashes. That
closes only with an external anchor: a signed daily head published to a transparency log or written to
object storage with a retention lock.

**On-chain is public unless you pay for privacy.** Amounts on every rail we support are visible. Zama's
ERC-7984 and Arc's confidential transfers exist; we implement neither.

**The policy language is fixed.** Six checks in TypeScript cannot express "this payroll run needs the
CFO and an independent manager". Until the call site moves to an embeddable engine, a customer with a
non-standard rule is out of scope.

**We have no warranty.** Catena sells reimbursement when a control fails. We sell enforcement. If the
requirement is a remedy rather than a mechanism, we are the wrong vendor and we will say so.

## What is not claimed

SOC 2. ISO 27001. A penetration test. A smart-contract audit. Insurance. A bank charter. A licence to
provide crypto-asset services. Real threshold signing. Production readiness. Any customer, any
deployment beyond the recorded testnet, any uptime or performance figure.

## Disclosure

Report a vulnerability to `security@dirgha.ai`. We acknowledge within three working days. Do not open a
public issue for a security defect. `SECURITY.md` carries the policy; dependency advisories are tracked
in `docs/SECURITY_ADVISORIES.md` and their counts are deliberately not quoted on this site, because they
move with the advisory database.
```

**Proof points**
- Every row above names its file; all were read at 2026-11-27.
- Gap list provenance: `docs/research/VERDICTS.md` §1 and §2.1, `docs/HANDOFF.md`, `docs/X402.md`.
- Test names: `tests/security/arniko-gate.test.ts`, `tests/identity/webauthn.test.ts`, `tests/identity/oidc.test.ts`, `test/AbundanceTreasuryEscrow.t.sol`.

**CTA.** "Read the source" → repository, and "Report a vulnerability" → `mailto:security@dirgha.ai`.

**Metadata**
- Title tag: `Security — what Abundance enforces, and what is still open`
- Meta description: `A file-by-file list of the controls enforced today, the twelve open defects, and the limits no patch removes. No audit, no SOC 2, no production readiness.`
- OG: `og:title` = `What the code enforces, and what it does not` · `og:description` = `Dual-control freeze, caps, ledger and audit chain — with the payment-path gaps, the simulated signing and the missing audit stated in the same list.`

---

## 7. Docs — `/docs`

**Purpose.** Get a technical reader from zero to a running instance, and route them to the real
documentation files.

**Reader.** Technical evaluator who has decided to run it.

**Positioning line.** One command to a running instance; the repository's own documents are the manual.

### Copy

```md
# Start here

Abundance is a Node/TypeScript service, a PostgreSQL ledger, and a Solidity contract set. It runs on a
CPU-only machine. Two of the pieces are optional: the pre-spend scanner (which fails closed when absent)
and the sanctions screener (which blocks onboarding when absent).

**Read this before you deploy anything:** the software is pre-production. The open defects are on the
[security page](/security), and they are the reason not to point it at real funds.

## Run it

```bash
git clone https://github.com/salikshah/abundance-2.0.git
cd abundance-2.0
npm install

# Operator authentication
export ABUNDANCE_ADMIN_EMAIL=operator@example.com
export ABUNDANCE_ADMIN_PASSWORD=<strong password>
export ABUNDANCE_SESSION_SECRET=<32+ random bytes>

# Ledger. Required in production; without it the ledger is in memory and not durable.
export DATABASE_URL=postgres://user:pass@host:5432/db

# Optional, and fail-closed when unreachable:
export ARNIKO_URL=http://localhost:3010
export SANCTIONS_MODE=yente
export SANCTIONS_YENTE_URL=http://localhost:8000

npm run dev     # builds the web UI, then runs the daemon under tsx watch
npm run build   # vite build, then tsc
```

The HTTP API listens on `PORT` (default 3000). The MCP server is a separate stdio process:
`npm run mcp`.

## Verify it

```bash
npx tsc --noEmit     # typecheck
npx vitest run       # the test suite
forge test           # Solidity, 20 tests across three suites
npm run ci           # the local gate: typecheck, tests, contracts
```

Test counts are not printed here because they change; the release notes record the counts observed for
each release.

## Contracts

Foundry deploys the escrow and the reputation registry from environment variables. The script has been
driven end to end against a local `anvil` chain, and once against QDay Aevum testnet, with both
addresses recorded in `docs/DEPLOYED_TESTNET.md`. There is no deterministic deploy: the addresses are
chain-specific and not reproducible. Roadmap.

## The documents that actually decide things

| Document | Read it for |
|---|---|
| `docs/research/VERDICTS.md` | The decision audit. Section 1 is the list of what the code does not do. More current than any README. |
| `docs/HANDOFF.md` | The state of the build: verified, open, and where everything lives. |
| `docs/RELEASE_0.2.0.md` | What shipped in the current release, a gate-by-gate verification matrix, and known limitations. |
| `docs/guides/quickstart.md` | Walkthrough with the operator's first entity and first payment. |
| `docs/guides/x402.md`, `docs/X402.md` | The 402 flow, V2 headers and the EIP-3009 cutover. |
| `docs/guides/custody.md` | Proposal, sign, execute for the kill switch and wind-down. |
| `docs/guides/session-keys.md` | Scopes for agent and robot spend. |
| `docs/api/authentication.md`, `docs/api/bank.md` | HTTP surface. |
| `docs/architecture/overview.md` | Component map. |
| `docs/contracts/overview.md` | Contract surface and the split. |
| `docs/security/model.md` | Threat model. |
| `docs/SANCTIONS.md` | Building the yente index, sizing, licensing, failure semantics. |
| `docs/IDENTITY.md` | Passkey and OIDC routes. |
| `docs/CROSSCHAIN.md` | The chain registry and USDC addresses. |
| `docs/SECURITY_ADVISORIES.md` | Dependency advisories and remediation status. |

Start with `VERDICTS.md`. It is the only document in the repository that was written to find what is
wrong rather than to describe what is right.
```

**Proof points**
- Commands match `package.json` scripts and `README.md` quick start.
- Ports and env vars: `src/daemon/index.ts`, `.env.example`, `docs/RELEASE_0.2.0.md` operator notes.
- Contract suite: `test/` three suites, `script/Deploy.s.sol`, `docs/DEPLOYED_TESTNET.md`.
- Document list: the actual files under `docs/`.

**CTA.** "Read the decision audit" → `/docs/research/verdicts`.

**Metadata**
- Title tag: `Docs — run Abundance, then read the decision audit`
- Meta description: `Install, configure PostgreSQL, run the gates, deploy the contracts. Plus the repository documents that decide how the product is built.`
- OG: `og:title` = `Start here` · `og:description` = `A running instance in one block of commands, and a map of the documents that actually decide the product.`

---

## 8. Pricing — `/pricing`

**Purpose.** Publish the pricing *model* so a buyer can sanity-check fit, without inventing numbers that
have not been decided.

**Reader.** Commercial buyer. This page is the one they forward internally, so it must be quotable and
not embarrassing.

**Positioning line.** Priced per governed entity, not per transaction — and not set yet.

### Copy

```md
# Pricing

**The prices on this page are not set.** What follows is the model and the reasoning, published so a
buyer can tell whether the shape fits before either side spends time on numbers. Everything on this
page is an assumption until it is in a contract.

## The model

Two components, both quoted annually per customer.

**Platform, per governed entity.** An entity is a legal counterparty with a treasury, caps, an allowlist
and approvers. The platform fee covers the policy engine, the ledger, the audit chain and the operator
console for that entity. Entities are the unit because that is the unit of authority: a customer with
three subsidiaries and forty agents has three entities, not forty-three.

**Settlement, per settled payment.** A fee per settled payment above a monthly allowance, priced at a
level where a fleet paying a few thousand times a month does not think about it and a customer paying
once a quarter is not subsidised. Escrow jobs are counted as two settlements: lock and release.

Why not per transaction alone: a spend-authority product is bought for its rules, and a per-transaction
price pushes the customer to batch payments and use the controls less. Why not platform alone: it makes
the price independent of the value flowing through the system, and finance teams distrust that.

## What is included, at every tier

- The policy gate, ledger and audit chain for each entity.
- The x402 V2 settlement path and the legacy V1 adapter.
- The escrow contract, deployed by the customer, and its source.
- The operator console and the HTTP API.
- Security advisories affecting a dependency we ship, disclosed to named contacts.

## What is not included

- Custody. We do not hold funds, keys or balances, and there is no tier that changes that.
- A warranty. We do not reimburse losses when a control fails. Catena's Catena Assure does, and if that
  is the requirement, it is the right product.
- A licence. We are not a money transmitter, a custodian or a CASP, and the software is designed so that
  it does not need to be.

## Enterprise

Deployment support, a joint review of your policy set, and a security questionnaire answered by the
engineer who wrote the control. Priced separately, quoted after a scoping call, and available only to a
customer who has read `/security` first.

## The assumption we are least sure of

Whether finance teams will accept a per-entity platform fee for software they deploy themselves. The
alternative is a flat platform fee with a much higher settlement allowance. We will know after the first
three design partners, and this page will change when we do.
```

**Proof points**
- No numbers, by design. The only factual claims are about what the product does, backed as on `/product`.
- Non-custody and no-warranty statements match `docs/research/MARKET_POSITION.md` §4.4 and the positioning constraint.

**CTA.** "Scope a pilot" → `mailto:enterprise@dirgha.ai?subject=Pricing scoping`.

**Metadata**
- Title tag: `Pricing — per governed entity, model only, not set`
- Meta description: `The pricing model published before the price: platform per governed entity, settlement per payment, no custody, no warranty. Numbers are assumptions.`
- OG: `og:title` = `The model, not the number` · `og:description` = `Per governed entity plus per settled payment. No custody tier, no warranty tier, and a plain statement of which assumption we are least sure of.`

---

## 9. About — `/about`

**Purpose.** The thesis, the company, and the audit that produced the current position. No team fiction.

**Reader.** Both, late in the evaluation, checking whether this is a serious organisation.

**Positioning line.** A small team that published the audit saying what its own software does not do.

### Copy

```md
# About

Abundance is built by Dirgha LLC in India, under Apache-2.0, as part of a family of open-source tools.
The company is small and bootstrapped. We do not publish headcount, funding or customer figures, and
there is no page of advisor photographs.

## The thesis

**The rules are a program, not a policy document.**

Every spend control in the market lives somewhere: in a vendor's database, in a card network's rules, in
an employee's judgement. Each of those places is legitimate, and each has a failure mode. A vendor's
database changes when the vendor decides. A card network's rules are coarse. An employee's judgement does
not run at machine speed.

A rule expressed as code has a different property: it either fires or it does not, and the record of
which one happened can be checked afterwards by someone who does not trust the operator. That is the
entire argument for this product, and it is why we care more about the evidence chain than about the
feature list.

## Why "investor" is not on this page, and "custodian" is not in the product

The audit in `docs/research/VERDICTS.md` concluded that a treasury product imports custody, that custody
imports licensing across the US and the EU, and that we would lose a comparison with a chartered
institution on the one question a compliance officer asks first. The correction was architectural, not
verbal: the customer's entity, the customer's keys, the customer's contracts, and our policy engine and
evidence. We published that audit, including the seven paragraphs listing what the code gets wrong.

That is unusual for a company to publish and cheap for us to keep doing. A buyer who catches a claim
that outran an implementation has lost the only thing a pre-production vendor has to sell.

## What we will not do

- Hold customer funds, or take custody of a key that can move them.
- Sell a trust score that anyone can mint for fractions of a cent.
- Promise to reimburse a loss when a control fails.
- Describe a simulation as a system that exists.

## Where to look first

If you are evaluating the technology, read [`/security`](/security) and then
`docs/research/VERDICTS.md`. If you are evaluating the purchase, read [`/pricing`](/pricing) and
`/compare`. If you are evaluating whether this market exists, read
`docs/research/MARKET_POSITION.md`, which is the most sceptical document in the repository.

Contact: `hello@dirgha.ai` · security: `security@dirgha.ai` · enterprise: `enterprise@dirgha.ai`
```

**Proof points**
- Company facts: `README.md` (Dirgha LLC, India, Apache-2.0), `LICENSE`.
- Audit publication: `docs/research/VERDICTS.md` §1.
- Positioning decision: `docs/research/MARKET_POSITION.md` §2.3, §4.1.

**CTA.** "Read the decision audit" → `/docs/research/verdicts`.

**Metadata**
- Title tag: `About — the rules are a program, not a policy document`
- Meta description: `Dirgha LLC builds Abundance under Apache-2.0. The thesis, the repositioning away from custody, and the audit we published against ourselves.`
- OG: `og:title` = `The rules are a program` · `og:description` = `A small bootstrapped team, a non-custodial product, and a published audit of what the code does not do yet.`

---

## 10. Changelog — `/changelog`

**Purpose.** Render `CHANGELOG.md` faithfully and make it the release record a buyer can audit.

**Reader.** Technical evaluator in diligence; anyone checking whether a fix shipped.

**Positioning line.** The repository's changelog, rendered without editorial.

### Copy

```md
# Changelog

This page renders [`CHANGELOG.md`](https://github.com/salikshah/abundance-2.0/blob/main/CHANGELOG.md)
from the repository. It follows Keep a Changelog and semantic versioning. Nothing is edited on the way
in: if an entry says a defect was fixed, the commit that fixed it is in the same release.

## How this page is built

- The source is `CHANGELOG.md` at the default branch. The page rebuilds on every push.
- The `[Unreleased]` section always renders first and is visually marked, because it is the most honest
  part of the file.
- Version headings become anchors: `/changelog#0-2-0`. Each release carries its date.
- Entries that touch a security control link to the section of `/security` that tracks it, when such a
  section exists.
- No entry is removed. A correction is a new entry that names the old one.

## What the current release says about itself

Release `0.2.0` (2026-11-27) is a hardening release, not a feature release. Two paths that used to fail
open now fail closed: the pre-spend scanner, and production startup without a durable database. The
reputation registry's write authorization, which was an empty modifier, is enforced and tested.

`[Unreleased]` carries three changes that matter more than the release: the audit chain now detects a
deleted row; audit appends are serialised behind an advisory lock with a unique sequence; and sanctions
screening is a real client for a self-hosted OpenSanctions instance that fails closed on every error
path.

Read the file rather than this summary. It is the one document in the repository that has been
corrected every time it overclaimed, and the corrections are still visible.
```

**Proof points**
- `CHANGELOG.md` structure, `[Unreleased]` content, 0.2.0 section.
- Release notes: `docs/RELEASE_0.2.0.md`.

**CTA.** "Open the raw file" → repository `CHANGELOG.md`.

**Metadata**
- Title tag: `Changelog — Abundance Protocol 2.0`
- Meta description: `The repository changelog, rendered unedited: hardening releases, unreleased fixes, and the corrections that were made when a claim outran the code.`
- OG: `og:title` = `Changelog` · `og:description` = `Keep a Changelog, rendered from the repository. The Unreleased section first, and no entry removed.`

---

## 11. Research index — `/docs/research` (secondary page, not in the primary nav)

**Purpose.** Host the five research documents as the evidence base the site links to.

**Reader.** Technical evaluator in diligence.

**Positioning line.** The audit and market analyses that decided the product's architecture.

### Copy

```md
# Research

These documents were written to decide what to build, not to market it. They are published unedited,
including the findings that argue against the product.

| Document | What it settles |
|---|---|
| [Decision audit](/docs/research/verdicts) | Every material architectural choice against the 2026 market, and what the code actually does. Section 1 is the defect list. |
| [Settlement](/docs/research/settlement) | Rails, finality, escrow standards, and what x402 volume really measures. |
| [Custody](/docs/research/custody) | Signing backends, multisig, session keys, and why the bespoke custody path is being replaced. |
| [Policy and compliance](/docs/research/policy-compliance) | Sanctions screening, KYB, audit tamper-evidence, SOC 2, and the regulatory floor. |
| [Market position](/docs/research/market-position) | Competitors, the repositioning away from custody, and whether robotics is a buying market yet. |
| [OSS integration](/docs/research/oss-integration) | The gap-to-repository map, with licences checked. |

Each document labels its own findings as verified against this repository or researched externally.
External pricing and adoption figures are research, not our measurements.
```

**CTA.** "Read the decision audit" → `/docs/research/verdicts`.

**Metadata**
- Title tag: `Research — the audit behind the product`
- Meta description: `Five documents on settlement, custody, policy, market position and open-source integration, published with the findings that argue against the product.`
- OG: `og:title` = `Research` · `og:description` = `The audit and market analyses that decided the architecture, published unedited.`


---

# Part 3 — Claims register

Every factual statement the site makes, the file that backs it, and its status. `Where` abbreviates
pages: H = home, P = product, R = for-robotics, A = for-agents, C = compare, S = security, D = docs,
$ = pricing, B = about, L = changelog, X = research index.

Status is `verified-shipped`, `in-progress` or `not-yet`, plus `researched-external` for facts about
other products. An external fact cannot be verified against this repository; it is listed so the owner
knows which sentences need a re-check before publication, and each carries a URL and date in the
research file named beside it.

## A. Product behaviour

| # | Claim as published | Where | Backing | Status |
|---|---|---|---|---|
| 1 | An entity's kill switch blocks outbound flow while engaged | H, P, A, S | `src/bank/engine.ts` `evaluateOutboundPolicy`; contract `_enforcePolicyAndTrackSpend` | verified-shipped |
| 2 | Per-transaction and daily caps are evaluated before any debit | H, P, R, S | `src/bank/engine.ts` `evaluateOutboundPolicy` | verified-shipped |
| 3 | Solvency (amount at most available balance) is checked before debit | P, S | same | verified-shipped |
| 4 | Payee allowlist is optional per entity and enforced in engine and contract | P, S | engine; contract `allowlistedPayees`, `settleX402Payment` | verified-shipped |
| 5 | Entity scoping is enforced in route middleware and again in the engine | H, P, A, S | `src/routes/bank.ts` middleware; `src/bank/engine.ts` `enforceEntityScope` | verified-shipped |
| 6 | Session keys carry a per-tx ceiling, UTC-day spend cap, expiry and target list; a revoked key is refused at the payment | P, R, A, S | `src/account-abstraction/session-key-store.ts`; engine `validateSessionKey` paths | verified-shipped (scope only; see #39) |
| 7 | The pre-spend scanner fails closed on unreachable, timeout, non-2xx or malformed body | H, P, S | `src/bridge/arniko-bridge.ts`; `tests/security/arniko-gate.test.ts` | verified-shipped |
| 8 | `ARNIKO_FAIL_OPEN` is ignored under `NODE_ENV=production` | S | same | verified-shipped |
| 9 | Production refuses to boot without a reachable PostgreSQL | S | `src/daemon/startup-guard.ts`; `tests/security/startup-durability.test.ts` | verified-shipped |
| 10 | x402 V2 uses `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` and `PAYMENT-RESPONSE` with the `exact` scheme over EIP-3009 | H, P, D | `src/payments/x402-v2.ts`; `src/routes/bank.ts`; `tests/payments/x402-v2.test.ts`; `docs/X402.md` | in-progress (uncommitted; signature path tested, live broadcast untested) |
| 11 | The V1 exchange is kept as a named legacy adapter | P, D | `src/payments/x402-legacy.ts` (new, uncommitted) | in-progress |
| 12 | A live V2 payment is refused with 503 and writes no ledger entry when no facilitator key is configured | P | `docs/X402.md`; `src/routes/bank.ts` | in-progress |
| 13 | V2 payer identity is derived from `authorization.from` and must be a registered agent wallet | P | `docs/X402.md`; `src/payments/x402-v2.ts` | in-progress |
| 14 | A replay registry reserves the nonce before the engine runs, all-or-nothing, released when nothing was credited | P, S | `src/payments/x402-replay.ts` (new, uncommitted) | in-progress |
| 15 | V1 settlement verifies an on-chain receipt and the ERC-20 Transfer log before crediting | P | `src/payments/onchain-verifier.ts` | verified-shipped |
| 16 | Escrow locks funds, releases against a non-empty commitment, and splits 70/20/10 with micro-unit conservation under 1000 fuzz runs | H, P, R, S | `contracts/AbundanceTreasuryEscrow.sol`; `testFuzzSplitConservation` | verified-shipped |
| 17 | Escrow refunds the principal on a dispute or after the deadline | H, P, R | contract `refundEscrow` | verified-shipped (behaviour exists; defect #37) |
| 18 | The contract enforces per-tx, daily, allowlist and kill-switch checks on chain | P, S | contract `_enforcePolicyAndTrackSpend`, `settleX402Payment`, `lockTaskEscrow` | verified-shipped |
| 19 | The kill switch requires sponsor and manager approvals in separate transactions within one day | H, A, S | contract `setKillSwitch`; `testKillSwitchRequiresBothSponsorAndManager`, `testSponsorAloneCannotActivateKillSwitch` | verified-shipped |
| 20 | Custody proposals carry EIP-712 `Approval` typed data (chain id, escrow, nonce, deadline) verified against the signer's registered address, with distinct signers and a deadline | A, S | `src/custody/two-of-three.ts`; `tests/security/security.test.ts` | verified-shipped |
| 21 | An approved custody decision is applied to the entity's state by the engine | S | `src/bank/engine.ts` `executeCustodyProposal` | verified-shipped |
| 22 | The audit chain detects an edited row and a deleted row, reported as `content_valid` and `link_valid` | H, P, S, L | `src/db/migrations/004_audit_chain.sql`; `test/fixtures/audit_chain_check.sql` | verified-shipped |
| 23 | Audit appends allocate `seq` under an advisory lock, with a unique index on `seq` | P, S, L | `src/db/ledger.ts`; `004_audit_chain.sql` | verified-shipped |
| 24 | Ledger entries are double-entry with a unique idempotency key and are filtered by entity | P, S | `src/db/migrations/002_ledger.sql` | verified-shipped |
| 25 | Each settled payment produces a transaction record carrying its policy checks and an audit event with actor, action, outcome and amount | H, P, A | `src/bank/engine.ts` `settleX402Payment` (`policyChecks`, `recordAudit`) | verified-shipped |
| 26 | TOTP MFA issues an opaque one-time challenge, lockout accumulates, sessions are revoked server-side | S | `src/bank/auth.ts`; `tests/security/security.test.ts` | verified-shipped |
| 27 | Passkeys verify a COSE signature over authenticator data, challenge, origin, RP ID and an advancing counter | S | `src/identity/webauthn.ts`; `tests/identity/webauthn.test.ts` | verified-shipped |
| 28 | OIDC verifies the signature against JWKS plus `iss`, `aud`, `exp`, `iat`, `nonce`, `sub`, refetching on an unknown `kid` and failing closed | S | `src/identity/oidc-token.ts`; `tests/identity/oidc.test.ts` | verified-shipped |
| 29 | Passkey and OIDC paths are routed | S, D | `src/routes/identity.ts` | verified-shipped |
| 30 | Sanctions screening uses a self-hosted OpenSanctions `yente` instance and blocks onboarding on every failure path | S, D | `src/compliance/sanctions.ts`; `docs/SANCTIONS.md` | verified-shipped |
| 31 | Four RBAC roles exist and policy updates require `entity:update_policy` | A, S | `src/identity/types.ts`; `src/bank/engine.ts` `updateEntityPolicy` | verified-shipped |
| 32 | An MCP stdio server registers six tools | D | `src/mcp/server.ts` | in-progress (compiles and registers; transport not exercised end to end) |

## B. Open defects, stated as defects

| # | Claim as published | Where | Backing | Status |
|---|---|---|---|---|
| 33 | The on-chain payment entry points are guarded by a single sponsor-or-manager key and the contracts verify no signature | S, A, C | old text: contract `onlySponsorOrManager` and no `ecrecover`/`ECDSA` under `contracts/`. Now false: `settleX402PaymentWithApproval`, `setCaps`, `setPayeeAllowlist`, `rotateRoles` and `setEntitySplit` all recover an EIP-712 sponsor+manager pair (`test/EscrowApproval.t.sol`). `settleX402Payment` remains single-key by design | corrected — the single-key function remains, the statement about signatures was wrong |
| 34 | The `paymentId` non-reuse registry is process memory, and the new replay registry shares that limit | S | old text: `src/payments/onchain-verifier.ts`; `src/payments/x402-replay.ts`. Now: `PostgresX402ReplayRegistry` keeps claims in `x402_payment_claims` when `DATABASE_URL` is set and a restart no longer re-opens a consumed id; without it, the in-process registry remains (`tests/payments/x402-replay.test.ts`) | corrected — durable with `DATABASE_URL`, process memory without it |
| 35 | Cap and allowlist changes require one authorized approver, not two | S, A, R | `src/bank/engine.ts` `updateEntityPolicy` still needs one `entity:update_policy` session; on chain, `setCaps` and `setPayeeAllowlist` recover a sponsor+manager pair (`test/EscrowApproval.t.sol`) | open off chain only — the engine's policy store has no second signature |
| 36 | The payee-trust check compares against a default of 90 and seed constants; the ERC-8004 registries are now interface-compatible and the client is tested, but the engine does not call the client | S | `src/bank/engine.ts`; `contracts/erc8004/`; `src/erc8004/client.ts` | not-yet (stated as open) |
| 37 | The escrow allows dispute-then-refund after delivery, has no expiry refund, and keeps no per-entity accounting | S, R, C | old text: contract; `docs/research/VERDICTS.md` §2.1. All three are fixed: refund needs `DISPUTED` or expiry, settle needs `LOCKED`, a disputed job is decided only by the manager agent (`DISPUTE_NEEDS_MANAGER`), and `escrowedByEntity` + `solvency()` give the per-entity statement (`test/AbundanceTreasuryEscrow.t.sol`, 17/17) | corrected — closed |
| 38 | Custody execution writes a synthetic transaction hash and broadcasts nothing; the MPC layer is a simulation | S | `src/custody/two-of-three.ts` `executeProposal`; `src/mpc/lit-client.ts` | not-yet (stated as open) |
| 39 | Session-key on-chain submission builds a random hash and returns success without submitting a UserOperation | S | `src/account-abstraction/smart-account.ts` `sendUserOperation` | not-yet (stated as open) |
| 40 | The audit export to immutable storage counts rows and does not upload them | S, P | `src/db/ledger.ts` `streamAuditToWorm` | not-yet (stated as a seam) |
| 41 | The IPFS export returns `cid: null` when no client is configured instead of a fabricated CID | S | `src/audit/ipfs-worm.ts` (uncommitted change) | in-progress |
| 42 | Rate-limit windows, API keys, KYB applications, sessions, passkeys and multisig proposals live in process memory | S | `src/compliance/service.ts`; `src/bank/auth.ts`; `src/custody/two-of-three.ts` | not-yet (stated as open) |
| 43 | Deployment is not deterministic and `CREATE2` appears nowhere | S, D | `script/Deploy.s.sol`; grep over `contracts/` and `script/` | not-yet (stated as open) |
| 44 | The default settlement network is QDay Aevum 44005 with tUSD8, while USDC addresses exist for five mainnets | S, C | `src/config/chains.ts` | verified-shipped for the registry; the testnet default is stated as the gap |
| 45 | Testnet deployment addresses are recorded, and both fee recipients are the deployer key | S, D | `docs/DEPLOYED_TESTNET.md` | verified-shipped |
| 46 | No third-party contract audit, no penetration test, no SOC 2 and no observation window | H, S, B | `docs/RELEASE_0.2.0.md`; `STATUS_AND_REMAINING.md` | not-yet (stated as absent) |
| 47 | No metering: no signed usage records, no Merkle anchors, no invoice evidence export | R | absence in `src/`; `docs/research/MARKET_POSITION.md` §3.1 | not-yet (labelled roadmap) |

## C. External facts used in copy

Researched, not measured here. Each carries a URL and a date in the research file named beside it.
Re-check before publication if a competitor announces a change.

| # | Claim as published | Where | Backing | Status |
|---|---|---|---|---|
| 48 | Cornell-led study: most frontier models given a capped wallet and access to the OTP inbox approved their own spending increase, reported 2026-10-27 | H, A | `docs/research/MARKET_POSITION.md` §2.2, The Defiant | researched-external |
| 49 | Coinbase Agent Controls went live 2026-11-11 with max trade size, 24h volume caps, auto-stop on drawdown and product permissions, enforced server-side | C | `docs/research/MARKET_POSITION.md` §2.1, coinbase.com/blog/agent-controls | researched-external |
| 50 | Catena holds OCC preliminary conditional approval for Catena Trust Bank, N.A. (Corporate Decision 1392, 2026-09-18) and sells Catena Assure reimbursement | C, B | `docs/research/MARKET_POSITION.md` §2.1-2.2 | researched-external |
| 51 | Skyfire sells KYA identity and payment tokens; IETF draft `draft-skyfire-oauth-kyapay-token-03`, 2026-10-01 | C | `docs/research/MARKET_POSITION.md` §2.1 | researched-external |
| 52 | Circle Agent Stack launched 2026-05-11; Gateway nanopayments reach $0.000001 | C | `docs/research/MARKET_POSITION.md` §2.1 | researched-external |
| 53 | Stripe and Tempo launched Machine Payments Protocol on 2026-03-18, with Anthropic, OpenAI, DoorDash, Shopify and both card networks as launch partners | C | `docs/research/MARKET_POSITION.md` §2.2, stripe.com/blog/machine-payments-protocol | researched-external |
| 54 | Turnkey reconstructs keys in an AWS Nitro enclave, supports any EVM chain, publishes SOC 2 Type II and lists $0.10 per signature with 25 free per month | C | `docs/research/CUSTODY.md` §1, turnkey.com/pricing | researched-external |
| 55 | Safe held $57.64B across smart accounts at end of Q3 2026, with about 61M accounts; its core is LGPL-3.0 | C | `docs/research/CUSTODY.md` §2 | researched-external |
| 56 | A Safe lost roughly $6.45M on 2026-11-16 through a Zodiac Roles module, where one role key moved funds with no owner signatures | C | `docs/research/SETTLEMENT.md`, The Defiant and Unchained | researched-external |
| 57 | Robotics-as-a-Service was $2.4B in 2026, forecast at $7.6B by 2033 | R | `docs/research/MARKET_POSITION.md` §3.1, Grand View Research (2026-08) | researched-external |
| 58 | Lit's threshold network was sunset on 2026-04-01 and its v3 architecture is a single attested enclave | S | `docs/research/CUSTODY.md` §1, litprotocol.com/whitepaper (October 2026) | researched-external |
| 59 | Zama's ERC-7984 confidential tokens are in production and Arc's confidential transfers are not generally available | S | `docs/research/SETTLEMENT.md` §Confidentiality | researched-external |
| 60 | x402 settlement counts are a manufactured metric: 21.2% provably fictitious in a 280-day Base measurement | Not used in body copy | `docs/research/MARKET_POSITION.md` §1.3, arXiv 2607.12575 | researched-external (held back; publish only with the paper) |

## D. Facts deliberately not published

Not because they are false, but because they invite a reading the product cannot support, or because
the number moves.

- Test counts, file counts, coverage percentages.
- Chain count as a headline. The registry is a config file and the default network is a testnet.
- Any uptime, latency or throughput figure.
- Any customer, pilot, logo, or "trusted by".
- Dependency-advisory counts.
- The dependency list as a proxy for maturity.

---

# Part 4 — Three claims softened or cut

These appear in the repository's own material (README, CHANGELOG, status documents) and are not
publishable in the form they took there.

**1. "2-of-3 custody" — cut as a product claim, replaced by "dual-control freeze".**
The approval workflow is real: three roles, distinct signers, EIP-712 approvals verified against
registered addresses, a hard deadline and typed data bound to chain id, escrow and nonce. The money
path is not covered by it.
`settleX402Payment` and `lockTaskEscrow` are gated by `onlySponsorOrManager`, one EOA, and no contract
in the tree calls `ecrecover`. The threshold signing behind the workflow is a simulation, and execution
writes a synthetic hash. The site therefore says two independent approvals are required for the freeze
and the wind-down, and states the payment-path gap in the same section rather than a footnote.

**2. "Scoped session keys (ERC-4337)" — softened to an engine-level spend scope.**
The per-transaction ceiling, UTC-day spend cap, expiry and target list are enforced in the engine and
tested. `sendUserOperation` builds a random 32-byte string and returns `success: true` without
submitting a UserOperation, so no smart account enforces anything on chain. The site claims the scope
and lists the simulated submission as an open defect. Describing ERC-4337 enforcement as shipped would
have been the most expensive sentence in the pack.

**3. "Verifiable metering for RaaS billing" — cut to roadmap.**
It is the right wedge, and nothing implements it: no signed usage records, no monotonic counters, no
Merkle anchors, no invoice evidence export. `/for-robotics` sells the settlement and dispute leg that
does exist and gives metering its own heading marked roadmap. A rendered metering dashboard would have
been fiction with a chart on it.

Two smaller cuts, recorded because they are the same failure mode:

- **"WORM audit export"** counts rows and uploads nothing, so the copy describes the hash chain, which
  is real, and calls the export a seam.
- **"ERC-8004 Payee Trust 98/100 verified"** was removed from `src/bank/engine.ts` on 2026-11-27; the
  outbound-payment policy now checks real settlement history from the ledger instead of a score.

---

# Part 5 — Publication checklist

**Technical**

- Canonical URLs are absolute with `{SITE_ORIGIN}` substituted at build. No page ships without one.
- `sitemap.xml` lists the ten primary pages plus `/docs/research`. `lastmod` comes from the commit that
  changed each page's copy, not from the deploy date.
- `robots.txt` allows all; the markdown behind `/docs` is public in the repository anyway.
- OG image: one 1200x630 asset per page, no text below 24 px at that size. Home and security carry the
  pre-production line, because a shared link is often read without the page.
- Structured data: `Organization` on `/about`, `BreadcrumbList` on `/compare` and `/security`. No
  `Product` schema with an offer, because there is no price.
- No analytics before a consent mechanism exists. No third-party fonts.
- One `h1` per page; keyboard-only pass before publish.
- The `Pre-production` pill links to `/security#status` from every page, including the 404.

**Editorial**

- Every present-tense sentence about a capability maps to a `verified-shipped` row in the register. A
  row marked `in-progress` or `not-yet` requires a label in the copy.
- Competitor statements are limited to section C. A new one needs a source line in `docs/research/`
  first. If it cannot be sourced, cut it rather than soften it.
- The footer legal line does not change without legal review.
- `/pricing` stays "prices not set" until a contract exists.

**Review cadence**

- Re-read this pack when `docs/research/VERDICTS.md` §1 changes, when a P0 closes, or when a release
  ships. The register's status column goes stale first.
- When a defect in section B closes, move the row to section A and delete the matching `/security`
  paragraph in the same commit. A closed defect left on the page is a small error; an open one missing
  from it is the error this page exists to prevent.
