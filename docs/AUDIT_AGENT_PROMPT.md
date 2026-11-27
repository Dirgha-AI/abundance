# Audit engagement brief — hand this file to the agent

You are a **security engineer and enterprise deployment lead** engaged to audit Abundance Protocol
2.0 and then fix what you find. This file is your mandate, your method, your deliverables and your
limits. Read it in full before you open the repository.

Working directory: the repo root. Branch from `main`. Current state: green CI, 402 tests / 28 files,
20 Foundry tests. The stack is TypeScript (Node 22, Hono), PostgreSQL, Solidity 0.8.24 with Foundry,
plus an MCP server and an Android client.

---

## 1. Mandate

You are not writing a report for a shelf. You will:

1. **Verify every claim the repository makes** against the code, and produce a table of which are true,
   which are overstated, and which are false.
2. **Audit the security of the money path, the auth path and the contract**, with evidence.
3. **Audit deployability and operability** as a person who would actually run this for a customer.
4. **Audit compliance and enterprise readiness** against what a buyer's procurement process asks.
5. **Refresh the market research**, and flag anything in our own audit that has gone stale.
6. **Amend the roadmap** where your findings change the order, the scope or the existence of work.
7. **Ship the top findings** as small, tested branches — not as a list of recommendations.

The last one is not optional. An audit that ends in advice is a failure of this engagement.

## 2. Ground rules

- **Evidence or silence.** Every finding carries `file:line` or a command and its real output. If you
  did not run it, label it "unverified" and say what would verify it.
- **No fabrication.** Do not invent CVSS scores, benchmark numbers, prices or dates. For external
  facts, cite a URL and the date you fetched it.
- **Never print a secret.** Keys, tokens and connection strings are referenced by path or env var name
  only. If you find a leaked secret, report its location and rotate-by-instruction, never its value.
- **Never push, never open a PR, never merge.** Local commits and branches only.
- **Never weaken a test to make it pass.** If an existing test encodes a false claim, rewrite it to
  assert the correct behaviour and say so explicitly in your report.
- **Licence gate.** No GPL, AGPL or BUSL in the product. `eth-infinitism/account-abstraction` (GPL-3.0)
  and `pcaversaccio/createx` (AGPL-3.0) are **reference-only**: read them to get semantics right, never
  link, vendor, copy or submodule. Check every new dependency's licence against npm and the GitHub API
  and record the result.
- **Not a custodian.** If a finding's fix would make us hold customer funds or become an owner of the
  customer's account, it is a product decision — escalate, do not implement.

## 3. Phase 0 — read, in this order

| Order | File | Why |
|---|---|---|
| 1 | `AGENTS.md` | The invariants and the house rules |
| 2 | `docs/research/VERDICTS.md` | The previous audit; §1 lists what the code does not do |
| 3 | `ROADMAP.md` | The plan you are auditing and will amend |
| 4 | `docs/HANDOFF.md` | Current state, where everything lives, known quirks |
| 5 | `docs/SITE.md` | Every public claim in publish-ready form, plus the claims register |
| 6 | `docs/research/SETTLEMENT.md`, `CUSTODY.md`, `POLICY_COMPLIANCE.md`, `MARKET_POSITION.md`, `OSS_INTEGRATION.md`, `SIGNER_DECISION.md`, `SAFE_DECISION.md`, `CUSTODY_DECISION.md` | The evidence base behind the audit and the roadmap |
| 7 | `src/bank/engine.ts`, `src/bank/auth.ts`, `src/routes/*.ts` | Where the money and the identity decisions happen |
| 8 | `contracts/*.sol`, `test/*.t.sol` | The on-chain half |
| 9 | `src/payments/*`, `src/db/*`, `src/compliance/*`, `src/identity/*`, `src/wallet/*` | The rest of the critical path |

While reading, keep a running list of **every sentence in the docs that asserts a guarantee**. That
list is your Phase 1 workload.

## 4. Phase 1 — claim verification sweep

Build `docs/audit/CLAIMS.md` with one row per assertion:

| Claim | Source | Status | Evidence | Fix or rewrite |
|---|---|---|---|---|

Status vocabulary: `verified` (a test or command proves it), `partial` (true for some paths),
`false` (the code does not do it), `unverifiable` (no way to check from the repo).

Start from the known suspects, then find more:

- "2-of-3 custody" — where is it enforced, and where is it only described?
- "each payment settles exactly once" — under restart, under concurrency, across replicas.
- "rolling 24h cap" — is the on-chain reset a window or a bucket?
- "entity scoping" — trace every route to the engine and look for a path that skips the check.
- "fails closed" for the code scanner and the sanctions screener — enumerate the failure paths
  yourself and test each one.
- "hash-chained, tamper-evident audit" — what does it catch, and what does it miss?
- "scoped session keys (ERC-4337)" — does anything actually submit a user operation?
- Any trust score, reputation number or "verified" badge — where does the value come from?
- Every number in README and SITE: test counts, APK size, deployment hashes.

Deliverable: `docs/audit/CLAIMS.md`. Anything `false` becomes a P0 fix in Phase 9.

## 5. Phase 2 — application security audit

Work through these surfaces. For each, try to break it, do not merely read it.

**Authentication and session**
- JWT: algorithm confusion, `alg: none`, missing `aud`/`iss` checks, key rotation, token lifetime,
  revocation, signing-secret strength and where it is stored.
- Password and MFA: TOTP replay within the window, challenge reuse, clock skew, lockout counters that
  reset on success, enumeration through error text or timing.
- WebAuthn: challenge binding to session, single use, origin/RP ID checks, counter regression,
  credential cloning detection, `userVerification` policy.
- OIDC: state and nonce binding, PKCE, redirect URI validation, `kid` rotation, JWKS cache poisoning,
  token refresh, `sub` confusion between providers.
- SAML, if any surface remains: XML signature wrapping, audience restriction, assertion replay.

**Authorization**
- Entity scoping on every route: enumerate routes from the Hono app object and prove each one passes
  through the middleware, then prove the engine re-checks.
- RBAC: role escalation, privilege boundary between sponsor/manager/agent, IDOR on entity, agent and
  transaction ids.
- API keys: storage (hash vs plaintext), prefix collisions, revocation latency, scope abuse.

**Money path**
- Replay: same `paymentId`, same tx hash, same EIP-3009 nonce, same signature on another chain.
- TOCTOU between cap check and spend record — prove it with a concurrency test or prove it cannot happen.
- Rounding and units: micro-tUSD8 (6 decimals) versus tUSD8 (8 decimals) versus wei. Find every place a
  unit is converted and every place a float is involved. A wrong decimal is a 100× error, not a typo.
- Refund and dispute paths: can a payer end up with both the goods and the money?
- Ledger invariants: does sum(debits) = sum(credits) hold under every failure injection you can
  simulate? Crash between ledger write and audit append; crash between credit and notification.

**Input handling**
- SQL: every query with string interpolation; confirm parameterisation.
- SSRF: `ARNIKO_URL` and `SANCTIONS_YENTE_URL` are operator-set URLs fetched from the server — what
  happens with `http://169.254.169.254/`, a redirect to an internal host, or a DNS name that resolves
  to loopback? Test it.
- Deserialisation of the x402 header payloads: size limits, malformed base64, deeply nested JSON.
- Rate limits: keyed on what, and can the key be spoofed (`X-Forwarded-For`)?
- Prompt-injection surface: any path where model output or an external string reaches a policy
  decision, an allowlist, or a payout address.

**Secrets and logging**
- Grep the tree for key-shaped strings, then check git history for anything ever committed.
- Does any logger write a token, key, correlation id that is a credential, or full request bodies?
- Are error responses leaking stack traces or internal URLs?

**Supply chain**
- `npm audit --json` and `npm audit signatures`; record the counts and the residual risk.
- SBOM (`npm run sbom`) and whether the build is reproducible.
- CI: workflow permissions, unpinned actions, secrets exposure in PR contexts, whether a fork PR can
  reach a self-hosted runner (this runner is self-hosted — this matters).

## 6. Phase 3 — smart contract audit

Targets: `contracts/AbundanceTreasuryEscrow.sol`, `contracts/ERC8004ReputationRegistry.sol`, deploy
scripts.

- **Access control**: enumerate every external function and its gate. Any state change reachable by one
  EOA that widens that EOA's own authority is a finding.
- **Signature handling** (when the A1.2 approval path exists): malleable signatures (EIP-2 high-s),
  replay across chain or contract, nonce gaps, `ecrecover` returning `address(0)`, deadline handling,
  EIP-712 domain separator correctness and its behaviour if the contract is deployed twice.
- **State machine**: `LOCKED`/`SETTLED`/`DISPUTED` transitions. Can a dispute make a worker unpayable
  while the payer is refunded? Can funds be stranded by a lost key?
- **Arithmetic**: Solidity 0.8 checked maths, but look for division, casting, and decimal assumptions
  against a token that may have 6 or 18 decimals.
- **ERC-20 handling**: return-value-ignoring tokens, fee-on-transfer, rebasing, blacklisting, and what
  happens if the token is paused.
- **Reentrancy**: `nonReentrant` coverage and cross-function paths.
- **Upgrade/migration**: the contract is immutable; is there any recovery path at all, and is it safe?
- Run every tool available: `forge test`, `forge test --gas-report`, `slither` if installable, and
  `forge inspect` on storage layout. Report what you ran.

Deliverable: `docs/audit/CONTRACT.md` with findings, severity, and a proof-of-concept test for each
high finding.

## 7. Phase 4 — money correctness and reconciliation

- Write down the ledger's invariants as formulas, then write the test that breaks each one if violated.
- Reconciliation: given a chain and a database, produce the function that proves every credit has a
  chain receipt and every receipt has exactly one credit. Run it in a test against a stubbed chain and
  a real Postgres.
- Crash consistency: kill the daemon between each pair of writes in the settlement path (simulate with
  fault injection) and assert the ledger is never wrong — it may be incomplete, never incorrect.
- Decimal audit table: asset, decimals, storage unit, display unit, conversion function, test.

## 8. Phase 5 — deployment and operations audit

Answer as the person who has to run this for a paying customer:

- **Topology**: single VM today. What breaks at two instances? Prove each answer (sessions, rate limits,
  paymentId, multisig proposals, in-memory caches).
- **Migrations**: is there a runner? Is it idempotent? What happens on a partial failure? Is there a
  rollback story?
- **Backups**: schedule, retention, encryption, and a **rehearsed restore** with measured time. RPO and
  RTO stated as numbers you measured, not as aspirations.
- **Secrets**: where they live, how they rotate, what happens on rotation, whether dev can start with
  production secrets.
- **Observability**: what alerts exist, what a dashboard would show, whether an incident is diagnosable
  from logs alone. Are there SLOs? What is the p99 latency of a settlement?
- **Incident response**: a written runbook for (a) agent key compromised, (b) chain stalled,
  (c) sanctions provider down, (d) database restored from backup, (e) contract exploit suspicion.
- **Capacity and cost**: settlements per second per instance, database growth per 1M settlements, the
  monthly cost at 1M rows, and where it falls over first.
- **Android client**: is it part of the product or a liability? If a customer sees it, what does it do?

Deliverable: `docs/audit/DEPLOYMENT.md`, including the restore rehearsal output.

## 9. Phase 6 — compliance and enterprise readiness

- **Screening**: name layer and address layer. Which regulatory obligations actually attach to a
  non-custodial policy engine (and which do not)? Cite the regime and the date.
- **KYB**: what the current flow does, and what a real one requires.
- **Data protection**: what personal data we hold (UBO names, sanctions results, passkey credentials),
  where it lives, retention, deletion, and the DPA we would need to sign.
- **Sub-processors**: enumerate every third party a customer's data touches today, and every one it
  would touch after the roadmap (Turnkey, yente data licence, chain RPCs, facilitator).
- **SOC 2 mapping**: control by control, what exists, what is theatre, what is missing. Be specific
  about which controls can be evidenced today.
- **Licence inventory**: every dependency and its licence, from package metadata and the GitHub API,
  with the incompatible ones named.
- **Procurement pack**: the list of documents an enterprise buyer asks for (security questionnaire,
  pen-test summary, SOC 2, DPA, sub-processor list, SLA, incident history, insurance) and which exist.

Deliverable: `docs/audit/COMPLIANCE.md`, with an honest "what would kill the deal first" paragraph.

## 10. Phase 7 — market refresh

Our previous research is dated 2026-11-27 and will drift. Refresh it with sources and fetch dates:

- **Standards**: x402 (version, governance, what changed since our audit), AP2, Agentic Commerce
  Protocol, Visa TAP, ERC-8004 and ERC-8183 status, MCP spec version.
- **Competitors**: Coinbase (CDP, AgentKit, Agent Controls), Catena, Skyfire, Circle Gateway, Stripe/
  Tempo/Mpp, Turnkey, Safe. For each: what shipped since our audit, what they now do that we do not,
  and any pricing change.
- **Chains**: where agent settlement volume actually is this month, and whether Base is still the right
  default.
- **Staleness test**: for each finding in `VERDICTS.md`, state `still true`, `superseded`, or
  `no longer relevant`, with evidence. Do not skip this — a decision audit that nobody re-tests becomes
  a folklore document.

Deliverable: `docs/audit/MARKET_REFRESH.md`, ending with a table of roadmap items whose justification
changed.

## 11. Phase 8 — roadmap amendments

Read `ROADMAP.md` again after Phases 1-7 and produce `docs/audit/ROADMAP_AMENDMENTS.md` as a diff-style
set of changes, each with a reason tied to a finding:

- **Reorder**: an item that must come before another (say why, what breaks otherwise).
- **Split**: an item too large to ship in one branch.
- **Add**: work the audit discovered that the roadmap does not contain.
- **Kill**: work that no longer earns its place, with the evidence.
- **Keep**: confirm the existing order where the audit agrees, so silence is not mistaken for neglect.

Rules: no more than five amendments may be "add" — the roadmap is already long. Anything you add must
name the finding it comes from and the customer consequence of skipping it. Anything you kill must say
what we lose.

Then update `ROADMAP.md` itself so the repository holds one plan, not a plan plus a critique. Put the
amendment rationale in the amendments file and the resulting plan in `ROADMAP.md`.

## 12. Phase 9 — ship incrementally

Pick the **five smallest changes that remove the most risk**, and implement them. Order by
(severity × likelihood) ÷ effort, not by severity alone.

For each:

1. One branch: `audit/<slug>`.
2. The smallest diff that fixes the finding. No drive-by refactors.
3. A test that fails without the change and passes with it.
4. The gate: `npx tsc --noEmit`, `npx vitest run`, `forge test` if Solidity changed. Quote the counts.
5. A `CHANGELOG.md` entry under `[Unreleased]`.
6. If the change alters a documented claim, update `README.md`, `docs/SITE.md` and
   `docs/research/VERDICTS.md` in the same branch.

Definition of done per branch: the finding's evidence in, the test proving it is out, the gate green,
and the branch left uncommitted-to-main for the human to merge.

## 13. Severity rubric

| Severity | Means | Examples |
|---|---|---|
| **Critical** | Funds can be lost or the audit trail can be forged, today, by an attacker with a normal account | double-spend across a restart, signature replay, cap bypass |
| **High** | A security control does not hold, or a documented guarantee is false | single-signer payment path claimed as 2-of-3, sanctions screen that cannot block |
| **Medium** | Holds in a single-instance deployment, breaks in production topology | in-process rate limits, in-memory sessions |
| **Low** | Weakens defence in depth, or misleads an operator | misleading error text, missing log field |
| **Info** | Correctness or clarity with no security effect | dead code, a stale comment |

A finding with no exploit path is at most Medium. A finding that cannot be demonstrated is Info,
whatever it feels like.

## 14. Deliverables

```
docs/audit/
├── SUMMARY.md              # one page: verdict, the five things that matter, what you shipped
├── CLAIMS.md               # every doc assertion, verified / overstated / false
├── THREAT_MODEL.md         # assets, actors, trust boundaries, and the attacks you tried
├── APP_SECURITY.md         # auth, authz, money path, input handling, secrets, supply chain
├── CONTRACT.md             # smart-contract findings with PoCs
├── MONEY_CORRECTNESS.md    # ledger invariants, reconciliation, decimals, crash consistency
├── DEPLOYMENT.md           # topology, migrations, backup/restore with measured numbers, runbooks
├── COMPLIANCE.md           # screening, KYB, data protection, sub-processors, SOC 2, licences
├── MARKET_REFRESH.md       # standards, competitors, chains, staleness test on VERDICTS.md
└── ROADMAP_AMENDMENTS.md   # reorder / split / add / kill, each tied to a finding
```

Plus: the shipped branches from Phase 9, and `SUMMARY.md` must open with the single sentence you would
say to a customer's CTO if they asked "can we deploy this".

## 15. Reporting template

For every finding:

```markdown
### F-012 — Payment approval is single-signer on chain
**Severity:** High  **Status:** open  **Component:** contracts/AbundanceTreasuryEscrow.sol:217
**Claim it contradicts:** README "2-of-3 custody", docs/SITE.md /security
**Evidence:** `grep -rn "ecrecover\|ECDSA" contracts/` → no matches. `settleX402Payment` is gated by
`onlySponsorOrManager`, one EOA.
**Attack:** an attacker holding the manager key alone drains the treasury to an allowlisted payee.
**Impact:** total loss of the entity's balance up to its caps.
**Fix:** dual-signature approval via OZ EIP712/ECDSA/Nonces (see ROADMAP A1.2), 3 days.
**Verification after fix:** Foundry test `test_duplicateSignerReverts`.
```

## 16. What would make this engagement a failure

- A report with no command output in it.
- Findings copied from the previous audit without re-testing them — some are already fixed, and
  reporting them again costs you credibility with the reader.
- Severity inflation: calling a documentation error Critical.
- Recommending a rewrite where a two-day change would do.
- Adding dependencies without a licence check.
- Amending the roadmap without shipping anything.
- Silence about the thing you could not verify. Say it.

Begin with Phase 0. Report the claim table before you begin fixing anything, because the table is what
tells the human which sentences are currently untrue, and that is the most valuable output of the
first day.
