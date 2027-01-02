# Policy engines, sanctions/KYB, auditability, SOC 2

Research date: **2026-11-27**. Repo: `Dirgha-AI/abundance`, branch `main`, HEAD `59ec850`.
Everything in §0 was read from the code in this checkout. Everything in §1–§6 was read from the
sources cited inline, on the date given; where I am reasoning rather than reporting, the sentence
says so.

The brief for this cluster contains two premises that the code does not support, so I start by
correcting them — they change what needs to be built.

---

## 0. What the code actually does

**"The Arniko gate"** is not an authorization engine. `src/bridge/arniko-bridge.ts:52-103` POSTs a
code sample to `POST {ARNIKO_URL}/api/arniko/scans` with configured static-analysis and secret-scanning tools and maps
the response to `passed`. Its fail-closed behaviour is correct and well built (§1.1), but it decides
"is this code safe to run", not "may this entity spend this amount to this payee".

**"LOKAHI policy checks"** do not exist in this repository. `LOKAHI` appears twice, both in prose:
`docs/WALLET.md:3` ("LOKAHI and Arniko authorise the action") and `:17` (`action gate LOKAHI:
deterministic policy, fail-closed`). There is no client, adapter, config key, or test. A grep over
the whole tree excluding `node_modules`/`out`/`dist` returns only that file.

The authorization policy that actually runs is `AbundanceBankEngine.evaluateOutboundPolicy`,
`src/bank/engine.ts:641-700`. Six checks, in order:

| Check | Line | Semantics |
|---|---|---|
| Emergency kill switch | 649 | `!entity.killSwitchActive` |
| Per-transaction cap | 656 | `0 < amount <= entity.perTxLimitMicro` |
| Daily spend cap | 663 | `dailySpentMicro + amount <= dailySpendLimitMicro` |
| Treasury solvency | 670 | `balance >= amount` |
| ERC-8004 payee trust | 677 | `payeeReputation >= 70` (hardcoded for payroll: `95`, `engine.ts:1200`) |
| Confirmation of payee | 684 | optional case-insensitive allowlist membership |

That is the entire machine-enforceable spend policy. Note what is absent: any window other than
daily, any per-payee or per-category accumulation, any approver quorum, any time-of-day or
change-of-payee rule, any separation of duties between proposer and approver, and any way for a
customer to add a rule without a code change. `TwoOfThreeCustody`
(`src/custody/two-of-three.ts:95`) can collect a 2-of-3 threshold signature for high-value proposals,
but nothing in `evaluateOutboundPolicy` consults it — the spend decision and the custody approval are
two disjoint paths.

**Sanctions screening** is `ComplianceService.screenSanctions`, `src/compliance/service.ts:582-656`.
It sets `screenedBy` from the presence of `CHAINALYSIS_API_KEY`/`TRM_API_KEY` and then **never calls
either**, matching instead against a literal array of three placeholder strings:

```ts
const sanctionedEntities = ['known sanctioned entity','blocked ltd','sanctioned corp']; // :608-612
```

Everyone else gets `riskScore: 10`, `riskLevel: 'low'`, `details: 'Entity appears clear'` (`:603`,
`:637-638`). `submitKYBApplication` (`:444-520`) consumes that result to set `status`, so a
submission from an arbitrary shell company is accepted as `pending` with a clean screening record.
`STATUS_AND_REMAINING.md:109` and `ENTERPRISE_ROADMAP.md:19` disclose this honestly; the risk is that
`src/compliance/service.ts:1-10` and `:578-581` document the opposite ("calls Chainalysis and/or TRM
APIs", "Immutable audit logging for SOC 2 Type II"), and a diligence reader believes the comment over
the changelog.

**Compliance event store** is an in-memory array capped at 100 000 entries (`:46-50`, `:109-114`).
`COMPLIANCE_EVENT_TTL_MS = 90 days` (`:29`) is declared and never read. `streamEventsToWorm`
(`:170-185`) returns a count and writes nothing. The exported singleton is constructed with a null
ledger — `(null as any) as unknown as LedgerService` (`:784-787`) — so the class's `dbLedger` field is
unusable by design.

**Audit chain** is real but has two defects, covered in §4.

**Rate limiting** is a `Map<string, RateLimitEntry>` in process memory (`:47`, `:230-297`); account
lockout is likewise in memory (`src/bank/auth.ts:391-426`). The "WAF" is four regexes over the URL
plus a scanner user-agent list (`src/compliance/middleware.ts:128-190`).

---

## 1. Policy engine — KEEP, CHANGE, and two ADDs

### 1.1 What we got right: fail-closed external gates

`ArnikoBridge.unavailable()` (`arniko-bridge.ts:38-50`) refuses the spend on timeout, non-2xx, or
unparseable body, and overrides the dev fail-open flag when `NODE_ENV=production` (`:33-36`). The
comment — "Silence is not consent" — is exactly the right doctrine, and it is the property most
often missing in commercial spend-control products, which tend to fail open under load. **KEEP.**

### 1.2 The SOTA for machine-enforceable authorization, as of now

Three credible families, and one that just died:

- **Cedar** (AWS, Apache-2.0, CNCF Sandbox since 2025-10-08). Formally specified and mechanically
  verified — the language spec is proved "deny trumps allow", and the Rust implementation is
  differentially tested against an executable model (AWS, *How We Built Cedar*, arXiv 2407.01688,
  2024-07-01; CNCF project page). Current release **Cedar 4.15, 2026-11-16** (`cedarpolicy.com`).
  It is the engine behind Amazon Verified Permissions, which is itself mid-migration from Cedar 2 to
  Cedar 4, with Cedar 2 policy stores denied authorization from **April 2026** (AWS docs,
  `cedar4-faq.html`) — a useful caution that versioning the policy store is not optional. Cedar has
  crossed into third-party products: MongoDB Atlas uses it for resource policies (AWS OSS blog,
  2026-04-23).
- **OPA/Rego** (CNCF Graduated since 2021-01-29, Apache-2.0). **OPA 1.0 on 2024-12-20**, current
  **v1.22.4 (2026-11-12)**, with `rego.v2` landed in v1.22.0 (2026-10-29). Still the default in
  infrastructure (Gatekeeper, Azure Policy for Kubernetes, GKE Policy Controller) and the reference
  for Rego-based policy-as-code, with 91% of ~150 surveyed orgs running it QA-through-prod.
- **Relationship-based (OpenFGA / SpiceDB)** — Apache-2.0, CNCF Incubating (OpenFGA) and
  AuthZed-led (SpiceDB). Wrong shape for money: they answer "who can see this", not "how much may
  this principal move this window".
- **Cerbos** — Apache-2.0 stateless PDP, YAML policies, CEL conditions, and a `PlanResources` API
  that turns a policy into a database filter; v0.56 in late 2026. The cleanest fit if you want a
  git-reviewed policy directory without embedding a language.
- **oso** is out. `osohq/oso` was **archived 2026-10-22** and its README now states it is "no longer
  maintained"; Oso Cloud was **acquired by Tiny, deal closed 2026-10-01**, with most of the team
  including the founder moving to Temporal (Oso blog 2026-10-06; Cerbos, *Migrating from Oso to
  Cerbos*, 2026-10-21). Do not build a treasury authorization layer on it.

### 1.3 What the fintech market actually uses for "spend at most Y per Z with approvers A"

The commercial pattern in 2026 is a declarative rule object — not a policy language, and definitely
not hand-written application code — with three axes: a **measurement window** (`tx`/`day`/`month`
or a rolling window), a **comparison against a counter**, and an **approver quorum** (`{people:[…], n}`
or `{group:id, n}`). Two shipped examples read in full: PinkWallet's agent-payment rule reference
(`window`, `min`/`max`, `action: allow|ask|block`, `approvers: {group, n}`, first-match-wins, default
block) and Deliverd's approval docs ("above `amount.gt: 1000`, two finance leads must agree", with
budgets tracked separately from rules because "forty small purchases that each pass a rule still stop
at the limit"). Neither is a household name, which is the point: the *shape* has converged even
though the vendors have not. The regulated-bank equivalent is Cerbos/Cedar-plus-your-own-counter, or
a vendor spend-control product.

Two design lessons that transfer directly to us:

1. **Rules and budgets are different objects.** A rule inspects one payment; a budget accumulates.
   Our engine conflates them into `dailySpentMicro` and a cap, which is fine for one window and
   collapses the moment a customer wants "€2k/week to this vendor, €50k/month to this category".
2. **No matching rule means a human decides.** Every product I read defaults to deny-or-escalate,
   not allow. Our `evaluateOutboundPolicy` defaults to allow when every check passes, and the only
   escalation surface is the optional payee allowlist.

### 1.4 Verdict on the bespoke TypeScript gate — CHANGE

**Would a reviewer accept it?** For six fixed checks, yes — with conditions: each invariant pinned by
a test that fails when broken, the full `checks[]` array persisted with the transaction (we already
return it into `policyChecks`, `engine.ts:787`, `:1017`), and no runtime-configurable rules. That is
a defensible design for a single-tenant system, and cheaper than any engine.

It fails on the first enterprise requirement that is not one of those six checks. The moment a
customer says "payroll above $25k needs the CFO plus one independent manager, and new payees need a
48-hour cooling-off period", the answer is a code change, a release, and a redeploy in a system whose
whole selling proposition is that rules are a program the customer can inspect. That is the line:
**reviewers accept bespoke policy for invariants, not for customer-authored policy.**

**Recommendation: embed Cedar** rather than bolt on a service. Concretely, compile policies from
`policy/` in the repo, evaluate with `cedar-wasm` in-process at the same point
`evaluateOutboundPolicy` is called today, and keep the engine as the PEP — Cedar returns
`Deny`/`Allow` with a `determiningPolicies` list that we persist alongside `policyChecks` and a
`policyVersionHash`. Reasons for Cedar over Cerbos/OPA for *this* build: it is a library, not a
service, so the decision stays inside the key-holding process (the property `docs/WALLET.md:24-28`
already argues for); the language is analyzable, so "can these two policies contradict" is a tool
answer, not a code review; and the request/response pair is a natural audit artifact. Reasons against:
Cedar is stateless, so the *counter* (`dailySpentMicro`) stays ours and must be read in the same
transaction as the debit — we already do this, and it must not regress.

**Cost of being wrong.** This build: the six checks are correct, so nothing breaks in a demo; the
exposure is diligence — "where is your policy version history for the transactions in this
statement?" has no answer better than `git log`. Next build: the migration is not the engine, it is
the customers. Once a tenant's contract says "your rules run as written", changing rule semantics
(moving from daily to rolling-24h, or making no-match deny) is a breaking change with notice. Doing it
now, while `evaluateOutboundPolicy` has one caller per payment path and a synthetic transaction
history, is ~2–4 weeks including tests. Doing it after ten tenants is a re-onboarding programme plus a
gap in the audit trail where old decisions were produced by a version of the logic nobody can
reconstruct.

### 1.5 ADD: approver sets and cumulative budgets

Not expressible today. Add two context attributes to the policy input — `dailySpentMicro` (exists) and
`approvals: {count, approvers[], required}` (does not) — and wire `TwoOfThreeCustody` proposal state
into the spend evaluation, so a policy can say `forbid` unless the proposal carries a threshold
signature from the required signer set. The gap is a product blocker: "spend at most Y per Z with
approver set A" is the literal enterprise ask, and we answer it with "our custody module can do 2-of-3
if you call a different endpoint".

**Cost:** today a high-value transfer takes exactly the same path as a $5 x402 micropayment, gated by
a per-tx cap. A customer with a $1M daily cap and no approver rule either can't use us or has to set
the cap low enough to be useless — and an auditor will call a treasury with no separation of duties
between requester and approver a design deficiency, not a policy choice.

### 1.6 CHANGE: delete the "semantic intent audit"

`src/middleware/arniko.ts:6-19` labels two regexes (`rm -rf /`, a fork bomb) as "Semantic Intent
Audit (SOTA v2.0)". That is the single most dangerous line in the compliance surface, not because it
is insecure but because it is a false claim in a security control, and a reviewer who reads it stops
trusting the rest of the file. Keep the patterns as WAF rules if you like; remove the claim.

---

## 2. Sanctions and PEP screening — CHANGE, with ADD for wallets and travel rule

### 2.1 What screening an on-chain treasury actually requires

Three distinct controls, and we currently implement none of them for real:

1. **Name screening** of the legal entity, its beneficial owners, and its officers against OFAC SDN,
   OFSI, EU consolidated, UN, and the other ~40 lists. Necessary, insufficient.
2. **Address screening** of every counterparty wallet before value moves. This is the control that
   matters for us and it is absent from the codebase entirely — there is no address input anywhere in
   `SanctionsScreeningResult` (`src/compliance/types.ts`). For a treasury that pays worker addresses
   from an escrow, paying a sanctioned address is a strict-liability event; knowledge is not an
   element. OFAC's 50 Percent Rule also means an entity can be blocked without appearing on any list,
   so "we screened the name and it wasn't there" is not a defence anywhere in the chain.
3. **Transaction monitoring and rescreening** — continuous, not onboarding-time. TRM/corsa/fluidrwa
   comparisons all treat pre-transaction wallet screening latency (<400 ms at TRM, 184+ chains) and
   daily rescreening as table stakes; Elliptic's differentiator is cross-chain ("holistic") exposure,
   which matters because our escrow path touches more than one chain.

### 2.2 yente and OpenSanctions: production-ready, licence-gated, and not a complete control

Verdict on the technology: **yente is production software** (MIT, the same engine behind
OpenSanctions' hosted API — OpenSanctions, *Should you run the OpenSanctions API yourself?*,
2026-06-25). Verdict on the operating model: **it only counts if you buy the data licence.**
OpenSanctions states plainly that commercial use of the bulk data requires a licence, that
"compliance screening is a commercial use even though it generates no revenue", and that the internal
licence expressly covers KYC onboarding and "integration … into technical solutions for payment
services … to verify the sender and recipient of money transfers"
(`opensanctions.org/docs/commercial/exemption/`, `/licensing/`, T&Cs `…/terms/data/202509/` §4.3).
A reseller licence is required if the data is embedded in a product we sell — which is what a
self-hosted instance serving our customers is.

The operational facts a build plan must absorb, all from the same June 2026 article:

- It needs Elasticsearch or OpenSearch; an under-provisioned heap is the most common reason a
  deployment never finishes indexing.
- Data is republished **several times a day** and yente reindexes in the background; nobody watches
  that for you.
- yente ships roughly monthly; upgrade about every six months, never fall a year behind.
- Getting from "it runs" to production-ready is **days to weeks**, not an afternoon.
- Hosted API is cheapest below roughly **tens of thousands of screenings per month**; self-hosting
  wins on high, sustained volume (daily portfolio rescreening, continuous monitoring).
- Hosted queries are matched in Frankfurt, which is a data-processor relationship under GDPR. If PII
  cannot leave our infrastructure, self-hosting settles it — but check that the constraint is real.

**Procurement answer.** Self-hosted OpenSanctions is accepted by enterprise buyers *when it is
presented as a licensed data feed plus our own screening service*. It fails procurement when
presented as "we built our own screening on free OpenSanctions data" — two reasons a TPRM reviewer
will catch: the free bulk data is non-commercial (`docs/bulk/`), and the buyer's own vendor-risk
process wants a **fourth-party** list, which will now name OpenSanctions. Expect to supply: the
licence, the list refresh SLA, the matching-threshold configuration and tuning evidence, the
false-positive review workflow, and the rescreening cadence. Our repo can supply none of these today.

### 2.3 The regulatory floor, as of this date

- **FATF Rec. 16 / travel rule:** originator and beneficiary information travels with the transfer;
  FATF's recommended threshold is USD/EUR 1,000.
- **EU:** the Transfer of Funds Regulation (Reg. 2023/1113) has applied since **2024-12-30** with **no
  threshold** between CASPs, and requires ownership verification for transfers above **€1,000** to or
  from a self-hosted wallet. MiCA's transitional period **expired 2026-07-01**; ~323 CASPs were
  authorised by July 2026, and unlicensed providers must have stopped serving EU clients.
- **UK:** threshold moved to **£800** on 2026-06-30.
- **US:** FinCEN travel-rule threshold **$3,000** under the BSA.
- **GENIUS Act:** Pub. L. 119-27, signed **2025-07-18**; 1:1 reserves, monthly attestation, licensing
  via OCC/Fed/state. The AML/sanctions machinery arrived as a joint FinCEN/OFAC **proposed rule on
  2026-04-08** (FR doc 2026-06963, published 2026-04-10): a five-element sanctions compliance
  programme (senior-management commitment, risk assessment, internal controls that "identify, block
  and/or reject" transactions, **independent testing and audit**, annual training), standard
  recordkeeping, suspicious-transaction reporting from **$5,000 within 30 days** for primary-market
  activity, and civil penalties up to **$100,000/day**, doubled for knowing violations. Rules take
  effect 12 months after the final rule; the Act's own effective date is the earlier of **2027-01-18**
  or 120 days after implementing regulations are finalised.

The obligation lands on issuers and CASPs, not on a treasury-software vendor. But our customers are
the entities the rule describes, and "independent testing and audit" plus "identify, block and/or
reject" are exactly the two things our compliance module currently simulates. Note the date: this
build could ship before the final rule, and the next build will not.

### 2.4 Verdict — CHANGE

Replace `screenSanctions` with a provider-backed implementation behind the existing type. Two tiers:

- **Name/PEP layer:** OpenSanctions yente, **hosted first** (cheapest below tens of thousands of
  screenings/month, zero ops), self-host when volume or PII residency justifies it, with a data
  licence in either case. Keep our `SanctionsScreeningResult` shape; add `datasetVersion`,
  `listsChecked[]`, `matchScore`, `reviewedBy`, `reviewedAt` — an auditor wants the list version that
  was in force at screening time, and today we record only `screenedAt` (`service.ts:646`).
- **Wallet layer:** one of Chainalysis Address Screening, TRM Wallet Screening, or Elliptic Lens.
  Choose on latency and chain coverage vs. exposure model, not brand: TRM publishes sub-400 ms
  pre-transaction screening over 184+ chains; Elliptic leads on cross-chain exposure; Chainalysis
  leads on investigations and regulator-facing artefacts. Any of the three satisfies a reviewer.

**Cost of being wrong.** This build: a compliance artefact that asserts "no sanctions matches found"
(`service.ts:605`, `:638`) for every entity is worse than no control — it is a statement a customer
may rely on and a regulator may test. If a design partner's diligence reads the file rather than the
roadmap, the finding is "the vendor's screening returns a constant". Next build: the GENIUS-era
programme requires rescreening, tuning evidence, and independent testing; retrofitting a screening
history you never captured is impossible, so the cost is not migration — it is the absence of the
record for every customer onboarded before the change.

### 2.5 ADD: travel-rule data capture

Nothing in the schema carries IVMS-101 originator/beneficiary data. An EU-facing CASP customer cannot
send us a transfer above €1,000 to a self-hosted wallet without the ownership-verification artifact
travelling with it. Add the fields and a `travelRulePayload` on the settlement record, even if the
first version only stores what the counterparty sends.

---

## 3. KYB and business verification — ADD

`submitKYBApplication` (`service.ts:444`) collects the right *fields* — legal name, tax ID,
jurisdiction and date of incorporation, address, beneficial owners, sponsoring member, wind-down
beneficiary — and then "verifies" none of them. There is no registry lookup, no EIN/TIN match, no
document extraction, no ownership-graph computation, no adverse-media check, and no ongoing
monitoring. `reviewKYBApplication` is a manual approve with no evidence attached.

What a real integration requires, from the 2026 vendor documentation:

- **Entity existence and standing** against the incorporation registry: legal name, DBA, entity type,
  formation date, good standing, registered agent, officers (Middesk's core report). Middesk does
  **not** natively run UBO KYC against all global beneficial owners — the industry write-ups are
  explicit that FinCEN beneficial-ownership compliance requires layering a KYC provider on top
  (fintechspecs, *Alloy vs Middesk*, 2026-07-17).
- **UBO identification plus individual KYC**, with the 25% ownership threshold and at least one
  control person — Persona does this inside one case (business verification, UBO collection with
  configurable threshold, per-owner KYC sub-flows, adverse media, manual review queue); Coinbase's own
  flow is the same shape: entity documents, ID for every 25%+ owner plus one control person, W-9
  (Coinbase Business verification requirements; `docs.cdp.coinbase.com/get-started/initial-setup` —
  note CDP gates **custodial** APIs on full business verification, which is the precedent for a
  treasury product).
- **Orchestration and perpetual KYB** if you expect to swap vendors or rescreen on change: Alloy
  fronts 300+ data partners and markets continuous ownership monitoring.
- **Document evidence retained**: extraction results, registry responses, and the reviewer's decision
  need to sit with the application, because that bundle is what a BSA/AML examiner samples.

**Verdict: ADD.** Persona or Middesk for entity+UBO with Alloy as the orchestration layer if vendor
churn is expected. Cheapest credible path for this build: Middesk for entity + Persona inquiry for
each UBO's identity, wired behind the existing `KYBApplication` type so the workflow and API surface
do not change.

**Cost of being wrong.** This build: `POST /api/bank/kyb` exists and returns `pending` for any input,
including three hardcoded sanctions strings. A design partner onboarding their own shell entity would
pass. Next build: KYB is the gate that makes every later control meaningful — 2-of-3 custody of a
treasury owned by an unidentified entity is not custody, and an examiner will treat onboarding without
verification as the root finding that invalidates the rest of the programme. Deleting the stub from
the API surface before any external pilot is worth more than any other single change in this
document, because it removes a false positive from the compliance record.

---

## 4. Audit log — KEEP the chain, CHANGE its verification, ADD the anchor

### 4.1 The state of the art on tamper-evidence

- **AWS QLDB is gone.** End of support **2025-07-31**; AWS's recommended replacement is **Aurora
  PostgreSQL** with a history table, and AWS says outright that Aurora has no cryptographic
  verifiability — the tamper-evidence becomes your code (AWS QLDB docs, ledger-management;
  InfoQ 2024-07-26; AWS, *Migration from Amazon QLDB*, 2024-10-08; KodaApps, 2026-10-31). Useful
  confirmation that our Postgres-plus-hash-chain architecture is now the mainstream answer, not a
  compromise.
- **immudb** is alive but awkward: v1.11.2 (2026-09-02), while **v2.0.0-RC1 has sat in RC since
  2025-05-20**, and the licence is **BUSL 1.1** (source-available, not open source). BUSL is
  disqualifying for a distributed Apache-2.0 product per the repo's own dependency rule
  (`AGENTS.md`), so immudb is out on licence before it is out on maturity.
- **Transparency logs** are the reference design for "prove nothing was omitted": Sigstore **Rekor v2
  reached GA on 2025-10-10**, rebuilt on the tile-backed `tessera` log to cut operating cost, with log
  shards distributed via TUF. The IETF's SCITT architecture standardised the general case as
  **RFC 9943, published 2026-06-30** (Proposed Standard) — an append-only verifiable data structure,
  a signed statement, and a receipt proving inclusion, which is exactly the primitive a financial
  audit trail wants and exactly what a bare hash chain cannot provide.
- **What an auditor actually checks** (all from practitioner write-ups that match the AICPA criteria):
  hash algorithm SHA-256 or better; the hash input covering *every* field, not a subset; a **scheduled
  verification job with a last-run time and an alert destination**; **atomicity of the prev-hash read
  and the write** (transaction isolation, locking — "if there's a race window, an attacker with DB
  access can insert an event between read and write and break the chain's ordering"); retention for
  the full period (12 months floor, 24 common); access control such that no DBA can write the table;
  and a documented tampering-response runbook. Also stated flatly: chaining is **tamper-evident, not
  tamper-proof**, and should be paired with append-only storage plus a signature over the chain head.

### 4.2 Our implementation against that list

| Requirement | Ours | Verdict |
|---|---|---|
| SHA-256, full-field input | `computeRowHash` covers prev_hash+id+entity+actor+action+outcome+detail+timestamp (`src/db/ledger.ts:182-185`) | OK, though it omits any payload/`metadata`, so anything outside those fields is mutable |
| Chain actually linked | **No.** The integrity view (`src/db/migrations/003_audit.sql:31-47`) recomputes each row's hash *using that row's own stored `prev_hash`*, then compares. It never checks `row.prev_hash == row_prev.row_hash` | **Defect** |
| Atomic append | `SELECT MAX(seq)` then `INSERT`, no lock, no unique constraint on `seq` (`ledger.ts:441-458`). Two concurrent writers compute the same seq and the same prev hash | **Defect** |
| Scheduled verification with evidence | `verifyChainIntegrity()` exists (`:462-479`) but no job, no schedule, no alert, no route | **Gap** |
| Agentless in-memory fallback | `engine.recordAudit` writes to the DB fire-and-forget and logs a warning on failure (`engine.ts:539-545`) — the audit row can vanish while the payment succeeds. `startup-guard.ts:23` warns on in-memory mode | **Gap** |
| Independent WORM copy | `streamAuditToWorm` returns a count (`ledger.ts:482-489`); `IpfsAuditWorm.export` without a client returns a **fabricated CID** `bafy-abundance-…` (`src/audit/ipfs-worm.ts:76-80`) | **Gap** |
| Signature over the head / external anchor | none | **Gap** |
| Retention | none enforced; no partition/archive policy | **Gap** |

Two defects are worth spelling out because they are cheap to fix and fatal in an audit:

**(a) The Postgres chain verification is circular.** Because the view trusts the row's stored
`prev_hash`, rewriting the entire table with recomputed hashes passes verification. The in-memory
implementation (`ledger.ts:462-471`) is stronger than the production one, which is backwards. Fix:
`LAG(row_hash) OVER (ORDER BY seq)` must equal `prev_hash`, and the check must live in the same view.

**(b) The append is not atomic.** Take a Postgres advisory lock (`pg_advisory_xact_lock`) or a single
`INSERT … SELECT prev row` inside `SERIALIZABLE`, add `UNIQUE(seq)`, and make the audit write
synchronous with the payment in the same transaction — not fire-and-forget. An auditor's question is
literally "show me the transaction isolation and locking strategy", per the same practitioner list.

### 4.3 Verdict

**KEEP** the hash-chained table as the primary record — it is the pattern AWS now recommends and it is
already built. **CHANGE** verification and append atomicity as above. **ADD** three things, in this
order by value: (1) a signed chain head published daily to S3 Object Lock (compliance mode) or a
tile-backed transparency log, which converts "we say it wasn't altered" into evidence that survives a
compromised database; (2) a cron verification job with alerting and an incident runbook, because the
job's *run history* is the SOC 2 evidence; (3) real WORM export — delete the fabricated-CID branch,
which is the kind of thing that turns a demo into a misstatement.

**Cost of being wrong.** This build: nothing, if nobody looks. Next build: an auditor who understands
hash chains asks for the verification schedule and the isolation level in the first hour; both answers
are currently "there is no job" and "read-then-write with no lock". No migration recovers a missing
anchor for a past period, so the fix is cheap today and impossible retrospectively — the same argument
as §2.4.

---

## 5. SOC 2 — ADD; the folder is not a control set

### 5.1 What it costs and requires in 2026

- **Audit fee:** Vanta's own guide $10k–$50k; Drata's Type II $12k–$20k for SMB, Type I
  $7.5k–$15k; specialist SOC firms $15k–$50k for larger scopes; regional $30k–$80k; Big Four
  $65k–$200k+.
- **Platform:** Secureframe is the only one printing a number (`Fundamentals` from $7,500/yr); Vanta
  and Drata are quote-only with widely reported entry prices $14k–$15k and Vendr medians $20k–$27k.
- **All-in first Type II at 10–50 people:** roughly **$30k–$60k** (platform $14k–$25k, audit
  $12k–$20k, pentest $5k–$20k), with modelled ranges $31k–$105k and $35k–$120k depending on readiness.
  Year two is typically 60–80% of year one.
- **Timeline:** the observation window is 3, 6, or 12 months depending on the buyer — the report is a
  statement about a period, so the clock starts when the controls are actually running, not when you
  buy the platform.

### 5.2 What the platforms need from the codebase

Vanta/Drata/Secureframe work by continuously querying your infrastructure and ticketing, not by
reading your source. The integrations that produce the bulk of the evidence, and what each one implies
for us:

| Evidence | Source | Do we have it |
|---|---|---|
| Change management, reviewed PRs, no direct main pushes | GitHub | Partly — branch protection is a repo setting, and CI exists |
| Access reviews, least privilege, MFA/SSO on every tool | Google Workspace/Okta + cloud IAM | Not yet; no SSO in the product, no IdP |
| Encryption in transit and at rest | AWS/GCP config | In transit depends on deployment; at rest is Postgres default — need explicit KMS and evidence |
| Backup + **restore testing** with dated RTO/RPO | Cloud provider | No. `docker-compose.yml` mounts a named volume; no backup job, no restore test, no RTO/RPO stated |
| Logging/monitoring with alert routing | CloudWatch/Datadog/PagerDuty | Prometheus metrics exist (`src/metrics/registry.ts`); no alert routing, no on-call |
| Vulnerability management with SLAs and evidence of remediation | Dependabot/CI | CI exists; `STATUS_AND_REMAINING.md:121` admits open dependency advisories |
| Vendor management (fourth parties named, reviewed annually) | Manual | No register — and §2.2 shows OpenSanctions will be a fourth party |
| Incident response plan tested | Manual + tabletop | No |
| Policies (12+ documents), background checks, security training, annual pentest | Manual | No |

### 5.3 Is `src/compliance` a control set or theatre?

It is neither — it is logging code that names SOC 2 controls in comments. `recordSOC2Control`
(`service.ts:690`) lets the application write its own "tested: true, passed: true" evidence into the
same in-memory array the application can also clear. An auditor does not accept a control that the
audited system attests to itself; CC7.2 evidence comes from the monitoring system, sampled over the
period. Worse, the enum of "SOC 2 control events" and `getComplianceSummary` create an impression of a
programme where there is no policy document, no owner, no reviewer, and no retention.

**Verdict: ADD.** Buy a readiness platform (Secureframe at $7.5k if price is the constraint, Vanta or
Drata if the buyer recognises the trust centre) and treat every row in §5.2 as engineering work with an
owner. **KEEP** the hash-chained audit log and the compliance event model as *inputs* to that programme
— they are the two things the platform cannot generate for you. **CHANGE** `recordSOC2Control` to
describe what it is (a mapping annotation) or remove it, and delete
`ComplianceService(… null as any …)`. Claiming an auditor-facing control surface that is a `Map` is the
specific failure mode a diligence team is trained to find.

**Cost of being wrong.** This build: an enterprise pilot will hand over a security questionnaire and
the answers to CC6/CC7/A1 will be "planned". That is survivable for design partners, fatal for a
regulated buyer. Next build: 3–12 months of observation before the first report, so starting the
controls six months late delays the first Type II by six months — and the product cannot be sold into
a bank without it.

---

## 6. Runtime and infrastructure — CHANGE rate limiting, ADD the platform basics

### 6.1 In-process rate limiting is a real defect

`ComplianceService.checkRateLimit` (`:230-297`) keeps counters in a per-process `Map`. With N
instances behind a load balancer, each client gets `N × maxRequests` per window, and the temporary
block in `blockedUntil` is invisible to the other instances — so the invariant "a temporary block
survives request-window rollover" (which `AGENTS.md` lists as security-critical #6) holds per-process
only. The same shape applies to account lockout (`auth.ts:391-426`): an attacker with 5 attempts per
instance per minute has 5N.

The ecosystem answer is settled. Hono ships no rate limiter in core — there is an open issue for an
official middleware with Redis and memory backends (`honojs/hono` #5018), and the community packages
are `@hono-rate-limiter/redis` (JSR) and Upstash's `@upstash/ratelimit` with `slidingWindow`,
multi-region `MultiRegionRatelimit`, and dynamic limits. For a treasury, the token bucket must be
authoritative and shared:

**CHANGE:** Redis/Upstash sliding-window or token bucket keyed on `api_key:` / `ip:` / `entity:`, with
the same `blockedUntil` semantics; Postgres-backed fallback if you refuse a new dependency. Redis
Lua guarantees the read-modify-write atomicity the current `Map` gets for free in one process and
loses across many. Move lockout counters to the same store.

**Harden the edge.** Cloudflare (WAF, bot management, rate limiting rules) or an API gateway in front
of Hono, and drop the hand-rolled WAF regexes (`compliance/middleware.ts:128-190`) to a monitoring
role. Two reasons: they scan the full URL including query strings for `select … from`, so a legitimate
search parameter returns 403; and they are trivially bypassed by encoding the payload in a JSON body,
which is where our API actually puts input.

**Cost of being wrong.** This build: the single-instance `docker-compose.yml` hides it completely, so
it will be discovered in the first HA deployment — as a security finding during a pentest, most
likely. Next build: an enterprise deployment is multi-instance by definition (AZ spread is in every
availability commitment), so the control silently degrades to N× at exactly the moment it matters.

### 6.2 The rest of what blocks an enterprise deployment

- **No HA story.** `docker-compose.yml` is one Postgres with a named volume and one app container,
  hardcoded `postgres:postgres` credentials, no TLS, no replicas, no failover. A treasury needs
  primary + synchronous standby, automated failover, and PITR (WAL archiving to object storage).
- **No backup, no RPO/RTO, no restore test.** SOC 2 A1.2/A1.3 require backups that alert on failure,
  an offsite/immutable copy, a **dated restoration test** whose duration validates the RTO, and an
  annual tabletop exercise. Nothing here produces any of that. Pick numbers and publish them:
  RPO ≤ 5 min (PITR), RTO ≤ 1 h for the API, and a documented ledger-only recovery path.
- **Secrets.** `.env`/`process.env` throughout (`arniko-bridge.ts:28-29`, `compliance/service.ts:590-597`,
  `ledger.ts:541`). Need KMS/Vault with envelope encryption, per-environment separation, and rotation
  for the provider keys (Chainalysis/TRM/yente, RPC, JWT signing — `auth.ts` uses `jose`, so at least
  rotate the signing key with a `kid` and an overlap window; a rotation with no overlap is a global
  logout and a refused-payment event).
- **Key rotation for treasury keys** is a separate, harder problem: rotation must be possible without
  losing historical signature verifiability, which means keeping old public keys and the custody
  policy version that authorised each signature. Tie this to the `policyVersionHash` from §1.4 so the
  pair (policy, key) is reconstructable per transaction.
- **Deployment provenance.** Sign images and publish attestations (cosign/Rekor v2, GA since
  2025-10-10) — cheap now that Rekor v2 is cheaper to run, and it is the kind of evidence a technical
  diligence team uses to establish that what they audited is what is deployed.

---

## 7. Adjudication summary

| # | Decision | Verdict | One-line action |
|---|---|---|---|
| 1 | Bespoke TS spend policy | **CHANGE** | Embed Cedar (`cedar-wasm`) at `evaluateOutboundPolicy`; persist `policyVersionHash` + `determiningPolicies`; keep engine as PEP |
| 1a | Arniko fail-closed gate | **KEEP** | Correct doctrine ("silence is not consent"); add a decision log |
| 1b | "Semantic intent audit" regexes | **CHANGE** | Delete the claim, keep the patterns as WAF rules |
| 1c | Approver sets / cumulative budgets | **ADD** | `approvals{count,required}` attribute; wire `TwoOfThreeCustody` into the spend decision |
| 2 | Simulated sanctions screening | **CHANGE** | Real provider behind the existing type; record `datasetVersion`, `listsChecked[]`, reviewer |
| 2a | yente self-hosted | **KEEP with data licence** | Start hosted (cheapest below ~tens of thousands/month), self-host for volume/PII; expect a fourth-party review |
| 2b | Wallet/address screening | **ADD** | Chainalysis / TRM / Elliptic pre-transaction, every counterparty address |
| 2c | Travel-rule capture | **ADD** | IVMS-101 fields + `travelRulePayload` on settlement (EU TFR: no threshold, €1,000 self-hosted ownership check) |
| 3 | KYB stub | **ADD** | Middesk (entity+standing) + Persona (UBO KYC) or Alloy for orchestration; remove the stub from the API before pilots |
| 4 | Hash-chained audit table | **KEEP** | It is now the mainstream answer (QLDB retired 2025-07-31, AWS points at Postgres) |
| 4a | Chain verification (Postgres view) | **CHANGE** | Check `LAG(row_hash) = prev_hash`; today the check is circular and a full-table rewrite passes |
| 4b | Append atomicity | **CHANGE** | Advisory lock or `SERIALIZABLE` + `UNIQUE(seq)`; make the audit write synchronous with the payment |
| 4c | Independent anchor | **ADD** | Daily signed chain head to S3 Object Lock (compliance mode) or a Rekor-v2-class log; scheduled verify job with alerting |
| 4d | WORM export | **CHANGE** | `streamAuditToWorm` is a counter; `IpfsAuditWorm` fabricates a CID when unconfigured (`ipfs-worm.ts:76-80`) |
| 5 | SOC 2 / "compliance folder" | **ADD** | Buy a readiness platform; 3–12 month observation window starts when controls run, not when purchased |
| 5a | `recordSOC2Control` self-attestation | **CHANGE** | Remove or rename to a mapping annotation; delete the `null as any` ledger singleton |
| 6 | In-process rate limiting + lockout | **CHANGE** | Redis/Upstash sliding window keyed on key/IP/entity; same store for lockout |
| 6a | Hand-rolled WAF | **CHANGE** | Cloudflare/API gateway in front; keep regexes as monitors only |
| 6b | HA, backup, RPO/RTO, secrets, key rotation | **ADD** | PITR + standby, dated restore test, KMS/Vault, `kid`-based JWT rotation |

### What to do first, if only three things get done

1. **Delete or replace the sanctions stub and the KYB auto-accept.** They are the only two items here
   that can produce a false statement in a compliance record today, and both are small diffs.
2. **Fix the Postgres chain check and the append atomicity.** Two files, no external dependency, and
   they convert the audit log from decorative to evidentiary.
3. **Move rate limiting and lockout to Redis.** One dependency, and it removes a defect that is
   invisible until the system is deployed the way a customer will deploy it.

### Known unknowns

I did not verify (and did not need to): current list membership or refresh cadence of any specific
sanctions dataset; the exact commercial terms OpenSanctions quotes (pricing is not published); whether
`cedar-wasm`'s current build tracks Cedar 4.15 (check before committing to the embedding plan — the
fallback is a Cerbos sidecar, which changes §1.4's latency argument but not its verdict); and Vanta's
or Drata's 2026 pricing, which is quote-only and only second-hand in the sources above.

---

## Sources

All read 2026-11-27 unless dated otherwise.

**Policy engines**
- AWS, *How We Built Cedar: A Verification-Guided Approach* — https://arxiv.org/html/2407.01688 (2024-07-01)
- CNCF Cedar project page (accepted 2025-10-08, Sandbox) — https://www.cncf.io/projects/cedar/
- Cedar 4.15 release note — https://cedarpolicy.com/ (2026-11-16)
- AWS, *Amazon Verified Permissions vs Cedar* and Cedar 2→4 migration FAQ — https://docs.aws.amazon.com/verifiedpermissions/latest/userguide/terminology-differences-avp-cedar.html, …/cedar4-faq.html
- AWS OSS blog, *MongoDB Atlas and Cedar-Based Resource Policies* — https://aws.amazon.com/blogs/opensource/decoupling-authorization-at-scale-mongodb-atlas-and-cedar-based-resource-policies/ (2026-04-23)
- AWS Security blog, *Migrating from Open Policy Agent to Amazon Verified Permissions* — https://aws.amazon.com/blogs/security/migrating-from-open-policy-agent-to-amazon-verified-permissions/ (2025-11-05)
- OPA v1.0.0 — https://github.com/open-policy-agent/opa/releases/tag/v1.0.0 (2024-12-20); v1.22.0 (rego.v2) — …/releases/tag/v1.22.0 (2026-10-29); v1.22.4 — (2026-11-12)
- CNCF OPA (Graduated 2021-01-29) — https://www.cncf.io/projects/open-policy-agent-opa/
- `osohq/oso` archived — https://github.com/osohq/oso/ ; Oso blog, *Oso Cloud has been Acquired by Tiny* — https://www.osohq.com/blog (2026-10-06); Cerbos, *Migrating from Oso to Cerbos* — https://www.cerbos.dev/blog/migrating-from-oso-to-cerbos (2026-10-21)
- Authorization comparison, OpenFGA 1.22 / SpiceDB 1.56.2 / Cerbos 0.56 — https://revisit.tech/blog/authorization-in-2026-revisit-openfga-spicedb-and-cerbos-before-you-hard-code-another-permission-check/ (2026-10-14)
- Spend-rule shapes: https://pinkwallet.com/agentic/developers/policy-rules-reference/ ; https://deliverd.dev/docs/developers/agent-spending

**Sanctions / KYB / travel rule**
- OpenSanctions, *Should you run the OpenSanctions API yourself?* — https://www.opensanctions.org/articles/2026-06-25-should-you-run-the-opensanctions-api-yourself/ (2026-06-25)
- OpenSanctions commercial exemption and licensing — https://www.opensanctions.org/docs/commercial/exemption/ ; https://www.opensanctions.org/licensing/ ; T&Cs https://www.opensanctions.org/docs/terms/data/202509/
- `opensanctions/yente` — https://github.com/opensanctions/yente
- Chainalysis / TRM / Elliptic capabilities — https://corsa.finance/compare/chainalysis-vs-trm-vs-elliptic ; https://www.fluidrwa.com/blog/chainalysis-vs-trm-vs-elliptic-blockchain-analytics (2026-10-02)
- EU TFR / MiCA / UK threshold — https://www.meshpay.com/blog/wallet-ownership-verification-requirements-by-jurisdiction ; https://nhimg.org/crypto-travel-rule-guide (checked 2026-10-27) ; MiCA transition end https://www.penning.io/learn/articles/state-of-mica-july-2026
- GENIUS Act text, Pub. L. 119-27 (2025-07-18) — https://www.congress.gov/bill/119th-congress/senate-bill/1582/text
- FinCEN/OFAC NPRM fact sheet — https://www.fincen.gov/system/files/2026-04/FactSheet-PPSI-program-NPRM.pdf (2026-04-08); FR notice https://www.federalregister.gov/documents/2026/04/10/2026-06963/… (2026-04-10); penalties and analysis https://www.morganlewis.com/pubs/2026/04/genius-act-aml-cft-and-sanctions-framework-key-compliance-requirements-for-stablecoin-issuers
- Effective date — https://www.paxos.com/blog/genius-act
- OFAC 50 Percent Rule — https://ofacblockedfundslawyers.com/ofac-screening-requirements/
- Middesk owners/officers — https://docs.middesk.com/verify-business/owners-officers ; Middesk vs Alloy on UBO coverage — https://fintechspecs.com/blog/alloy-vs-middesk-kyb-platform-comparison/ (2026-07-17)
- Persona KYB (25% rule, UBO KYC in-case) — https://fintechspecs.com/blog/persona-vs-middesk-kyb-banks-credit-unions/ (2026-10-16)
- Coinbase CDP initial setup / business verification — https://docs.cdp.coinbase.com/get-started/initial-setup ; https://help.coinbase.com/en/coinbase/other-topics/business/business-overview

**Audit and assurance**
- QLDB end of support and Aurora replacement — https://docs.aws.amazon.com/qldb/latest/developerguide/ledger-management.html ; https://www.infoq.com/news/2024/07/aws-kill-qldb/ ; https://aws.amazon.com/blogs/database/category/database/amazon-quantum-ledger-database/ (2024-07-18) ; https://www.kodaapps.com/learn/amazon-qldb-end-of-support-alternatives/ (2026-10-31)
- immudb v1.11.2 / v2.0.0-RC1 / BUSL 1.1 — https://github.com/codenotary/immudb/releases ; https://github.com/codenotary/immudb/blob/master/LICENSE
- Rekor v2 GA — https://blog.sigstore.dev/rekor-v2-ga/ (2025-10-10)
- RFC 9943 (SCITT architecture, Proposed Standard) — https://www.rfc-editor.org/info/rfc9943/ (2026-06-30)
- Auditor expectations for tamper-evident logs — https://usecorelink.com/blog/tamper-evident-audit-logs (2026-04-18) ; SOC 2 CC7.2 — https://auditrails.io/en/compliance/soc-2-audit-logging
- SOC 2 cost, 2026 — https://justinmckelvey.com/blog/vanta-vs-drata ; https://www.trycomp.ai/soc-2-cost ; https://cavanex.com/blog/soc-2-compliance-cost-2026 ; Secureframe pricing https://secureframe.com/pricing (read 2026-11-03)
- SOC 2 A1.2/A1.3 backup and restore-test evidence — https://truvocyber.com/blog/soc2-backup-dr-on-prem ; https://axipro.co/business-continuity-plan-testing-soc-2/

**Runtime**
- Hono official rate-limit middleware issue — https://github.com/honojs/hono/issues/5018 ; `@hono-rate-limiter/redis` — https://jsr.io/@hono-rate-limiter/redis
- Upstash Ratelimit (sliding window, multi-region, dynamic limits) — https://upstash.com/docs/redis/sdks/ratelimit-ts/features
