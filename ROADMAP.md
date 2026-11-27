# ROADMAP — from prototype to a design partner using it without us in the room

Written 2026-11-27. This file is **executable**: every milestone is a set of task cards, and every task
card has the files to touch, the test that has to pass, and a paste-ready instruction block for the
agent doing the work. Read [`docs/research/VERDICTS.md`](docs/research/VERDICTS.md) first for why the
order is what it is.

Current state: `main` green, 402 tests / 28 files, 20 Foundry tests, x402 V2 live, sanctions screening
real and fail-closed, audit chain detects deletion. Not usable with real funds: the payment path has
one signer, `paymentId` is process-local, and there is no client for the escrow.

---

## 0. How to use this file

- An agent picks **one task card**, not a milestone. Cards are independent unless a card names a
  dependency.
- Work on a branch named `m<milestone>/<card-id>-<slug>` (e.g. `m1/A1-payment-id-durable`).
- Do not commit to `main`. Do not push without permission. Leave the change on the branch with a
  report; the human merges.
- **Definition of done for every card:** `npx tsc --noEmit` clean, `npx vitest run` green, `forge test`
  green if Solidity changed, the card's acceptance test exists and would fail without the change, and
  `CHANGELOG.md` updated under `[Unreleased]`.
- A card is **not done** because the tests pass. It is done when the acceptance behaviour can be
  demonstrated in the report with the command that proves it.

## 1. Non-negotiables

These do not bend for a deadline.

1. **Not a custodian.** We never hold customer funds, never take title, never become an owner of the
   customer's account. Any card that would make us one is a product decision, not an implementation
   detail.
2. **No claim without a test.** If a doc says "enforced", a test must fail when it stops being
   enforced. `docs/SITE.md` and `README.md` are treated as claims, not marketing.
3. **Licence gate.** No GPL, no AGPL, no BUSL in the distributed product. Check the licence against
   npm and the GitHub API before adding anything, and record it in
   [`docs/research/OSS_INTEGRATION.md`](docs/research/OSS_INTEGRATION.md).
4. **`@x402/*` scoped packages only.** The unscoped `x402` / `x402-hono` packages are the V1 SDK and
   must not be reintroduced.
5. **Every migration gets a runnable harness** against real PostgreSQL, like
   `test/fixtures/audit_chain_check.sql`. A view or constraint nobody executed is not a guarantee.

### Reference-only repositories

Two repositories are excellent and cannot be used:

| Repo | Licence | What we may do |
|---|---|---|
| `eth-infinitism/account-abstraction` | GPL-3.0 | Read to get ERC-4337 semantics right; write our own implementation; never link, vendor, copy or submodule |
| `pcaversaccio/createx` | AGPL-3.0 | Read to understand CREATE2 deployment patterns; use `Arachnid/deterministic-deployment-proxy` (Unlicense) instead |

The rule in one line: **read it, restate the interface in our own words, implement from the spec.**
Do not copy code, comments, or identifiers from either repository, and never add it to
`package.json`, `lib/`, or a git submodule.

---

## 2. Milestone map

| Milestone | Outcome | Cards | Estimate | Depends on |
|---|---|---|---|---|
| **M0** | Every remaining false claim removed | 4 | 2 days | — |
| **M1** | Money cannot be lost or double-spent | 4 | 8 days | M0 |
| **M2** | It works on a chain where money exists | 4 | 6 days | — |
| **M3** | A stranger completes the first run without us | 4 | 8 days | M1, M2 |
| **M4** | It survives week one in production | 4 | 8 days | M3 |
| **M5** | Custody claim is true and keys are out of env | 4 | 18 days | M1 |
| **M6** | Enterprise readiness (policy engine, SOC 2, standards) | 5 | later | M4, M5 |

**Design-partner ready = M0 + M1 + M2 + M3 + M4.** M5 makes the custody story true; M6 is what a
procurement process needs afterwards.

---

## M0 — Remove the false claims (2 days)

### A0.1 — Delete the fabricated trust score

**Files:** `src/bank/engine.ts`, `tests/bank/*` (whichever assert the demo data), `docs/SITE.md`
**Do:** Remove the literal `erc8004Trust: 98` values and the `'ERC-8004 Payee Trust'` policy rule whose
detail string is `'Score 98/100 verified'`. Replace the rule with one that reads real data: payee
settlement count and last-settled age from the ledger. If no data exists for a payee, the rule must
**fail**, not default to a pass.
**Acceptance:** a test asserts that an unknown payee fails the new rule and a payee with N settled
payments passes it. `grep -rn "98" src/bank/engine.ts` returns no trust score.

### A0.2 — Make the escrow's daily cap honest

**Files:** `contracts/AbundanceTreasuryEscrow.sol`, `test/AbundanceTreasuryEscrow.t.sol`,
`docs/SITE.md`, `README.md`
**Do:** The cap resets on `block.timestamp / 1 days` — a UTC-day bucket — while the product says
"rolling 24h". Keep the bucket (it is cheap and unambiguous), rename everything to `utcDayCap`, and fix
the copy. Do not build a rolling window into Solidity for this.
**Acceptance:** a Foundry test proves spend at 23:59 and 00:01 falls in different buckets, and no doc
says "rolling".

### A0.3 — Delete the SAML stub or make it real

**Files:** `src/identity/service.ts`
**Do:** `registerSAMLProvider(config: any)` over `Map<string, any>` is theatre. Either wire
`node-saml` (MIT) with a real IdP test, or delete the surface and say SAML is not supported.
Deleting is the correct call for this milestone.
**Acceptance:** no `any`-typed SAML surface remains; the capability matrix in `docs/SITE.md` matches.

### A0.4 — Promote EIP-712 to the approval path

**Files:** `src/custody/two-of-three.ts`
**Do:** The 2-of-3 signs **prose** with EIP-191, which is replayable across deployments and contradicts
`AGENTS.md` invariant 3. Sign a typed `Approval` struct: `{chainId, escrow, entityId, action, nonce,
deadline}`.
**Acceptance:** a test proves an approval signed for chain 44005 fails on another chain id and fails
after `deadline`.

---

## M1 — Money cannot be lost or double-spent (8 days)

### A1.1 — Durable `paymentId` (do this first, it is one day)

**Files:** `src/payments/x402-replay.ts`, `src/db/migrations/005_payment_idempotency.sql`,
`src/db/ledger.ts`, `tests/payments/x402-replay.test.ts`
**Do:** Replace the in-memory `Set` with a PostgreSQL table:
`payment_id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, tx_hash TEXT NOT NULL, amount_micro BIGINT NOT
NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()`. Claim the id **before** crediting, in the same
transaction as the ledger entry, so a crash between the two cannot lose or duplicate the credit.
Keep an in-memory path for dev, but make it explicit rather than the default.
**Acceptance:** two concurrent claims of the same `paymentId` produce exactly one winner and one
rejection (a real concurrency test against PostgreSQL); a restart does not re-open a consumed id.
**Agent instruction:**
> Replace the in-memory paymentId registry in `src/payments/x402-replay.ts` with a PostgreSQL-backed
> one. Add `src/db/migrations/005_payment_idempotency.sql` with a primary-keyed `payment_id` table and
> a runnable harness under `test/fixtures/`. Claim the id inside the same transaction that writes the
> ledger entry. The acceptance test must launch two concurrent claims and prove exactly one succeeds,
> and prove a daemon restart does not re-open a consumed id. Run `npx tsc --noEmit` and
> `npx vitest run`, and run the harness against a real PostgreSQL 16 container, quoting the output.

### A1.2 — Signature-verified payment approval

**Files:** `contracts/AbundanceTreasuryEscrow.sol`, `test/AbundanceTreasuryEscrow.t.sol`
**Do:** Add an `Approval` path using OpenZeppelin `EIP712` + `ECDSA` + `Nonces` (MIT):
`settleX402PaymentWithApproval(entityId, paymentId, payee, amount, deadline, sponsorSig,
managerSig)` recovering two **distinct** signers against the entity's registered sponsor and manager.
Keep the existing `onlySponsorOrManager` entry point for the hot path but make it unable to exceed a
per-tx hot-path cap that only the dual-control path can raise (see A1.3).
**Acceptance:** Foundry tests for: valid pair settles; same signer twice reverts; expired deadline
reverts; replay of the same nonce reverts; wrong chain id reverts.
**Agent instruction:**
> Add dual-signature settlement to `contracts/AbundanceTreasuryEscrow.sol` using OpenZeppelin's
> `EIP712`, `ECDSA` and `Nonces` (MIT, already available via forge-std's remappings or add it
> explicitly; check the licence and record it). Two distinct signers must match the entity's sponsor
> and manager. Do not copy from `eth-infinitism/account-abstraction` (GPL-3.0) — read it only to
> confirm semantics. Cover: valid pair, duplicate signer, expiry, nonce replay, wrong chain id. Run
> `forge test` and quote the count.

### A1.3 — The envelope cannot be widened by the constrained party

**Files:** `contracts/AbundanceTreasuryEscrow.sol`, `test/AbundanceTreasuryEscrow.t.sol`
**Do:** Move `setPayeeAllowlist` and a new `setCaps` behind the dual-signature path from A1.2. An
entity's manager alone must not be able to raise `perTxCap`, `utcDayCap`, or add a payee.
Add a `hotPathCap` that bounds single-signer payments.
**Acceptance:** Foundry test: manager alone cannot add a payee or raise a cap; sponsor+manager can;
a single-signer payment above `hotPathCap` reverts.
**Agent instruction:**
> Gate `setPayeeAllowlist` and a new `setCaps` behind the dual-signature approval added in A1.2, and
> add a `hotPathCap` bounding single-signer payments. Write the three tests named in the card. This is
> the two-day change that makes "the party it constrains cannot widen the envelope" true. Update
> `docs/research/VERDICTS.md` §1.1 to reflect the new state.

### A1.4 — Rotatable roles

**Files:** `contracts/AbundanceTreasuryEscrow.sol`
**Do:** `managerAgent` and `windDownBeneficiary` are set at construction with no setter, so a lost key
freezes funds forever and a compromised key cannot be replaced. Add `rotateRoles` behind the
dual-signature path, emitting an event.
**Acceptance:** Foundry test: rotation requires both signatures; the old key stops working
immediately; the wind-down beneficiary can be changed without redeploying.

---

## M2 — A chain where money exists (6 days)

### A2.1 — Base as the default chain

**Files:** `src/config/chains.ts`, `src/daemon/index.ts`, `.env.example`, `docs/CROSSCHAIN.md`
**Do:** Default `DEFAULT_CHAIN_KEY` to `base` with USDC (6 decimals). Keep Aevum as a first-class
alternate in `accepts`. Add a startup guard that refuses `testnet: true` chains when
`NODE_ENV=production`.
**Acceptance:** a test asserts production boot fails with a testnet default; a test asserts the
`accepts` list contains both Base-USDC and Aevum-tUSD8.

### A2.2 — `finalized` instead of a confirmation count

**Files:** `src/payments/onchain-verifier.ts`, `src/config/chains.ts`
**Do:** Read the receipt, then require the block to be at or below the `finalized` tag. Delete the
integer `confirmations` field or keep it only as a non-default fallback with a warning.
**Acceptance:** a test with a stubbed RPC proves a receipt in a non-finalized block is rejected.

### A2.3 — Deterministic deploy

**Files:** `script/Deploy.s.sol`, `lib/` (add the Unlicense proxy), `docs/DEPLOYED_TESTNET.md`
**Do:** Deploy through `Arachnid/deterministic-deployment-proxy` (Unlicense) with a salt derived from
the contract name and a version, so the address is identical across chains. Do **not** use
`pcaversaccio/createx` (AGPL-3.0).
**Acceptance:** a script reports the same predicted address for chain ids 8453 and 44005.

### A2.4 — Base facilitator in the `accepts` list

**Files:** `src/payments/x402-v2.ts`
**Do:** Point the facilitator at a Base-capable endpoint and prove a settlement end to end on Base
testnet (Sepolia) with a real facilitator, if one is reachable without an account.
**Acceptance:** a documented command and its output showing a real settlement, or a documented blocker
naming exactly what account or faucet is needed.

---

## M3 — A stranger completes the first run (8 days)

### A3.1 — Typed client for the escrow

**Files:** new `src/contracts/escrow-client.ts`, generated
**Do:** Generate a typed viem client from the Foundry ABI with `wagmi/cli` (MIT). Expose
`settleX402Payment`, `lockTaskEscrow`, `getPolicy` and the approval path as typed functions with
simulation and error decoding.
**Acceptance:** an integration test against Anvil drives a settlement through the client.

### A3.2 — The first-run path

**Files:** `src/routes/bank.ts`, `src/daemon/index.ts`, `docs/QUICKSTART.md`
**Do:** Make five commands possible: create entity → fund (testnet faucet or seeded balance) → register
an agent with caps → publish an x402 resource → have an agent pay it. Each step returns what the next
needs, and failures say which precondition is missing.
**Acceptance:** a single scripted smoke test runs the five steps against a local daemon and Anvil and
prints a final balance delta.

### A3.3 — Kill the seeded demo data

**Files:** `src/bank/engine.ts` (seed block), `dist-web`
**Do:** The UI must render from the ledger, not from fixtures. Move fixtures to a `--seed-demo` dev flag
that is refused in production.
**Acceptance:** `NODE_ENV=production` with an empty database renders empty states, not fake companies.

### A3.4 — Payer-side example

**Files:** `examples/pay-x402.ts`
**Do:** A runnable example that requests a resource, receives the 402, signs an EIP-3009 authorization
(or V1 proof), pays, and prints the settlement. This is what a developer copies first.
**Acceptance:** the example runs against the local daemon and appears in the README quick start.

---

## M4 — Survives week one (8 days)

### A4.1 — Durable session and key state

**Files:** `src/bank/auth.ts`, `src/compliance/service.ts`, `src/db/migrations/`
**Do:** API keys, KYB applications, passkey credentials, OIDC ceremony state and multisig proposals
move out of `Map` into PostgreSQL. `connect-pg-simple` (MIT) or a hand-rolled table for sessions.
**Acceptance:** two daemon instances against one database both accept a session issued by the other.

### A4.2 — Rate limiting that works across replicas

**Files:** `src/compliance/service.ts`, `src/bank/auth.ts`
**Do:** Replace the in-process limiter with `rate-limiter-flexible` (ISC) backed by Redis or
PostgreSQL. Lockout must survive a restart and hold across instances.
**Acceptance:** a test with two instances proves the limit is shared; a restart preserves a block.

### A4.3 — Backup and restore

**Files:** `docs/OPERATIONS.md`, `scripts/`
**Do:** Document and script: `pg_dump` schedule, WORM/S3 Object Lock export of the audit head, a
restore rehearsal, and RPO/RTO numbers actually measured on the test box.
**Acceptance:** a restore rehearsal restores a database and verifies the audit chain with the harness
in `test/fixtures/audit_chain_check.sql`, with the measured time recorded.

### A4.4 — JWS and secrets

**Files:** `src/bank/auth.ts`
**Do:** Sign tokens with `jose` (MIT) instead of hand-rolled HMAC, so rotation and `kid` work. Document
secret handling: no secrets in env dumped to logs, redaction in the logger.
**Acceptance:** a token with an unknown `kid` is rejected; issuing a new `kid` does not invalidate
existing tokens until their `exp`.

---

## M5 — Custody that is true, keys that are not in env (18 days)

Order matters: A5.1 can ship alone and is what most buys credibility.

### A5.1 — Turnkey as the agent signer

**Files:** `src/wallet/agent-wallet.ts`, `src/mpc/` (delete the Lit simulation or mark it clearly)
**Do:** Implement a `Signer` interface with a Turnkey backend (`@turnkey/sdk-server`, Apache-2.0) that
signs the EIP-712 `Payment` struct. Policies: per-tx cap, payee allowlist, `chain_id` predicate — all
expressible in Turnkey's `eth.eip_712` namespace. Turnkey's policy language is **stateless**, so the
rolling counter stays in our engine and on chain.
**Acceptance:** a test against a Turnkey test organisation signs and verifies a payment; a payment
above the policy cap is refused by the signer, not only by our engine. If no credentials exist, the
card is blocked and reports exactly what is needed.

### A5.2 — Safe as the authority owner (Base only)

**Files:** `contracts/AbundanceTreasuryEscrow.sol`, `scripts/deploy-safe.ts`, `docs/CUSTODY.md`
**Do:** Deploy Safe v1.4.1 (LGPL-3.0, unmodified) per entity on Base, three owners (sponsor, manager,
guardian) at threshold 2, and make the Safe the escrow's admin so A1.3's setters answer to it. **Do not
do this on Aevum** unless the customer asks: `eth_getCode` is `0x` at every canonical Safe address
there, so we would be the ones vouching for the singleton.
**Acceptance:** a Base testnet run shows a cap change requiring two Safe confirmations and an
in-policy payment needing none.

### A5.3 — Zodiac Roles v2 for the hot path

**Files:** `contracts/`, `docs/CUSTODY.md`
**Do:** Install Roles v2.1.1 (LGPL; v3 is BUSL-1.1 until 2030-03-01 and cannot ship) as a Safe module
with a repeating allowance and a single permitted target: the escrow's settlement entry point. The
agent is a member, never an owner, and no selector that widens its envelope may appear in the role.
**Acceptance:** a test proves the agent cannot call any function outside its role, including the
setters from A1.3.

### A5.4 — Recovery and rotation runbook

**Files:** `docs/OPERATIONS.md`
**Do:** Written procedures for: lost sponsor key (guardian + manager), lost manager key, compromised
agent key (revoke the role, rotate), Safe owner swap on Base. Each with the exact commands.
**Acceptance:** a dry run of the compromised-agent-key procedure on testnet, with the transaction hashes
recorded.

---

## M6 — Enterprise readiness (after M4/M5)

Ordered by what a procurement process asks for first.

| Card | Work | Why now |
|---|---|---|
| A6.1 | Cedar (`@cedar-policy/cedar-wasm`, Apache-2.0) at the policy call site, with approver sets and cumulative budgets, persisting `policyVersionHash` and `determiningPolicies` | The first customer rule ("$25k payroll needs CFO + one independent manager") cannot be expressed in six hardcoded checks |
| A6.2 | SOC 2 readiness: controls running before the observation clock starts | 3-12 month window; starting late delays every enterprise deal |
| A6.3 | ERC-8004: implement the real registries or delete the claim entirely | A canonical client reverts against our contract today |
| A6.4 | MCP over streamable HTTP with OAuth 2.1 and RFC 8707 resource binding | No hosted agent can reach a stdio server |
| A6.5 | Travel-rule capture and wallet screening (address layer) | Name screening alone is half the control |

---

## 3. Agent working agreement

Every task card is handed to an agent with this envelope:

```
You are working in the Abundance Protocol 2.0 repo (TypeScript + Hono + Foundry).
Non-negotiables: docs/ROADMAP.md §1. No GPL/AGPL/BUSL. Not a custodian. Claims need tests.

CARD: <id> — <title>
GOAL: <one sentence>
FILES: <the files to touch; you may add tests and migrations>
DO: <the numbered steps from the card>
ACCEPTANCE: <the tests that must exist and fail without the change>
GATE: npx tsc --noEmit && npx vitest run && forge test (if Solidity changed)
BRANCH: m<N>/<card-id>-<slug>
REPORT: what changed, the gate output with counts, what you could not verify, and any licence you added
```

Rules for the reporting agent:

- Quote real command output. If you could not run something, say so and say why.
- If the card turns out to be wrong about the code, say so and stop — do not design around it silently.
- Never weaken a test to pass. If an existing test encodes a false claim, rewrite it to assert the
  correct behaviour and say that you did.
- One card per branch. No drive-by refactors.

## 4. Risk register

| Risk | Where it bites | Mitigation |
|---|---|---|
| Signing vendor outage | Agent cannot pay; revenue stops | Policy-enforced single-signer hot path with an on-chain cap; a documented manual path; no single vendor for authority and hot keys |
| Self-deployed Safe on a custom chain | Auditor asks who deployed the singleton | Base default; Aevum labelled devnet for custody |
| Sanctions data licence | yente code is MIT, OpenSanctions data is CC-BY-NC on the free tier | Budget a paid licence before a commercial pilot; it becomes a sub-processor in the buyer's review |
| Escrow immutability | A cap bug cannot be patched in place | Dual-control `drainTo` migration path (A1.4) plus a rehearsal runbook |
| Claim drift back into the docs | The exact failure this roadmap exists to fix | A test per invariant; `/security` page states open defects; `VERDICTS.md` updated in the same PR as any capability change |
| Licence contamination | GPL/AGPL in a distributed product | Licence gate in review; the reference-only rule in §1 |

## 5. Exit criteria

**Design-partner ready** when all of these are true and demonstrated, not asserted:

1. A stranger runs `docs/QUICKSTART.md` and completes a settlement on Base testnet without asking us a
   question.
2. The payment path requires two distinct signers for anything outside the hot-path cap, proven by a
   Foundry test.
3. `paymentId` survives a restart and a concurrent duplicate, proven against PostgreSQL.
4. The audit chain detects an edit and a deletion, proven by the harness.
5. Two daemons behind a load balancer both authenticate one session and share one rate limit.
6. `README.md`, `docs/SITE.md` and `AGENTS.md` contain no claim that a test does not back.

**Enterprise ready** adds M6 and the external artifacts nothing in this repo can substitute for: a
third-party contract audit, a SOC 2 Type II report, insurance, and a pen test.
