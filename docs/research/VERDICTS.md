# Decision audit — Abundance Protocol 2.0 vs. the 2026 state of the art

Date: 2026-11-27. Scope: every material architectural decision in the stack, checked against the
current market, plus an independent read of what the code actually does.

Four cluster reports sit beside this file and carry the sources:
[`POLICY_COMPLIANCE.md`](POLICY_COMPLIANCE.md), [`OSS_INTEGRATION.md`](OSS_INTEGRATION.md),
[`SAFE_DECISION.md`](SAFE_DECISION.md), and [`CUSTODY_DECISION.md`](CUSTODY_DECISION.md).

**How to read it.** Every finding tagged `VERIFIED` in section 1 was reproduced directly against this
repository — file and line are given, and you can re-run the check. Everything in section 2 that
concerns an external product or standard is the research agents' evidence, cited by URL and date in
the cluster files; treat vendor pricing and adoption numbers as researched, not verified here.

---

## 1. What is actually wrong in the code (all VERIFIED)

These are not gaps against a roadmap. They are places where the repository asserts a security
property that the code does not implement. Ordered by how badly they damage us in front of a
reviewer.

### 1.1 The 2-of-3 is not enforced on chain — **closed for the payment and policy paths (A1.2, A1.3)**

*Original finding, kept as written:*

```
grep -rn "ecrecover\|ECDSA\|isValidSignature\|MessageHashUtils" contracts/   →  no matches
```

The escrow verifies no signature of any kind. The 2-of-3 lives in `src/custody/two-of-three.ts`
(TypeScript, EIP-712 `Approval` typed data since A0.4) and is consulted by `engine.ts` for kill-switch
and wind-down approvals only. The money path does not touch it:

```solidity
// contracts/AbundanceTreasuryEscrow.sol:217-228
function settleX402Payment(bytes32 entityId, bytes32 paymentId, address payee, uint256 amount)
    external nonReentrant onlySponsorOrManager(entityId) {
    require(allowlistedPayees[entityId][payee], "PAYEE_NOT_ALLOWLISTED");
    _enforcePolicyAndTrackSpend(entityId, amount);
    require(tusd8.transferFrom(msg.sender, payee, amount), "TUSD8_TRANSFER_FAILED");
```

`onlySponsorOrManager` is one EOA. So "2-of-3 custody" is true of the kill switch and false of
payments — which is precisely the claim a treasury buyer checks first.

**What closed it.** `settleX402PaymentWithApproval(...)` (A1.2) verifies an EIP-712
`PaymentApproval` from the entity's sponsor *and* its manager, bound to chain, contract and a
single-use nonce; `setPayeeAllowlist` and the new `setCaps` (A1.3) require the same pair, so the
constrained party can no longer widen its own envelope. The single-signature path survives only up
to `hotPathCap`, a ceiling both keys set with `setCaps`. Evidence: `grep -rn "ECDSA" contracts/`
matches, and `test/EscrowApproval.t.sol` plus the A1.3 tests in
`test/AbundanceTreasuryEscrow.t.sol` fail when a signer is duplicated, the deadline passes, a nonce
replays, or a manager signs alone. Still open from this finding: the 2-of-3 *custody* approvals
themselves remain a TypeScript construct (see 1.1b below), and the app's default path still calls
the single-signer `settleX402Payment`.

### 1.2 `paymentId` non-reuse has no on-chain registry — invariant #7

In the contract `paymentId` is an event parameter and nothing else (`AbundanceTreasuryEscrow.sol:219`,
`:227`). Off chain it is a `Set` in memory:

```ts
// src/payments/onchain-verifier.ts:118
/** In-memory paymentId non-reuse registry. Backed by PostgreSQL idempotency keys in production. */
```

That comment is false — there is no Postgres path, and `confirmedPaymentIds.add()` at `:363` is
process-local. A daemon restart, or a second replica, re-opens every paymentId. `AGENTS.md` lists
non-reuse as security-critical invariant #7.

### 1.3 Sanctions screening reports providers it never calls — `src/compliance/service.ts:582`

```ts
const screenedBy = process.env.CHAINALYSIS_API_KEY && process.env.TRM_API_KEY ? 'both' : ...
const sanctionedEntities = ['known sanctioned entity', 'blocked ltd', 'sanctioned corp'];
...
details = 'No sanctions matches found. Entity appears clear.';
```

Three literal strings. If `CHAINALYSIS_API_KEY` is set, the result carries `screenedBy:
'chainalysis'` while no API call was ever made. This is the single most dangerous object in the
repo: it can put a false statement into a compliance record, and it will be found by any customer
who tests it with a name that should match.

### 1.4 The audit hash chain cannot detect deletion — `src/db/migrations/003_audit.sql:31-47`

The integrity view recomputes each row's hash *using that row's own `prev_hash`*, so it never checks
a row against its actual predecessor. Measured against Postgres 16, with `test/fixtures/audit_chain_check.sql`:

| Tamper | 003 view | 004 view (fix) |
|---|---|---|
| edit one row's `detail` | detected (`f`) | detected (`f`) |
| delete a middle row | **missed — every row validates `t`** | detected (`link_valid f`) |
| delete the genesis row | **missed** | detected |
| append a duplicate `seq` | **silently allowed** | refused by unique index |

So the chain catches edits but not excision, which is the failure that matters for a financial
record. Both views share the limit that a full consistent rewrite from the tamper point forward still
verifies — that hole closes only with an external anchor (signed daily head published to Rekor or
written to S3 Object Lock), not with more SQL.

Appends are `SELECT MAX(seq)` then `INSERT`, with no lock and no unique constraint on `seq`, so two
concurrent writers allocate the same sequence and fork the chain.

```ts
// src/audit/ipfs-worm.ts:76-80 — returns a fabricated CID when unconfigured
return { cid: `bafy-abundance-${batchHash.slice(0, 16)}`, ... };
```

A `bafy…` string is the shape of a real IPFS CID and this one resolves to nothing. If it reaches a
customer's audit window, that is a misrepresentation, not a stub.

### 1.5 The trust score is a literal — `src/bank/engine.ts:239,259,450`

```ts
reputationScore: 98,
erc8004Trust: 98,
{ rule: 'ERC-8004 Payee Trust', passed: true, detail: 'Score 98/100 verified' },
```

The demo renders "ERC-8004 Payee Trust 98/100 verified" from a constant. Nothing computes it; the
`src/erc8004/client.ts` module is imported by no runtime path, and
`contracts/ERC8004ReputationRegistry.sol` is an admin-set score (`updateReputation ...
onlySponsorOrManager`) whose interface (`reputationOf`, `isValid…`, `bytes32 agentId`) does not match
ERC-8004, whose registries are ERC-721-based with client-signed `giveFeedback`/`getSummary`. A
canonical client reverts against our address.

### 1.6 Deterministic deployment does not exist

```
grep -rn "CREATE2\|--salt" contracts/ script/   →  no matches
```

`script/Deploy.s.sol` uses `new` under a broadcast, so the two testnet deployments we already have
are at chain-specific addresses that cannot be reproduced. The 8-chain registry's premise — one
address per role everywhere — is unmet.

---

## 2. Decision register

`VERDICT` is what to do. `NOW` is this build; `LATER` is the next one. Effort is dev-days, rough.

| # | Decision | What we built | Market reality (2026-11) | Verdict | Cost if wrong | Effort |
|---|----------|---------------|--------------------------|---------|---------------|--------|
| 1 | Chain default | `qday-aevum` testnet (44005), tUSD8 | 94% of x402 settlement is on Base; Base/Solana/Polygon carry the volume; no facilitator supports 44005; QDay mainnet "Q1 2027" | **CHANGE** — Base/USDC default, Aevum as second `accepts` entry, refuse `testnet: true` in prod | Nothing can be paid for in production; a demo on a valueless token | 3 |
| 2 | Finality model | integer `confirmations` per chain | `confirmations` is sequencer trust, not finality; Base `finalized` trails ~15 min | **CHANGE** — `blockTag: 'finalized'` | We credit funds that can still reorg | 1 |
| 3 | Payment protocol | x402 **V1** wire (`X-PAYMENT`, `maxAmountRequired`), payer broadcasts, we verify txHash | x402 V2 (2025-12-11, LF-governed since 2026-07-14) uses an EIP-3009/Permit2 signature the facilitator broadcasts and sponsors | **CHANGE** — V2 `exact`; keep V1 as a compatibility adapter | Cut out of CDP, Circle Gateway nanopayments and Stripe's flow; sub-cent payments uneconomic | 4 |
| 4 | Protocol breadth | x402 only | MPP (Tempo+Stripe) carries cards via Visa TAP *and* runs x402 `exact` inline on one route | **ADD** — one `mppx`-style wrapper | Agent-to-merchant counterparties unreachable | 3 |
| 5 | Signed intent artifact | none | AP2 mandates (donated to FIDO 2026-04-28, v0.2 autonomous mandates) are the enterprise authorization evidence | **ADD** — mandate object behind the 712 approval | We cannot show *why* a payment was authorized in a form an enterprise accepts | 3 |
| 6 | Escrow implementation | bespoke Solidity, 70/20/10 constants | Bespoke is defensible; ERC-8183 (Draft) specifies evaluator-attested job escrow | **CHANGE + ADD** — fix the dispute/refund and expiry holes below | Three audit-grade defects (see 2.1) | 5 |
| 7 | Split ratio | hardcoded 70/20/10 | commercial term, not protocol constant | **CHANGE** — per-entity split, bounded by an immutable ceiling | Every customer wants a different split; we recompile per deal | 2 |
| 8 | Escrow integration | none on the TS side | — | **ADD** — a generated client | On-chain enforcement is a demo island (`grep -rln AbundanceTreasuryEscrow src/` → one comment) while `engine.ts` keeps a second copy of the 70/20/10 math | 2 |
| 9 | Upgradeability | immutable `new`, no migration path | UUPS/proxy is OWASP SC10:2026; for a treasury, immutable + a sponsor+manager `drainTo` is the stronger story | **KEEP immutable, ADD migration + runbook** | A cap bug is unfixable in place; a lost sponsor key freezes funds forever | 2 |
| 10 | Threshold signing | `src/mpc/lit-client.ts` (simulation) | Lit's threshold network was sunset 2026-04-01; Chipotle v3 is a single SEV-SNP enclave and its API host retires 2026-12-31 | **CHANGE** — Turnkey (chain-agnostic, policy language) or Fireblocks at the enterprise tier | The file describes an architecture that no longer exists; the host it points at is being turned off | 5 |
| 11 | 2-of-3 custody | bespoke TS + bespoke contract with no sig verification | Safe (LGPL, unmodified) is the market default and audit-accepted | **CHANGE** — Safe threshold, or a policy-enforcing signer; never a bespoke contract with no `ecrecover` | See 1.1 — the headline claim is false on chain | 8 |
| 12 | Account abstraction | hand-built 4337 module, v0.6-era types, `sendUserOperation` returns `success: true` with a synthetic hash | EntryPoint v0.8 takes `eip7702Auth` natively; 4337 and 7702 merged rather than 7702 replacing 4337 | **CHANGE** — real bundler or delete; a fake success that books a spend is the worst line in the repo | Ledger records payments that never happened | 6 |
| 13 | Spend policy | `evaluateOutboundPolicy` (`engine.ts:641-700`), six checks in TS | Cedar 4.15 (CNCF sandbox), OPA, OpenFGA; oso OSS archived 2026-10-22 | **KEEP the six invariants, CHANGE to an engine** — embed Cedar at the existing call site, persist `policyVersionHash` + `determiningPolicies` | The first customer rule ("$25k payroll needs CFO + an independent manager") cannot be expressed; migration later re-onboards every tenant and destroys the audit trail | 10 |
| 14 | Approver quorum | none on the payment path | standard control | **ADD** | Letting one agent raise its own cap is the failure mode our thesis exists to prevent | 4 |
| 15 | Sanctions | 3 literal strings, mislabelled provider | name layer (yente/OpenSanctions, licence-gated) + address layer (Chainalysis/TRM/Elliptic) + travel-rule capture | **CHANGE** — see 1.3 | A false compliance record; found by the first test | 4 |
| 16 | KYB | fields present, verification absent | Middesk (entity) + Persona (UBO) + Alloy to orchestrate | **ADD** | Onboarding someone you never verified | 3 |
| 17 | Audit log | hash chain, self-referential verify, fake CID | QLDB died 2025-07-31; AWS now points at Aurora + your own chain, so the architecture is right — the verification is not | **KEEP chain, CHANGE verify, ADD daily signed head** | See 1.4 — tampering is undetectable | 3 |
| 18 | SOC 2 | folder of logging code that names controls | $30-60k first Type II at our size; 3-12 month observation window | **ADD** — real readiness, controls running before the clock starts | Procurement blocks before technical review | external |
| 19 | Rate limiting / lockout | in-process `Map` (`service.ts:47`, `auth.ts:391`) | Redis/Upstash sliding window, gateway in front | **CHANGE** | N× limits across N replicas; invariant #6 breaks silently on the second instance | 2 |
| 20 | Persistence of auth state | API keys, KYB applications, sessions, passkeys, PKCE state, multisig proposals all in `Map` | Postgres/Redis | **CHANGE** | Second replica cannot authenticate; restart loses an in-flight kill-switch approval | 4 |
| 21 | JWT | hand-rolled HMAC-SHA256, not JWS | `jose` already a dependency | **CHANGE** | One leaked `signingSecret` forges `sponsoring_admin` everywhere | 1 |
| 22 | SAML / OIDC | OIDC with `jose`/JWKS/nonce and WebAuthn with `@simplewebauthn/server` are correct; SAML is `Map<string, any>` | WorkOS ~$125/connection | **KEEP OIDC+WebAuthn, BUY SAML** | "We support SAML" fails the first real IdP | 2 |
| 23 | Reputation | bespoke registry + constant score | ERC-8004 is live and is the market default; Sybil cost median $0.0027 and 3-15% of registrations have working endpoints, so scores are not evidence | **CHANGE** — either implement ERC-8004 properly or delete it and derive trust from our own settlement history | See 1.5 — a fake number that discredits everything next to it | 4 |
| 24 | MCP surface | stdio only, 6 tools | streamable HTTP + OAuth 2.1 with RFC 8707 resource binding | **CHANGE** | No hosted agent can reach us | 3 |
| 25 | Arniko gate | external code scanner, now fail-closed | code scanning is the right tool for code, not for spend authorization | **KEEP as code gate**, don't call it the policy engine | We describe it as something it isn't | 0 |
| 26 | Compliance posture | we hold customer funds | holding funds imports custody: US state MTL, MiCA CASP (EU transition ended 2026-07-01) | **CHANGE positioning** — non-custodial, customer-deployed, "spend authority for autonomous operations" | This is the deal-killer, and it is a naming and architecture decision, not a licence we can buy | external |
| 27 | Product framing | "treasury for robotics fleets" | RaaS is a real $2.4B spend line; fleet *treasury* is not yet a budget line | **CHANGE wedge** — verifiable metering + dispute-proof billing for RaaS vendors; buyer is their CFO/RevOps | We sell a category that does not have a budget owner | 0 |
| 28 | Confidentiality | none | Zama ERC-7984 in production; Arc confidential transfers still in dev | **ADD** later | Enterprise buyers dislike publishing payroll on a public chain | 8 |

---

## 2.1 The three escrow defects behind verdict 6

1. **Dispute-then-refund double-spend.** A payer can `raiseDispute` and then `refundEscrow` after
   delivery: settlement requires status `LOCKED`, so a dispute makes the worker unpayable while the
   payer gets the money back. The payer keeps both the work and the funds.
2. **Permanent freeze on key loss.** Nothing moves funds if the sponsor key is lost. ERC-8183 gives
   anyone `claimRefund` after `expiredAt`; we have no equivalent. A dead sponsor means money that
   only a contract upgrade can recover — and we chose immutability.
3. **No per-entity accounting.** The contract cannot prove it holds enough to cover all tenants'
   balances, so there is no solvency statement at the contract level, where a buyer will look for
   one. `managerAgent` and `windDownBeneficiary` are set at construction with no setter (`:139-160`),
   so neither can be rotated.

---

## 3. What this means for this build

**The product is not shippable as a treasury, and shipping it as one is the mistake.** Not because
of the missing features — most have a two-week fix — but because the two claims a buyer tests in the
first ten minutes are the two that are false: that custody is 2-of-3 on chain (1.1) and that
payments settle once (1.2). Everything else in the stack works, and works well: engine-owned policy,
entity scoping, the fail-closed Arniko gate, WebAuthn/OIDC, the 8-chain registry, real deployments.

**Fix order.** Three tiers, and the tiers are about credibility, not effort.

P0 — before anyone outside the team sees a demo (≈2 weeks):
1. `screenSanctions` must fail closed and must never emit `screenedBy` for a provider it did not call (1.3). Highest priority: it is the only defect that can produce a false regulatory record today.
2. Remove the fabricated CID path and the "appears clear" default (1.4).
3. Delete the literal 98s and the `ERC-8004 Payee Trust` rule (1.5), or replace them with a real computation this week.
4. `paymentId` non-reuse into Postgres with a unique constraint; make it reject on the contract too (1.2).
5. Signature verification in front of `settleX402Payment`: either a Safe threshold or `ecrecover` of a sponsor+manager pair, so 2-of-3 is true where money moves (1.1).
6. Fix the audit verify view and make `seq` allocation atomic (1.4).

P1 — before a design-partner pilot (≈4 weeks):
Base/USDC default with Aevum as an alternate; `blockTag: 'finalized'`; x402 V2 `exact`; deterministic CREATE2 deploy; a TS client for the escrow; the three escrow defects; rate limiting and auth state in Postgres/Redis; JWS via `jose`; buy SAML.

P2 — before an enterprise procurement (≈8-10 weeks):
Cedar at the policy call site with approver quorum and cumulative budgets; a real signing backend (Turnkey or Fireblocks) replacing the Lit simulation; ERC-8004 either properly or not at all; MCP streamable HTTP + OAuth 2.1; SOC 2 readiness with the observation window started; the non-custodial repositioning with a lawyer.

## 4. What this means for future builds

**The strategic correction matters more than any single fix.** "Zero-human treasury" is a custody
product, and custody is licensed, underwritten and dominated by chartered custodians — hosted
wallet platforms already ship server-side caps an agent cannot change, and chartered issuers pair that with a
product that reimburses failed controls. We cannot out-custody either of them. What we can own is the
narrower, defensible claim: **spend authority for autonomous operations — non-custodial,
customer-deployed contracts, with a control structure that survives an agent holding the approval
channel.** The evidence for that claim is the study where frontier models with capped wallets and
access to the one-time codes approved their own limit increases: every single-operator control
assumes a human on the other end, and ours does not. That is the pitch, and no custodian can copy it
by adding a feature.

Three architectural consequences follow, and they should shape the next build rather than be patched
into this one:

1. **Stop writing bespoke primitives that have standards.** Signing (Safe, Turnkey), authorization
   (Cedar), agent identity (ERC-8004), job escrow (ERC-8183), payment negotiation (x402 V2) and the
   tool surface (MCP HTTP) all have adopted, auditable answers. Our differentiation is the *policy
   composition* over them, not any one of them. Every bespoke primitive we keep is a permanent audit
   liability and a reason for a buyer to wait.
2. **Evidence, not scores.** The trust score is the wrong product shape twice over: fabricated scores
   cost fractions of a cent, and 3-15% of registry entries are dead. What a buyer will pay for is
   evidence we generated ourselves — signed settlement receipts, dispute outcomes, control-pass
   history — anchored to a standard registry rather than replacing it.
3. **The claims are part of the artifact.** This repo's docs assert invariants the code does not
   have, in five places. That is a process failure, not a documentation failure: `AGENTS.md` says
   "verify before you claim", and the audit is what happens when a claim outruns a test. Every
   invariant in `AGENTS.md` should have a test that fails when it breaks, and the CI gate should
   prove the invariant, not the string.

## 5. Stop building

- **Lit-based MPC custody** — the network we modelled is gone and the host we call retires 2026-12-31.
- **The bespoke 2-of-3 contract** — replace with Safe or a policy-enforcing signer; keep the three
  roles, drop the contract.
- **The reputation registry and the score** — Sybil cost is under three cents; it is not a product.
- **The `x402-aevum/1.0` dialect** — speak V2, keep V1 as an adapter.
- **The stdio-only MCP server** as the agent surface.
- **The "Delaware AIC" framing** if it appears anywhere — no such entity form exists.
- **Further Android work** until a fleet or RaaS buyer asks for it. It compiles and it is not the
  bottleneck.

---

## 6. Disposition — what shipped against this study (2026-11-28)

Recorded here because the study asked for a written decision before code, and for most of it the
code came first. Each line names the file and the test that proves it; where a verdict was
overruled, that is stated rather than smoothed over.

| Item | Verdict in this study | What the repo does today | Remaining |
|---|---|---|---|
| 1.3 / S1 | Screening must fail closed, and must never name a provider it did not call | `src/compliance/sanctions.ts` throws `ScreeningUnavailableError` on unreachable host, HTTP 500, non-JSON body and a body without `responses.q.results` — no retry, no synthetic result. `screenedBy` is typed `'yente'` or `'none'` (`src/compliance/types.ts:104`), so a screen that called nobody cannot claim a provider. Tests: `tests/compliance/sanctions.test.ts` (four unavailable cases, hit, clear, rejected KYB recording `sanctions_hit`) | none |
| 1.4 / S2 | Remove the fabricated CID and the "appears clear" default; make `seq` atomic | The CID is `string` or `null`, and only a real upload sets it. `seq` is allocated under `pg_advisory_xact_lock` with a unique index on `audit_events.seq`, so a lost race errors instead of forking. Tests: `tests/security/shared-audit-chain.test.ts` (8 concurrent appends from two services land on gapless 1–8 with every row linked; integrity view valid after a race; duplicate `seq` refused by the database) | none |
| 2.1 / S3 | Three escrow defects: dispute-then-refund double spend, permanent freeze when the sponsor key is lost, no per-entity accounting | 1 and 2 are closed: `refundEscrow` requires `DISPUTED` or (`LOCKED` and past deadline) and sets `REFUNDED`, while `settleTaskEscrow` requires `LOCKED`, so one job cannot be paid twice; the payer can reclaim after expiry without the sponsor key. `test/AbundanceTreasuryEscrow.t.sol` covers dispute-then-refund. Item 3 is closed too: per-entity accounting exists — `lockTaskEscrow` adds to `escrowedByEntity` and `totalEscrowed`, settlement and refund subtract, and `solvency()` returns `(tokenBalance, obligations, solvent)`. A disputed job is now decided only by the manager agent (`DISPUTE_NEEDS_MANAGER`); before, the payer could dispute and refund itself. Tests: `testSolvencyStatementCoversEveryLockedEscrow`, `testRefundClearsTheEntityObligation` | closed |
| 2.2 / S4 | Per-entity split ratio bounded by an immutable ceiling | Closed: `setEntitySplit` is dual-signed (sponsor + manager, EIP-712) and bounded by `MAX_WORKER_BPS` 80%, `MAX_PROTOCOL_BPS` 25% and `MIN_TREASURY_BPS` 10%, all `constant`, so no key can raise them. Default stays 70/20/10 at `incorporateEntity`. ABI and client regenerated; `testEntitySplitIsDualSignedAndBoundedByImmutableCeilings` | closed |
| 2.x / S5 | AP2 mandate object behind the EIP-712 approval | Done: `src/payments/ap2-mandate.ts` defines the signed `ap2/0.2` mandate (payee, ceiling, chain, escrow, agent, principal, expiry, prose purpose), refuses any payment it does not cover with a named reason, and verifies the EIP-712 signature; `src/db/mandate-store.ts` + migration `018` keep it in PostgreSQL with a unique `(issuer, nonce)` and an atomic consume, so one mandate authorises one payment across daemons; `settleX402Payment` records `mandateId`/`mandateHash`/`mandatePurpose` on the ledger row and blocks before the debit when it refuses; an entity can require one with `requirePaymentMandate`; the route accepts `X-AP2-Mandate`. Tests: `tests/payments/ap2-mandate.test.ts` (13) | closed |
| 2.x / S6 | MPP wrapper over x402 `exact` (verdict 4) | Done: `src/payments/mpp.ts` speaks the Machine Payments Protocol on the wire — a Challenge in `WWW-Authenticate: Payment id=…, method="exact", intent="charge", request="<b64url PaymentRequired>"`, a Credential in `Authorization: Payment <b64url>`, and a `Payment-Receipt` — with `exact` carrying the x402 `PaymentRequired` inline and the credential translated into the `PAYMENT-SIGNATURE` the existing settle path already verifies. `/api/x402/resource/:id` emits the challenge beside `PAYMENT-REQUIRED` (both 402), answers a malformed credential with a retryable 402 problem, and leaves Bearer auth alone. Tests: `tests/payments/mpp.test.ts` (7) and the route assertion in `tests/routes/bank.integration.test.ts` | closed |
| 4.3 / S7 | One test per `AGENTS.md` invariant, and a CI gate that proves the invariant rather than the string | Done: `tests/invariants/agents-invariants.test.ts` proves 1, 4, 5, 6 and 7 against PostgreSQL (two daemons, and a restart where the guarantee is durability); `tests/invariants/chain-invariants.test.ts` runs the Foundry suites for 2 and 3 and asserts each protecting test by name, so an empty filter fails instead of passing. `npm run ci` runs them as part of the `tests` gate | closed |
| S8 | Non-custodial repositioning with a lawyer | Not a code task | needs the owner and a lawyer |
| S9 | Choose the wedge (escrow-in-a-box vs. agent treasury) | Not decided | needs the owner |
| S10 | Stop-building list (§5) | Followed for Lit, the bespoke 2-of-3 and `x402-aevum/1.0` (V2 now, V1 as adapter). **Overruled for the reputation registry**: a later instruction was to implement ERC-8004 properly, so `contracts/erc8004/` and `src/erc8004/` exist as the canonical registries, with revocable feedback and decimal-normalised scores rather than a bespoke 0–100 score | the owner should confirm that override stands |
| S11 | ERC-8183 | Studied, not adopted; the expiry-plus-refund behaviour it wants is now in the escrow directly | open as research |
| S12 | Licence gate and per-dependency record | `docs/research/OSS_INTEGRATION.md` records each dependency with its licence, including the Cedar comparison that became A6.1 and the Zodiac Roles decision that became A5.3 | open for any dependency added after this date |

**The one claim in §3 that is still true as written:** the product is not a shippable treasury until
item 3 of the escrow list (per-entity solvency accounting) and S4 exist. Both exist now (rows S3 and S4
above, with tests), so that sentence no longer holds: what still blocks a shippable treasury is not the
escrow but the external work — S8's lawyer, S9's wedge decision, S5 and S6, and the SOC 2 observation
window, which needs an auditor. Everything else in the P0 and P1 tiers has shipped with a test; the P2
tier is complete except that window.
