# Abundance Protocol 2.0 — Changelog

All notable changes to Abundance Protocol 2.0 are documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) · Versioning: [Semantic Versioning](https://semver.org/spec/v2.0.0.html)

---

## The narrative so far

**v1.0.0 — The network.** A decentralized compute and labor network: rent GPUs, run agents, settle on Bitcoin Lightning with escrow-until-verified. The foundation.

**v2.0.0 — The treasury.** The realization that agents need to *hold and spend* money, not just earn it. Abundance Bank: a zero-human treasury where caps, custody, and settlement are enforced by code. This release adds the institutional layer — auth, RBAC, MPC custody, x402, double-entry ledger, SOC 2 logging — and then **hardens it through an adversarial security audit** that found and fixed critical flaws in the most sensitive paths (lockout, MFA, custody signatures, the dual-control kill switch).

The through-line: *the rules are a program, not a policy document.* Every version makes that sentence more true.

---

## [0.1.1] — 2026-11-28

Public suite alignment release (`@dirgha/abundance`, prepared for repository rename from `Dirgha-AI/abundance-protocol` to `Dirgha-AI/abundance`). Consolidates milestones M0–M3, A4–A6, and S2–S7 onto a clean public tree.

### Verified Highlights
- **73 Foundry smart-contract tests passing across 7 suites (`0` failed):** `AbundanceTreasuryEscrowTest` (17), `ERC8004RegistriesTest` (18), `EscrowApprovalTest` (12), `ZodiacRolesTest` (9), `DeterministicDeployTest` (6), `ReputationRegistryAuthTest` (6), `DeployScriptTest` (5).
- **On-chain dual-signature authority:** EIP-712 sponsor + manager signatures on `settleX402Payment`, dual-signed policy envelopes and splits, rotatable roles, 2-of-3 Safe + Zodiac Roles v2.1.1 hot-path bounding, and checks-effects-interactions (CEI) fix with Slither gating.
- **Durable multi-replica state & standards:** PostgreSQL-backed `paymentId` non-reuse, shared auth/OIDC/MFA/multisig/rate-limit state, Base as default chain with finalized-block check and CREATE2 deploys, Cedar policy call site, MCP over HTTP with OAuth 2.1, AP2 mandates (`S5`), and MPP over x402 exact (`S6`).
- **Public repo hygiene:** Archived earlier internal working/audit drafts into `docs/archive/`, updated `package.json`, `SECURITY.md`, and `README.md` to active `hello@dirgha.ai` / `salik@dirgha.ai` contacts, and mirrored `.gitea/workflows/ci.yml` for self-hosted Linux CI.

## [Unreleased]

### Added
- **astra-exp G3 heuristic campaign** (`astra-exp/src/astra_exp/g3.py`, `results/g3/`): 11,168-economy campaign on fresh seeds 17+ covering nine shock families (including held-out `energy_shock`, `capacity_shock`, `mild_compound`, `severe_compound`, `early_compound`, `late_compound`), ten rule-ablation variants (leave-one-rule-out, coarse global cap, group-only, binary clamp), five ordering modes, long-attack starvation probes, one- and two-dimensional threshold sweeps, ±10-tick attack-timing offsets and two held-out ownership graphs (R3 two swarm clusters, R2solo independent owners). New `astra-exp g3` subcommand; 37 tests. Findings: the adversary-attributable effect survives held-out timing/graph/severity, but honest-channel non-inferiority does not (the aggregate issuance cap is procyclical and flips the parent contrast positive on capacity-led shocks); see `astra-exp/results/g3/g3.md`. Synthetic economy, no economic claim.
- **Drift gate workflow.** `.github/workflows/drift-gate.yml` calls the org-wide reusable gate (`Dirgha-AI/.github/.github/workflows/drift-gate.yml`, pinned to a commit SHA) on every pull request and push to `main`; it fails on version, manifest, naming and doc drift for this repository.
- **post-labor-sim v0.1.0-alpha — deterministic SFC ledger Sprint 1** (`post-labor-sim/`): an isolated Python package (no dependency on the pay module) with a double-entry stock-flow-consistent ledger in integer cents, five policy regimes (Status Quo, UBI, UHI, NIT, zero-rake) on a synthetic 12-household population, BLAKE3 run receipts with an offline verifier, a Markdown/JSON comparison report, 53 tests and a dedicated CI workflow (`.github/workflows/post-labor-sim-ci.yml`). Synthetic, uncalibrated, no economic claim.

### Security
- **x402 bazaar discovery catalog hardened against client-controlled poisoning.** Only successful `/settle` writes to the public discovery catalog (`/verify` is read-only); cataloged terms must be treasury-validated (registered scheme/network, treasury listing seller as `payTo`) and sanitized (canonical fields only, `extra` clamped); treasury listing URLs are never cataloged and live treasury listings always win over cataloged entries for the same resource; the catalog is bounded at 500 client-derived entries with oldest-first eviction; client `description` is control-character-stripped and clamped to 300 chars and `mimeType` is allowlisted. Client-echoed builder-code `w`/`m` values are validated with the same Schema 2 rules as the encoder, and a stale idempotency claim can no longer overwrite a newer claim when it completes. Tests: `tests/payments/x402-extensions.test.ts`, `tests/payments/x402-extensions-routes.test.ts`, `tests/payments/builder-code.test.ts`.
- **GitHub Actions pinned to commit SHAs.** Every `uses:` in `.github/workflows/ci.yml`, `.forgejo/workflows/ci.yml` and `.gitea/workflows/ci.yml` is pinned to a full 40-hex commit SHA (10 references). Regression test: `tests/workflow-pins.test.ts`.
- **Dependency advisories reduced from 33 to 21 (5 High to 2 High, 12 Moderate to 4 Moderate).** `es-toolkit` is overridden to `^1.53.1` (resolves 1.54.0), clearing the three High advisories on `es-toolkit`, `@walletconnect/core` and `@walletconnect/sign-client`. OpenTelemetry moves to the fixed 2.12.2 line (`@opentelemetry/exporter-trace-otlp-http` 0.223.3, `@opentelemetry/resources` 2.12.2, `@opentelemetry/sdk-trace-base` 2.12.2), clearing all 8 OpenTelemetry Moderate advisories. Both `package-lock.json` and `bun.lock` are updated. The remaining 2 High advisories (`libp2p` and `@libp2p/peer-store`) need the libp2p 2.x to 3.x ecosystem migration (interface 2 to 3, gossipsub package swap) and the 4 Moderate (`glob`, `minimatch`, `vite-plugin-pwa`, `workbox-build`) need a `vite-plugin-pwa` downgrade; both are left for a dedicated change.

### Added

- **x402 extensions parity — payment-identifier, offer-receipt, bazaar discovery, builder-code Schema 2** (`src/payments/x402-payment-identifier.ts`, `x402-offer-receipt.ts`, `x402-bazaar.ts`, `builder-code.ts`, `src/routes/bank.ts`, `src/db/migrations/019_x402_payment_identifiers.sql`): every 402 challenge now declares `payment-identifier` (client idempotency id, 16–128 chars; new id processes and caches the response, same id + same terms replays it, same id + different terms is `409 Conflict`, missing required or malformed id is `400`; durable records in `x402_payment_identifiers`), `bazaar` (input/output discovery declaration; `GET /api/x402/discovery/resources` and `GET /api/x402/discovery/search` expose treasury listings plus cataloged resources; the facilitator reports `EXTENSION-RESPONSES` outcomes), and — when configured — `offer-receipt` (EIP-712 signed offers in the 402 and a signed receipt in `PAYMENT-RESPONSE`, `X402_OFFER_RECEIPT_PRIVATE_KEY`) and `builder-code` (ERC-8021 Schema 2 CBOR `a`/`w`/`s`/`m`; `BASE_BUILDER_CODE`, `X402_FACILITATOR_BUILDER_CODE`, `X402_SERVICE_BUILDER_CODES`). `@x402/extensions` is now a direct dependency and `GET /api/x402/supported` lists the enabled extensions. Tests: `tests/payments/x402-extensions.test.ts` (20), `tests/payments/x402-extensions-routes.test.ts` (13), `tests/payments/builder-code.test.ts` (10).

- **x402 V2 facilitator surface and canonical error handling** (`src/payments/x402-facilitator-server.ts`, `src/payments/x402-errors.ts`, `src/routes/bank.ts`): the treasury now serves the protocol's own facilitator contract alongside its resource route. `GET /api/x402/supported` is public and returns `{ kinds, extensions, signers }` for the adapter's settleable networks (exact and upto, with the facilitator address in `extra.facilitatorAddress`); `POST /api/x402/verify` and `POST /api/x402/settle` are authenticated, audited, and delegate to the reference `@x402/core` facilitator with the exact-EVM and upto-EVM schemes. The facilitator wallet is not a public relayer: sandbox sessions cannot broadcast settlements (403), and `/settle` only settles on registered networks and to payees the treasury knows. Verification failures return a refreshed `PAYMENT-REQUIRED` challenge carrying the protocol error code; settlement failures return `PAYMENT-RESPONSE` with `errorReason`/`errorMessage`/`transaction`; `settlement_pending` is preserved as a non-terminal outcome with the broadcast transaction hash. The facilitator client now sends the spec request shape (`{ x402Version, paymentPayload, paymentRequirements }`) and parses `{ kinds, extensions, signers }` while keeping its legacy `schemes`/`networks` fields. Tests: `tests/payments/x402-facilitator-server.test.ts` (22).

- **Orders module — Phase 0–1 order-and-payment system of record** (`src/orders/`,
  `src/routes/orders.ts`, `docs/ORDERS.md`): pinned `dirgha.job.v1` validator with
  zero-rake enforcement (platform fee 0, beneficiary-only allocations summing exactly
  to the accepted amount, third-party costs separate); RFC 8785 canonical JSON,
  strict parsing and Ed25519-signed bids/approvals; event-sourced store with
  hash-chained events, replay and optional JSONL log; explicit job/funds/execution/
  milestone state machines; escrow reservations, partial releases, refunds and
  scoped dispute resolutions over the existing bank ledger (`protocol: 'job_escrow'`)
  with deterministic wallet operation keys for crash safety and pending/unknown
  reconciliation; approval binding to action, amount, beneficiaries, wallet, terms
  digest and wallet policy revision (dual control, replay/forgery/expiry/stale-policy
  refusal, model approvers forbidden); public/private projection separation with
  allowlisted public events; receipt bundles separating execution from financial
  evidence; typed HTTP service at `/api/v1/jobs`, `/api/v1/operations` and
  `/api/v1/public/*`; 111 tests under `tests/orders/`.

- **Encrypted-file signer** (`src/wallet/file-signer.ts`, E0.2): the CLI/dev
  `WalletSigner` backend — scrypt + AES-256-GCM key file (0o600), wrong-passphrase and
  tamper indistinguishable by design, generation round-trip asserted. Production paths
  remain Turnkey (policy next to the key) and platform keystores behind the same interface.

- **Multi-chain facilitator wallets** (`X402V2Adapter`): verify/settle now resolve the
  scheme by the requirements' network — env-built per-chain wallets (Fiat wallet cache,
  Builder Code suffix per chain rules) instead of always using the adapter's own chain
  wallet. Injected signers keep single-scheme behaviour; unknown networks and missing
  per-chain keys refuse explicitly, naming the chain. `canSettleOn(network)` added.

- **Base Builder Codes (ERC-8021) support** (`src/payments/builder-code.ts`): hand-encoded
  suffix (Base docs test vector pinned in tests, no new dependency), `BASE_BUILDER_CODE`
  env parsing that fails loud on malformed codes, and facilitator wallet wiring —
  `facilitatorWalletFromEnv` sets viem `dataSuffix` on Base/Base-Sepolia only when the
  env var is present. Attribution only; never used for payouts or app logic.

- **Celo (42220) and Celo Sepolia (11142220) in the chain registry** (`src/config/chains.ts`), with
  Circle USDC (`0xcebA9300f2b948710d2653dD7B07f33A8B32118C` mainnet,
  `0x01C5C0122039549AD1493B8220cABEdD739BC44E` Sepolia) per the Celo x402 docs. Registry-only: no
  escrow is deployed on either network yet, so both entries carry no escrow address.

### Fixed

- **Payroll concurrency stress and review follow-ups.** `tests/stress/engine-concurrent-stress.ts` adds
  scenario S8: `runPayrollCycle` racing 10 direct x402 settles on the same 600 tUSD8 daily remainder
  (the pre-loop session-key awaits sit between the policy read and the debit). With the per-entity
  lock the payroll run settles 3 schedules (555 tUSD8), the 10 settles are blocked, the day total
  stays under the limit and the ledger matches the resolved operations. Also corrects the test
  counts in `AGENTS.md` and the gitea/forgejo workflow labels (87 Foundry tests across 8 suites;
  88 vitest files, 853 pass, 55 skipped without `DATABASE_URL`), notes in
  `docs/contracts/overview.md` that the engine lock is per process (not a distributed lock), and
  fixes the anvil stress test's output-path comment and its dead `forge build` fallback.

- **Concurrent spend intents are serialized per entity in the treasury engine.** `settleX402Payment`,
  `createEscrowJob` and `runPayrollCycle` now run under a per-entity promise chain
  (`withEntitySpendLock`). The policy check reads `dailySpentMicro` before awaits (on-chain
  verification, session-key lookup, AP2 mandate check) and the debit happens after them, so
  concurrent intents for the same entity could all pass the cap check and all debit: 30 concurrent
  session-key or live-verification intents of 100 tUSD8 spent 3,184.50 against a 1,184.50 limit and
  wrote 30 settled ledger rows for 10 resolved settlements. With the lock, the same stress settles
  10, refuses 20, and leaves the ledger and balance consistent.

- **`paymentId` is a single-use key on chain.** `AbundanceTreasuryEscrow` now records
  `paymentIdUsed[entityId][paymentId]` on both `settleX402Payment` and
  `settleX402PaymentWithApproval` and refuses a reused id with `PAYMENT_ID_USED`. Before, two
  dual-signed approvals that shared a `paymentId` but carried distinct nonces both settled; the
  nonce was the only on-chain replay key.

- **`lockTaskEscrow` enforces `hotPathCap`.** A single key can no longer lock more than the
  dual-signed hot-path ceiling in escrow; the check matches `settleX402Payment`
  (`EXCEEDS_HOT_PATH_CAP`, reverting the recorded day spend).

- **Concurrent-spend stress suites.** `test/ConcurrentSpendStress.t.sol` (same-block Foundry
  intents, 10 tests incl. a 1,000-run fuzz), `tests/stress/anvil-concurrent-stress.test.ts`
  (concurrent transactions on anvil, 5 tests) and `tests/stress/engine-concurrent-stress.test.ts`
  (50-100 concurrent intents against the engine, replay registry and HTTP route, 8 scenarios).

- **CI: the contracts gate runs before the test gate, and Slither's output directory exists.**
  `scripts/ci-local.mjs` now runs `forge test` before `vitest run`, so the anvil suites find the
  Foundry artifacts in `out/` on a fresh runner instead of failing with `ENOENT` in `beforeAll`
  (`tests/erc8004/client.anvil.test.ts`). The `contracts-static` job creates `artifacts/` before
  Slither writes `artifacts/slither.json`, so a clean analysis no longer fails on a missing
  directory.

- **Custody execution submits through the Safe adapter instead of fabricating a hash.**
  `TwoOfThreeCustody.executeProposal` no longer returns a sha256-invented `txHash`: it calls
  the configured `SafeProtocolAdapter.executeIfThresholdMet` exactly once with the caller-supplied
  SafeTx and owner SafeTx signatures, returns only the adapter's hash, and throws typed
  `CustodyExecutionError`s (`CUSTODY_SAFE_UNCONFIGURED` / `CUSTODY_SAFE_EXECUTION_INPUT_REQUIRED`)
  when unconfigured, leaving the proposal `approved`. Custody Approval signatures are never
  forwarded as SafeTx signatures (different digest). Session-key caps are now documented as
  enforced off-chain only (`SESSION_KEY_TRUST_ASSUMPTION`, `docs/guides/session-keys.md`);
  on-chain enforcement remains a future step.

- **The Docker image's daemon actually starts, and its health check reports `healthy` (T-185).**
  Three bugs stacked: `dist/` was loaded as ESM although `tsc` emits CommonJS, `libp2p@2.10.0`
  publishes only an `import` condition while `tsc` rewrites `import('x')` to `require('x')`, and
  libp2p's peer store calls `Promise.withResolvers` (Node 22+) on the Node 20 image. `dist/` is
  marked CommonJS, the mesh loads through a genuine dynamic `import()` built with the `Function`
  constructor, and the daemon installs a `Promise.withResolvers` polyfill before anything starts the
  node. A `docker run` on the server reached `State.Health.Status=healthy`, answered `GET /health`
  with `200 {"status":"healthy",...}` on port 3000 with no `DATABASE_URL`, and logged no
  `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- **The libp2p mesh is opt-in, so the default daemon opens one port and never loads the vulnerable
  peer store (T-183).** `BUCKY_MESH_ENABLED=true` (or `1`) is now required before
  `services.node.start()` is called; unset or any other value leaves the mesh offline. The shipped
  deployment therefore exposes only `:3000`, uses no bootstrap peers by default, and keeps
  `@libp2p/peer-store` (GHSA-vrf4-mx87-p53w) off the default path. `src/daemon/mesh-gate.ts`,
  `tests/daemon/mesh-gate.test.ts`.
- **`ws` moved off its advisory range without a major bump (T-183).** Nested `overrides` pin
  `ws@8.23.1` under `viem`, `ethers`, `isows` and `@ethersproject/providers`; WalletConnect stays on
  its `ws@7` line because that version is not in the affected range. This clears the high advisories
  that `npm audit` attributes to `viem`, `@x402/*`, `@turnkey/*`, `@safe-global/*`,
  `@signinwithethereum/siwe` and `ethers`, all of which are "via `ws`". No code path constructs a
  `ws://` or `wss://` transport - every RPC client uses viem's `http()` - so the advisory was not
  reachable in the first place, but the lockfile is
  now clean. `npm audit --json` high count: 12 -> 2 (both libp2p). `bun.lock` was regenerated with
  the same override so scanners that read it no longer report `ws@8.21.0`.
- **The x402 settlement integration test decoded `PAYMENT-REQUIRED` as raw JSON.** The header is a base64 x402 V2 value from `encodePaymentRequiredHeader`; `tests/routes/bank.integration.test.ts` called `JSON.parse` on it and failed with `Unexpected token 'e'`, so a correct challenge read as a broken one. It now uses `decodePaymentRequiredHeader` from `@x402/core/http`, the same decoder the V2 suite already uses. `tests/routes/bank.integration.test.ts` and `tests/security/security.test.ts`: 98 passed.
- **`lockTaskEscrow` now writes state before it moves tokens** (enterprise 2.2, Slither
  `reentrancy-no-eth`). The job record, the per-entity total and the global total are
  written before `tusd8.transferFrom`, so a re-entrant or hook-bearing token sees the job as
  already locked; `nonReentrant` stays as the second line of defence, and a failed transfer
  still reverts every write. `docs/security/SLITHER_REPORT.md` records the full triage of the
  31 findings (one fixed, seven and one false positives, seventeen accepted timestamp checks),
  and the new `contracts-static` CI job runs Slither with `--fail-medium` so a new finding at
  medium or above fails the build.
- **The anvil Safe test raced its own transaction** (`tests/contracts/safe.anvil.test.ts`).
  `executeTransaction` resolves with a hash, not a receipt, so the balance assertion could run
  before the transfer was mined and fail under load (it passed alone and failed in the full
  suite). The test now waits for the receipt and asserts `status === 'success'` before reading
  the balance.
- **A payer could dispute a delivered job and refund itself** (`contracts/AbundanceTreasuryEscrow.sol`).
  `settleTaskEscrow` and `refundEscrow` on a `DISPUTED` job now require
  `msg.sender == policy.managerAgent` (`DISPUTE_NEEDS_MANAGER`); before, the payer passed both checks,
  so it could take the work, dispute, and reclaim the funds. Undisputed timeouts still refund to the
  payer or the sponsoring member. `testEscrowLockSettleConservesFundsAndPreventsDuplicateSettlement`
  and `testRefundClearsTheEntityObligation` cover the paths.
- **The escrow could be insolvent per entity with nothing to check it against.** Locked funds were
  tracked only in aggregate, so an entity's escrows could be unbacked while the totals looked fine, and
  a caller had no way to ask. `lockTaskEscrow` now adds to `escrowedByEntity[entityId]` and
  `totalEscrowed`; settlement and refund subtract from both; `solvency()` returns
  `(tokenBalance, obligations, solvent)` from `tUSD8.balanceOf(this)` against `totalEscrowed`.
  `testSolvencyStatementCoversEveryLockedEscrow` exercises it with two entities' jobs.
- **Every durable store opened its own PostgreSQL pool.** A daemon runs a dozen of them and the test
  suite builds dozens more, which reached `max_connections` and failed with "sorry, too many clients
  already". The long-lived stores now share one pool per database URL (`src/db/pool.ts`,
  `PG_POOL_MAX`, default 5); stores that close their pool (the ledger, the session store, the DAO)
  keep their own.
- **The audit-chain migration could not be applied to a fresh database** (`src/db/migrations/003_audit.sql`).
  It used `digest()` without creating `pgcrypto`, so a restore rehearsal on a brand-new database failed at
  migration 003. The migration now creates the extension itself, which is what `scripts/backup-db.sh verify`
  already did for its restore target.
- **`scripts/backup-db.sh verify` collided with the backup it was checking.** Its tamper fixture inserts a
  fixed chain (`a1`–`a3`), so against a restored database that already held those rows it stopped with a
  duplicate key. It now truncates the throwaway rehearsal copy first; the restored row count and audit head
  are compared before that. A full rehearsal is recorded in `docs/OPERATIONS.md` (118 ms backup, 228 ms
  restore + chain verify, tamper caught, heads equal).

- **The same offer in MPP's dialect** (S6, `src/payments/mpp.ts`). The Machine Payments
  Protocol standardises the 402 negotiation — Challenge in `WWW-Authenticate: Payment
  id=…, method="exact", intent="charge", request="<b64url>"`, Credential in `Authorization:
  Payment <b64url>`, `Payment-Receipt` on success — and its `exact` method carries an x402
  `PaymentRequired` inline, which is what this server already produces. So `/api/x402/resource/:id`
  emits the MPP challenge beside `PAYMENT-REQUIRED`, and a credential is translated into the
  `PAYMENT-SIGNATURE` the existing path verifies: one settle path, one replay registry. A
  malformed credential is a retryable 402 problem; `Authorization: Bearer` still reaches the
  auth layer. The card rail (Visa TAP) is not part of this.

### Added

- **`abundance` bin and a testable MCP surface (T-125).** `package.json` exposes `abundance` and
  `abundance-mcp`. `abundance serve` starts the existing daemon, `abundance mcp` delegates to the
  same stdio MCP server, and `abundance health` / `abundance status` probe a running HTTP API. No
  treasury logic is re-implemented. `tests/mcp/server.test.ts` drives a real MCP client over an
  in-memory transport (tool list, `get_state`, unknown tool, invalid arguments);
  `tests/cli/abundance.test.ts` covers the commands and the health probe.
- **Every HTTP request is a trace span, once a collector is configured** (enterprise 2.1,
  `src/observability/otel.ts`, `src/middleware/tracing.ts`). With `OTEL_EXPORTER_OTLP_ENDPOINT`
  set the daemon exports OTLP/HTTP traces (SigNoz, Jaeger, any collector); without it the
  OpenTelemetry API returns no-op spans, so a laptop run pays nothing. Each span carries the
  method, the route template, the status code, and the exception on failure, and handlers run
  inside its context so settlement and database work appear as children. Identifiers never
  reach the span: the route template comes from the app's route table
  (`/api/bank/accounts/:id`), falling back to the metrics normalizer, so a trace backend cannot
  be used to enumerate accounts. `tests/observability/tracing.test.ts` asserts one span per
  request, the 5xx error status, the recorded exception, and that no account id appears in any
  attribute.
- **A payment can show *why* it was authorised** (S5, `src/payments/ap2-mandate.ts`,
  `src/db/mandate-store.ts`). An AP2 `ap2/0.2` mandate is the principal's signed grant: one
  payee, a single-payment ceiling, the chain and escrow it is bound to, the agent it
  authorises, a validity window, and a prose purpose the agent cannot change without
  invalidating the signature. `assertMandateCovers` refuses a payment it does not cover with
  a named reason (`payee-mismatch`, `amount-exceeds-mandate`, `expired`, `escrow-mismatch`,
  `issuer-mismatch`, …), and the issuer must be the entity treasury, so an agent cannot sign
  its own permission. Mandates live in PostgreSQL (migration `018`): `(issuer, nonce)` is
  unique and consume is a conditional UPDATE, so one mandate authorises one payment even
  across daemons. `settleX402Payment` verifies before the debit, writes
  `mandateId`/`mandateHash`/`mandatePurpose` onto the ledger row and blocks with
  `X402_PAYMENT_MANDATE_REFUSED` when it refuses; `requirePaymentMandate` makes one
  compulsory per entity, and the x402 route reads `X-AP2-Mandate`.

- **One test per security invariant, in `tests/invariants/`.** `AGENTS.md` lists seven
  guarantees; these files fail if one of them breaks, and each is named after its invariant.
  `agents-invariants.test.ts` covers 1, 4, 5, 6 and 7 against the running services:
  entity scoping, lockout accumulation surviving a restart, the MFA challenge that yields a
  token only after TOTP and only once, a rate-limit block shared by a second daemon after the
  window rolls over, and a consumed `paymentId` refused by another daemon and after a restart.
  `chain-invariants.test.ts` covers 2 and 3 by running the Foundry suites that prove them —
  the dual-control kill switch and the EIP-712 approvals bound to chain, escrow, signer set,
  nonce and deadline — and asserts by name that those tests exist and pass, so a filter that
  matches nothing cannot pass silently. It skips when Foundry is absent, like the anvil suite.
- **An entity's settlement split is configurable, inside ceilings it cannot
  outgrow** (`contracts/AbundanceTreasuryEscrow.sol`, `setEntitySplit`). The split
  was three `constant`s for every entity; it is now per entity, set at
  `incorporateEntity` to 70/20/10 and changed only by an EIP-712 approval signed
  by both the sponsor and the manager agent. The ceilings — worker ≤ 80%,
  protocol ≤ 25%, treasury ≥ 10% — are `constant`, so no key, alone or in
  agreement, can move them; raising them is a redeploy.
  `testEntitySplitIsDualSignedAndBoundedByImmutableCeilings` asserts the
  dual signature, the out-of-range refusals, and that settlement pays at the
  entity's own split. `src/contracts/escrow-abi.ts` and `escrow-client.ts` are
  regenerated from the new ABI.
- **Every treasury payment is decided by a versioned Cedar policy set, and the
  decision names the rules that made it** (`src/policy/cedar.ts`,
  `AbundanceBankEngine.evaluateOutboundPolicy`, migration `015_policy_evidence.sql`).
  The engine's guardrails were a hand-written list of if-statements: they could
  refuse a payment but could not say which rule refused it or prove the same
  rules would refuse it again. They are now compiled into a Cedar policy set
  (`cedar-wasm@4.15.0`, Apache-2.0) — one baseline `permit`, one `forbid` per
  guardrail — and evaluated once per spend. Approver sets and cumulative budgets
  are part of that set: a payment above an approver set's threshold needs the
  quorum, and an approval from outside the set is not a quorum; a cumulative
  budget's committed amount is summed from the ledger for the current window,
  never read from a mutable counter. Each decision returns
  `policyVersionHash` (sha256 over the compiled policy text) and
  `determiningPolicies` (Cedar's own diagnostics), which are stored on the ledger
  row (`policy_engine`, `policy_version_hash`, `determining_policies`) and
  appended to the audit-chain detail. An engine failure is a denial
  (`determiningPolicies: ['engine-error']`), never an allow.
  15 tests (`tests/policy/cedar.test.ts`) cover determinism, each guardrail, the
  approver quorum and outsider case, budgets on the boundary, the fail-closed
  path, and the PostgreSQL round-trip.

- **A6.4 — MCP over Streamable HTTP with OAuth 2.1 and RFC 8707 resource binding**
  (`src/mcp/http.ts`). Remote MCP clients can now discover the server
  (`/.well-known/oauth-protected-resource` per RFC 9728,
  `/.well-known/oauth-authorization-server` per RFC 8414), register through
  dynamic client registration, and obtain tokens with authorization code + PKCE
  S256 only. The `resource` parameter is required on both the authorization and
  the token request, bound into the code, and becomes the token audience, so a
  token minted for one MCP server is refused by another. Access tokens are
  HS256 JWTs; refresh tokens rotate and the rotated token is dead. `tools/call`
  additionally requires the `treasury:execute` scope. No signing secret and no
  explicit `allowEphemeralKey` is a startup error, and with no consent handler
  every authorize request is refused. Stated limit: codes, refresh tokens and
  sessions are per-process — not durable across daemons. 13 tests
  (`tests/mcp/http-oauth.test.ts`) drive the wire protocol end to end.

- **A6.5 — travel-rule capture and wallet address screening**
  (`src/compliance/travel-rule.ts`, `src/compliance/address-screening.ts`,
  migration `016_travel_rule_records.sql`). Name screening was half the control.
  Address screening now screens the payee wallet before value moves, against a
  configured vendor adapter, and fails closed: no provider, a timeout, a 5xx or a
  verdict this build does not understand all refuse the settlement, and the
  result names only the provider that actually answered. The travel-rule gate
  decides by jurisdiction (EU CASP no threshold; EU self-hosted €1,000 plus
  ownership proof; UK £800; US $3,000; FATF 1,000), validates the IVMS-101
  originator/beneficiary fields, and stores the payload with a sha256 over its
  canonical form in `travel_rule_records`. `ComplianceService.assessOutboundTransfer`
  runs both halves and records a compliance event for each outcome. 22 tests
  (`tests/compliance/travel-rule.test.ts`).

- **The hot path is bounded by a Zodiac Roles module, not by trust in the agent**
  (`contracts/zodiac/`, `test/ZodiacRoles.t.sol`, `docs/CUSTODY.md`).
  Roles v2.1.1 (LGPL) is vendored unmodified from the upstream commit because it
  is not published to npm, and attached to the custody Safe as a module. The agent
  key is a role member, never an owner: its role permits one escrow selector
  (`settleX402Payment`) under a repeating 300 tUSD8/day allowance, and everything
  else — the A1.3 setters, the token, other selectors, delegatecalls — reverts
  inside the module before any target is reached. 9/9 forge tests against a real
  2-of-3 Safe whose permission writes are executed by two owners.

- **Custody policies, proposals and approval nonces are shared by every daemon**
  (`src/db/multisig-store.ts`, `src/db/migrations/014_multisig.sql`, `src/custody/two-of-three.ts`).
  All three were process memory: a policy created on one daemon was unknown to the next, a proposal
  raised on one could not be signed or executed on another, and two daemons each starting their nonce
  counter at zero could emit two approvals carrying the same `Approval.nonce`. Policies, proposals
  and a per-entity nonce counter now live in PostgreSQL behind `MultisigStore` (the usual process-local
  `Map` fallback when `DATABASE_URL` is unset). A nonce is allocated by one atomic
  `INSERT … ON CONFLICT DO UPDATE … RETURNING`, and `UNIQUE (entity_id, nonce)` turns a reused nonce
  into a constraint violation. A signature is recorded by a conditional `UPDATE` that only matches
  while the signer has none, so two daemons signing the same signer record it once. `createPolicy`,
  `getPolicy`, `getPolicyByEntity`, `getProposal`, `rejectProposal`, `listPendingProposals` and
  `expireOldProposals` are now `async`. `tests/security/shared-multisig.test.ts` — 5/5 against real
  PostgreSQL: a policy created on one daemon and proposed against on another, a proposal raised on A
  signed on B, a concurrent double-sign counted once, distinct nonces with a database-refused replay,
  and a proposal approved on two daemons executed on a third.

- **Turnkey as the agent signer** (`src/wallet/turnkey-signer.ts`). `TurnkeySigner`
  implements the existing `WalletSigner` interface through `@turnkey/sdk-server`
  and re-checks the session policy itself before signing: chain must match, the
  payee must be allowlisted, `amountMicro` must be within the per-payment cap, and
  the typed data must be a `Payment` — anything else is refused without a call to
  Turnkey, so the signer is not a general signing oracle. `turnkeySignerFromEnv`
  names every missing `TURNKEY_*` variable. Tests: `tests/wallet/turnkey-signer.test.ts`
  7/7 (request shape, r‖s‖v assembly, each refusal path, an `AgentWallet` round
  trip). **Live proof not run:** no Turnkey organisation credentials exist in this
  workspace.
- **Custody recovery and rotation runbook** (`docs/OPERATIONS.md`): lost sponsor
  key, lost manager key, compromised agent key (session revocation,
  `AUTH_SIGNING_KEYS` rotation, Turnkey key disable, nonce check), Safe owner swap
  flagged as pending A5.2, and a note that the testnet dry run has not happened
  because there is no funded Base Sepolia key.

- **Safe 2-of-3 custody on Base** (`scripts/deploy-safe.ts`, `docs/CUSTODY.md`).
  The script deploys Safe v1.4.1 with exactly three owners and threshold 2
  through `@safe-global/protocol-kit`, refuses any other shape, and prints the
  address and receipt hash. `tests/contracts/safe.anvil.test.ts` proves it on an
  Anvil fork of Base Sepolia (2/2): owners and threshold read back, one owner's
  confirmation cannot execute a transfer, and the same transfer executes after a
  second owner confirms. The card's “Safe as escrow admin” half is impossible
  today — the escrow has no admin role — and the Base Sepolia run is still
  blocked on a funded key; both are recorded in `docs/CUSTODY.md`.

- **ERC-8004 registries** (`contracts/erc8004/`). Identity, Reputation and Validation
  registries implementing the canonical interfaces (non-upgradeable): agent ids are
  ERC-721 tokens, `agentWallet` is set through the EIP-712 `AgentWalletSet`
  signature (ECDSA or ERC-1271) and cleared on transfer, feedback is 1-based,
  revocable and summarised with decimal normalisation over an explicit client set,
  and a validation request may only be answered by its named validator with a
  0-100 response. The deploy script deploys all three and binds the reputation and
  validation registries to the identity registry. Proof: `test/ERC8004Registries.t.sol`
  18/18 and `tests/erc8004/client.anvil.test.ts` 3/3 against deployed contracts.
  `src/erc8004/client.ts` now reads these registries; the previous 0-100 "trust
  score" API is gone. The legacy `contracts/ERC8004ReputationRegistry.sol` is left
  in place, unreferenced, because file deletion needs an approval this run could
  not obtain.

- **SOC 2 readiness map** (`docs/SOC2_READINESS.md`). Every control that runs
  today is listed with the file and test that evidence it (session and refresh
  rotation, shared lockout and MFA, hashed API keys, per-route permissions, shared
  rate limits, fail-closed sanctions screening, hash-chained audit log, backup and
  chain verify, idempotent x402 settlement, escrow invariants, the release gate),
  next to the seven gaps that block an observation window. No auditor is engaged
  and the window has not started; the doc says so in the wording it asks callers
  to use.

### Changed
  (`src/db/refresh-token-store.ts`, `src/db/migrations/013_refresh_tokens.sql`, `src/bank/auth.ts`,
  `src/routes/bank.ts`). Rotation and theft detection lived in process memory: a refresh token issued by
  one daemon was unknown to the next, and a replayed token was only caught by the replica that issued
  it. Tokens and their families now live in two tables, and rotation is one conditional `UPDATE … WHERE
  revoked = FALSE RETURNING family_id`, so of two daemons presenting the same token exactly one rotates
  and the other is treated as reuse, which revokes the family for everyone. `issueJWTRefreshToken`,
  `verifyJWTRefreshToken`, `refreshAccessToken`, `revokeRefreshToken`, `getRefreshTokenFamilies` and
  `expireExpiredRefreshTokens` are now `async`. `issueJWTRefreshToken` also takes an optional
  `expiresInSeconds`, so a test can create a genuinely expired token instead of editing the store's
  internals. `tests/security/shared-refresh-tokens.test.ts` — 5/5 against real PostgreSQL: rotation on
  another daemon, a replay revoking the family and killing the honest successor, two racing daemons
  producing exactly one rotation, a revoke on one daemon honoured by the other, and the purge removing
  only the expired family.
- **OIDC authorization state is shared by every daemon, and redeemable once** (`src/db/oidc-state-store.ts`,
  `src/db/migrations/017_oidc_states.sql`, `src/identity/service.ts`, `src/routes/identity.ts`). The state,
  its nonce and its PKCE verifier were an in-process `Map`: the daemon that started the flow was the only
  one that could finish it, so a load-balanced SSO login failed at random and a restart mid-redirect
  stranded the user. One row per state now holds the ceremony with a ten-minute expiry, and redemption is
  a `DELETE … RETURNING` filtered on `expires_at`, so two replicas racing one callback cannot both exchange
  the code and an expired state leaves no usable row. `getOIDCAuthorizationUrl` is `async` and
  `/api/auth/oidc/start` awaits it, writing the row before the redirect. `tests/security/shared-oidc-state.test.ts`
  — 4/4 against real PostgreSQL: issue on A and finish on B, one redemption when two daemons race it, the
  provider binding carried across daemons, and an expired row refused and deleted.
- **Wallet sign-in challenges are shared by every daemon, and redeemable once** (`src/db/wallet-challenge-store.ts`,
  `src/db/migrations/012_wallet_challenges.sql`, `src/bank/auth.ts`, `src/routes/bank.ts`). The SIWE
  nonce was a per-process map: the daemon that issued it was the only one that could redeem it, so a
  load-balanced login failed at random and a restart lost in-flight challenges. One row per wallet now
  holds the message and expiry, and redemption is a `DELETE … RETURNING`, so two replicas racing the
  same signature cannot both succeed. `createWalletChallenge` is `async` and the route awaits it. A
  malformed signature (viem used to throw "Invalid yParityOrV value" through to the caller) now reads
  as the service's own "Cryptographic wallet signature verification failed", so the library message no
  longer leaks. `tests/security/shared-wallet-challenge.test.ts` — 4/4 against real PostgreSQL: issue on
  A and redeem on B, a fresh service still sees the challenge, two daemons racing one signature produce
  exactly one consumer, and issuing again replaces the older nonce.
- **MFA enrollment and login challenges are shared by every daemon** (`src/db/mfa-store.ts`,
  `src/db/migrations/011_mfa_state.sql`, `src/bank/auth.ts`, `src/routes/bank.ts`). Enrollment, the
  ten-minute pending window and the one-time login challenge were process memory: enrolling on one
  replica left another unable to verify, a challenge issued by one was unknown to the next, and a
  restart wiped both. Three tables now hold them, read on every call. Two updates are atomic because
  two daemons can race them: a recovery code is removed in the statement that matches it, and a TOTP
  time step is only accepted if it is newer than the recorded one, so a replayed code fails on the
  second daemon. `beginMFAEnrollment`, `confirmMFAEnrollment`, `verifyMFA`, `isMFAEnrolled`,
  `completeMFALogin` and the challenge helper are now `async`; routes and tests await them.
  `tests/security/shared-mfa.test.ts` — 4/4 against real PostgreSQL: verify on B what A confirmed, a
  replayed TOTP step refused on the second daemon, a recovery code consumed once across both, and a
  challenge issued during login on A redeemed on B and refused the second time. The first run caught a
  real bug: `jsonb - bigint` does not exist, so `WITH ORDINALITY`'s index is now cast to `int`.
- **Access tokens name their signing key, so keys rotate without logging anyone out** (`src/bank/auth.ts`,
  `docs/OPERATIONS.md`). The JWS header now carries `kid`; `AUTH_SIGNING_KEYS="kid1:secret1,kid2:secret2"`
  lists every key that may verify, the last one signs, and a token naming an unknown `kid` is refused.
  Without the variable the existing `ABUNDANCE_SESSION_SECRET` is key `default`, so nothing changes for a
  single-key deployment. `alg: "none"` and any non-HS256 algorithm are refused before any signature
  comparison, and the key is looked up by `kid` rather than trying each one. Error messages name the
  variable or the kid, never the key material. `tests/security/jws-rotation.test.ts` — 8/8: a `kid` in
  the header, an older key still verifying after rotation, an unknown kid refused, `alg: "none"` refused,
  an edited payload refused, a hand-signed token with a retired-but-listed key accepted, key material
  kept out of the error, and a failed login echoing neither the password nor a token. Rotation steps are
  in `docs/OPERATIONS.md`.
- **One account lockout for every daemon, not one per process** (`src/db/login-lockout-store.ts`,
  `src/db/migrations/010_login_lockouts.sql`, `src/bank/auth.ts`, `src/routes/bank.ts`). Five wrong
  passwords used to lock only the replica that saw them, and a restart cleared the count, so guessing
  could move to the other daemon. The count and the lock now live in `login_lockouts`, incremented in
  a single UPSERT so two replicas guessing at once cannot both read the old count; the local map stays
  as the no-database fallback. `loginWithPassword`, `isAccountLocked`, `recordFailedLogin`,
  `clearFailedLogins` and `verifyPasswordForMFAEnrollment` are now `async`; every caller and test
  awaits them. `tests/security/shared-lockout.test.ts` — 3/3 against real PostgreSQL: five failures on
  daemon A make B refuse the sixth with the right password, the lock survives a fresh service (a
  restart) and clears from any daemon, and ten concurrent failures across two daemons count as ten.
- **API keys and KYB applications are shared by every daemon** (`src/db/credential-store.ts`,
  `src/db/migrations/008_api_keys.sql`, `src/db/migrations/009_kyb_applications.sql`,
  `src/compliance/service.ts`). Both were per-process `Map`s: a key minted on one replica was unknown
  on another, and an application submitted before a restart came back as "not found". The hashed key
  and the application (with the screening it was decided on) now live in PostgreSQL, read on every
  call so there is no mirror to go stale. `validateAPIKey`, `createAPIKey`, `revokeAPIKey`,
  `listAPIKeys`, the three KYB readers and `getComplianceSummary` are now `async`; every caller and
  test awaits them. Without `DATABASE_URL` the same interface runs over an in-process map, so single-
  daemon development is unchanged. `tests/compliance/shared-credentials.test.ts` — 5/5 against real
  PostgreSQL: a key minted on daemon A authenticates on B, a revocation on A is refused by B, an
  expired key is refused on B, a KYB application survives a fresh service (a restart) and is
  listable by status there, and a review on B is visible on A.
- **One rate limit for every replica, and one a restart remembers** (`src/db/rate-limit-store.ts`,
  `src/db/migrations/007_rate_limit_windows.sql`, `src/compliance/service.ts`,
  `src/compliance/middleware.ts`, `src/routes/bank.ts`, `src/middleware/metrics.ts`). The counter and
  the temporary block moved from a per-process `Map` into `rate_limit_windows`; each hit takes the
  row `FOR UPDATE` inside a transaction so two daemons cannot both spend the same slot, and a restart
  reads the blocks back. No new dependency was added (`rate-limiter-flexible` is not used — the
  algorithm is 40 lines and keeps the existing window/block semantics). `checkRateLimit` is now
  `async`: every caller awaits it. Without `DATABASE_URL` the same algorithm runs over a local map,
  so single-process and test setups keep working; `RateLimitStore.durable` says which mode is live.
  `tests/compliance/shared-rate-limit.test.ts` runs two stores on one database and a third standing
  in for a restart.

- **A logout is durable and shared, not a memory in one process** (`src/db/session-store.ts`,
  `src/db/migrations/006_auth_sessions.sql`, `src/bank/auth.ts`, `src/routes/bank.ts`). Access
  tokens stay self-contained (HMAC + claims, checked without I/O), but the revocation set they are
  checked against now lives in PostgreSQL (`auth_revoked_jtis`, mirror loaded on boot and refreshed
  every 5 s, with the local set kept as a no-database fallback). `auth_sessions` records every issued
  `jti` and stamps `revoked_at` on logout, so the database keeps an auditable history instead of the
  daemon forgetting it. `POST /api/auth/logout` awaits the write before it answers.
  `tests/bank/shared-sessions.test.ts` runs two
  auth services on one database: a session issued by one verifies on the other, a logout on one is
  refused by the other, and a fresh service (a restart) still refuses it.

- **Demo fixtures are opt-in** (`src/bank/engine.ts`, `src/daemon/app.ts`, `src/daemon/index.ts`).
  `new AbundanceBankEngine()` now starts with no entities, no listings and an empty ledger;
  `AbundanceBankEngine.withDemoState()` and the daemon's `--seed-demo` flag are the only ways to load
  the Helios/Veridian fixtures, and `NODE_ENV=production` refuses to seed at boot ("Refusing to seed
  demo data…"). A deployment renders empty states until its own entities exist. The daemon enables
  the ledger sandbox for x402 settlement outside production only; production keeps the secure
  defaults. `tests/bank/demo-seed.test.ts` pins all of it.

- **Settlement waits for the chain's `finalized` block, not a confirmation count**
  (`src/payments/onchain-verifier.ts`, `src/config/chains.ts`, `docs/CROSSCHAIN.md`). A receipt is
  credited only when its block number is at or below `getBlock({ blockTag: 'finalized' })`; an RPC
  that cannot report the tag, or reports a block with no number, fails closed. `confirmations` stays
  in `ChainConfig` as an advisory operator/dashboard expectation and no longer gates settlement —
  block depth is sequencer trust, not finality. `tests/payments/finality.test.ts` stubs the RPC and
  covers below-head, at-head, above-head (even when buried), missing-method and numberless cases.

### Fixed

- **A USDC chain could not quote a payment at all** (`src/payments/x402-v2.ts`). The adapter resolved
  its advertised `accepts` symbol per chain, but `settlementToken()` hardcoded `tUSD8`, so
  `assertSupported()` and `requirementsFor()` threw on Base and Base Sepolia ("requires tUSD8 on
  base-sepolia; configured tokens: USDC") and the A2.4 proof never reached the chain. The own-chain
  requirement now uses the chain's settlement token for the asset as well as the EIP-712 domain
  (previously the domain came from the token while `asset` came from the challenge's `tokenContract`).
  `tests/payments/base-facilitator.test.ts` drives the probe and requirements on Base Sepolia and
  asserts the USDC address and domain; on a live run against chain 84532 the adapter reported 1798
  bytes of USDC bytecode, an `ECRecover` revert for the EIP-3009 probe, and USDC `0x036C…CF7e`
  requirements, exiting 2 only for the two unfunded keys.

- **`npm start` could not boot.** `tsconfig.json` maps the `@x402/*` subpaths onto `.d.ts` files so
  the legacy `node` moduleResolution can type-check them, and `tsx` followed those mappings at
  runtime — `import { ExactEvmScheme } from '@x402/evm/exact/facilitator'` died with "does not
  provide an export named". `tsconfig.runtime.json` drops the paths and `start`, `dev` and `mcp` use
  it. Checked by booting the daemon: it reaches "Detecting hardware..." and serves.

### Added

- **A payer-side example** (`examples/pay-x402.ts`). Reads the 402, signs an EIP-3009
  `TransferWithAuthorization` with the SDK's exact-EVM client scheme (no gas, no funded account),
  resends `PAYMENT-SIGNATURE`, and prints the settlement or the server's exact refusal with exit 2.
  `--sandbox` settles the same challenge in the ledger when the daemon has no chain, which is how a
  fresh clone sees a receipt.
- **A typed escrow client and its Anvil proof** (`src/contracts/escrow-client.ts`,
  `src/contracts/escrow-abi.ts`, `scripts/generate-escrow-abi.ts`,
  `tests/contracts/escrow-client.anvil.test.ts`). The ABI is generated from the Foundry artifact, so
  the client cannot drift from the deployed interface. Writes simulate, send, wait for the receipt
  and require `success`; a refusal surfaces as `EscrowWriteError` with the escrow's reason
  (`PAYEE_NOT_ALLOWLISTED`, `NONCE_USED`); a client bound to one chain refuses a wallet on another.
  The test starts Anvil, deploys the token and escrow, and drives six paths, including a check that
  `approvalTypedData` hashes to the contract's `paymentApprovalDigest` and a 70/20/10 task settlement.
  Skips itself when Foundry is absent.
- **The first run in one command** (`scripts/first-run-smoke.ts` → `npm run demo:first-run`,
  `docs/QUICKSTART.md`). Boots the real router and walks create entity → fund → session key with caps
  → publish an x402 resource → pay it, with the seller allowlisted first because the engine refuses
  an unknown payee. Prints the ledger delta and, with Foundry present, settles the same amount on a
  local Anvil escrow so the on-chain delta is shown too.

- **A Base Sepolia settlement harness** (`scripts/x402-base-sepolia-proof.ts`,
  `tests/payments/base-facilitator.test.ts`, `docs/X402.md`). The harness runs the production
  `X402V2Adapter` — `acceptsFor`, verify, settle — against chain 84532 and prints the preflight
  (chain id, USDC bytecode, EIP-3009 probe, balances) before it spends anything. Without a funded
  payer and facilitator it names each missing item and exits 2. No settlement is claimed: the payer
  needs Base Sepolia USDC (faucet.circle.com) and the facilitator needs Base Sepolia ETH
  (portal.cdp.coinbase.com). The harness reaches `sepolia.base.org` and, on a live run, printed
  chain id 84532, 1798 bytes of USDC bytecode, the EIP-3009 probe, and requirements for USDC
  `0x036C…CF7e` with domain `{name: "USDC", version: "2"}` before exiting 2 on the two keys.
  The tests pin the advertised requirements instead: `eip155:84532` with Base Sepolia USDC, real
  EIP-712 domain, and Base mainnet `eip155:8453` alongside it in one accepts list.

- **Deterministic deployment through the canonical CREATE2 proxy**
  (`contracts/DeterministicDeployer.sol`, `script/Deploy.s.sol`,
  `test/DeterministicDeploy.t.sol`). `runDeterministic()` computes the address from
  `keccak256("<ContractName>@0.1.0")` and the init code before broadcasting, deploys via
  `0x4e59b44847b379578588920cA78FbF26c0B4956C`, and fails with `ProxyMissing` instead of sending a
  call that would revert on a chain without the proxy. A second run leaves the existing code alone;
  `_verify` still reads the token and recipients back. The registry (no constructor arguments) is
  `0xb74Ff1f89D9161f4A69fe0D327dF79677B28c049` on every chain; the escrow is one address per
  configuration because the token is part of its init code.

- **Base is the default settlement chain, and production cannot settle on a testnet** (`src/config/chains.ts`,
  `src/payments/x402-v2.ts`, `src/daemon/startup-guard.ts`, `.env.example`). `DEFAULT_CHAIN_KEY` is `base`
  (override with the env var); `assertProductionChain` throws at boot when `NODE_ENV=production` and the
  configured chain is a testnet. The x402 v2 challenge's `accepts` list carries Base USDC and QDay Aevum
  tUSD8, with the adapter's own chain first; `X402_ACCEPT_CHAINS` reorders or narrows it and the interface
  declares `symbol` so a client picks the right token per chain. Custody proposals with no chain named
  bind to the settlement chain when its escrow is deployed, otherwise the escrow-bearing chain, and still
  fail closed on a chain without an escrow. `vitest` 416 passed / 7 skipped; `npm run lint` clean.
- [`ROADMAP.md`](./ROADMAP.md) — the executable development roadmap: seven milestones, twenty-five
  task cards, each with the files to touch, the acceptance test that must fail without the change, and
  a paste-ready instruction block for the agent doing the work. It also writes down the reference-only
  rule for the two excluded repositories (`eth-infinitism/account-abstraction` GPL-3.0,
  `pcaversaccio/createx` AGPL-3.0: read to get the interface right, never link, vendor or copy) and a
  risk register.

- **x402 V2 payment path.** `/api/x402/resource/:id` now emits a V2 `PAYMENT-REQUIRED` challenge and
  accepts a `PAYMENT-SIGNATURE` carrying a signed EIP-3009 `TransferWithAuthorization`, built and
  verified with the upstream Apache-2.0 `@x402/*` SDK (2.32.0). The payer no longer needs gas or a
  transaction of its own: the facilitator broadcasts, and the treasury credits only after the ledger
  path in `engine.settleX402Payment` approves it. V1 keeps working behind `src/payments/x402-legacy.ts`,
  so deployed clients still settle. See [`docs/X402.md`](./docs/X402.md).
- **Payment non-reuse ahead of the debit** (`src/payments/x402-replay.ts`), keyed on the EIP-3009
  nonce for V2 and the treasury paymentId for V1. This also closes a live gap: V1 replays settled
  twice whenever the on-chain verifier had not consumed the id (sandbox and unverified paths).
- **Roles rotate without redeploying** (`contracts/AbundanceTreasuryEscrow.sol`). `rotateRoles(
  entityId, newManager, newBeneficiary, nonce, deadline, sponsorSig, managerSig)` replaces the
  manager agent and the wind-down beneficiary under a dual-signed EIP-712 `RoleRotation`. The call is
  authorised by the *current* pair, so the outgoing manager consents to its own replacement and its
  key stops matching policy the moment the transaction lands; `RolesRotated` records both old and new
  addresses. `forge test` 36/36 (3 new).
- **Neither key can widen its own envelope** (`contracts/AbundanceTreasuryEscrow.sol`,
  `test/AbundanceTreasuryEscrow.t.sol`). `setPayeeAllowlist` now takes an EIP-712
  `PayeeAllowlistChange` signed by the sponsor and the manager, and the new `setCaps(entityId,
  perTxCap, utcDayCap, hotPathCap, nonce, deadline, sponsorSig, managerSig)` replaces both caps the
  same way, so a manager acting alone can neither add a payee nor raise a limit. `EntityPolicy` gains
  `hotPathCap`: a payment authorised by one key must stay at or under it, set at incorporation to
  the per-transaction cap and lowered only by `setCaps`. The check runs after the hard caps, so an
  over-cap payment still reports `EXCEEDS_PER_TX_CAP`, and a payment over the hot-path ceiling within
  the cap reverts `EXCEEDS_HOT_PATH_CAP` and rolls back the recorded spend. `docs/research/VERDICTS.md`
  §1.1 is marked closed for the payment and policy paths. `forge test` 33/33 (4 new).
- **Escrow payments can require two signatures** (`contracts/AbundanceTreasuryEscrow.sol`,
  `test/EscrowApproval.t.sol`). `settleX402PaymentWithApproval(...)` takes an EIP-712
  `PaymentApproval(bytes32 entityId, bytes32 paymentId, address payee, uint256 amount, uint256 nonce,
  uint256 deadline)` signed by the entity's sponsoring member *and* its manager agent. The domain
  separator binds the approval to this chain and this contract (`EIP712` + `ECDSA` from
  OpenZeppelin, MIT; `@openzeppelin/contracts` added as a dependency and mapped in `foundry.toml`).
  A signature from the same key twice is `DUPLICATE_SIGNER`, a past deadline is
  `APPROVAL_EXPIRED`, a reused nonce is `NONCE_USED`, and an approval signed under another chain id
  recovers no authorised signer (`UNAUTHORIZED`). The nonce is single-use per entity rather than
  OpenZeppelin's per-address `Nonces`, because the approval is entity-scoped and may be relayed by
  anyone. Caps, the kill switch and the payee allowlist still apply to the approved path.
  `forge test` 30/30 (9 new).
- **x402 settlement keys survive a restart** (`src/payments/x402-replay.ts`,
  `src/db/migrations/005_payment_idempotency.sql`). The non-reuse registry was an in-process `Set`,
  so a daemon restart re-opened every consumed `paymentId`. It is now a store interface with two
  implementations: in-memory (dev and tests, documented as such) and Postgres keyed by
  `x402_payment_claims.payment_key`, chosen automatically when `DATABASE_URL`/`NEON_DATABASE_URL` is
  set. A claim is inserted `in_flight` before the engine debits, all-or-nothing across its keys, and
  the primary key decides a race between two daemons. It is marked `committed` inside the ledger
  transaction that writes the debit and credit (`commitTransaction({ commitClaims })`), so a claim
  cannot outlive a rolled-back ledger write; a row left `in_flight` by a crash fails closed.
  `tryReserve`/`commit`/`release` are async. Proven against a real PostgreSQL 18 server: two
  concurrent claims yield one winner, a fresh registry refuses a committed key, and a ledger
  transaction the database rejects leaves the claim in flight
  (`tests/payments/x402-replay.test.ts`, 12 tests, run with `TEST_DATABASE_URL`).
- **Runtime EIP-3009 capability gate.** V2 is refused on a token that cannot perform
  `transferWithAuthorization`, with the probe's evidence in the response, instead of advertising a
  challenge no payer can honour.

### Changed

- **Custody approvals are EIP-712 typed data** (`src/custody/two-of-three.ts`, `src/routes/bank.ts`).
  A proposal now signs an `Approval {chainId, escrow, entityId, action, nonce, deadline}` under the
  domain `{name: 'Abundance 2-of-3 Custody', version: '1', chainId, verifyingContract: escrow}` and is
  checked with `verifyTypedData` instead of an EIP-191 signature over a prose string. An approval signed
  for another chain id or another escrow deployment is rejected, as is one presented after its
  `deadline`. The propose endpoints return `typedData` (ready for `signTypedData`) and accept optional
  `chainId`, `escrow` and `deadline` fields; a chain with no recorded escrow fails closed. Breaking for
  clients that signed `proposal.signingMessage`, which no longer exists. See
  [`docs/guides/custody.md`](./docs/guides/custody.md).

- **The payee rule asserts the ledger, not a score** (`src/bank/engine.ts`). The
  `'ERC-8004 Payee Trust'` rule passed every payee on a literal `98/100`. It is replaced by
  `Payee Settlement History`, computed from this entity's settled outbound ledger transactions: a payee
  with at least one settled payment passes and reports the count and last settlement date; an unknown
  payee fails closed. The API field `payeeReputation` is now `payeeSettlementCount` and
  `MarketListing.erc8004Trust` is `fulfilledCount`; the web views that printed an ERC-8004 trust
  threshold (Charter, Treasury, Login, X402 Lab) were corrected to match. See
  [`docs/SITE.md`](./docs/SITE.md).

- **The escrow cap is a UTC-day bucket, named as one** (`contracts/AbundanceTreasuryEscrow.sol`).
  `dailyCap`/`dailySpent` were documented as a rolling 24-hour window while the contract buckets on
  `block.timestamp / 1 days`; the state, constructor parameter and event field are renamed
  `utcDayCap`/`utcDaySpent` and the copy says UTC day. `testUtcDayBucketBoundaryResetsCap` pins the
  boundary: a cap exhausted at 23:59:59 UTC reverts, and a settlement at 00:00:01 UTC passes in the
  fresh bucket.

- `engine.settleX402Payment` accepts an optional `payerAddress`, used as the on-chain `expectedFrom`.
  A V2 payer is the agent's wallet (`authorization.from`), not the entity treasury.

- **`web/` is typechecked** (`web/tsconfig.json`). The 17 TSX files under `web/src` were outside every
  `tsc` run, which is how they kept reading removed `erc8004Trust` fields. `npm run lint` now runs the
  root and web configs, and `npm run typecheck:web` runs the web one alone.

### Removed

- **The SAML stub** (`src/identity/service.ts`). `registerSAMLProvider(config: any)` stored configs in
  a map and enforced nothing. The surface, the field and the `SAMLProviderConfig` type are deleted;
  the service header states that SAML is not supported. OIDC and WebAuthn are unchanged.

- `x402@1.2.0` and `x402-hono@1.2.0` are the **V1** generation (`x402Version = 1`, no
  `PAYMENT-SIGNATURE` anywhere); the V2 SDK is the scoped `@x402/core` + `@x402/evm` + `@x402/hono`
  set at 2.32.0. Recorded with evidence in `docs/X402.md`.
- tUSD8 on Aevum answers `transferWithAuthorization` (a signed authorization reaches
  `ERC20: transfer amount exceeds balance`), but implements neither `cancelAuthorization` nor
  `authorizationState`. Its bytecode contains no literal selectors at all, so capability had to be
  established behaviourally.
- **Custody decision** in [`docs/research/CUSTODY_DECISION.md`](./docs/research/CUSTODY_DECISION.md),
  backed by [`SIGNER_DECISION.md`](./docs/research/SIGNER_DECISION.md) and
  [`SAFE_DECISION.md`](./docs/research/SAFE_DECISION.md): Turnkey signs the agent's unattended
  payments (any EVM chain, EIP-712-aware policy inside the enclave), a Safe owned 2-of-3 holds
  authority with hardware-held owner keys, and Zodiac Roles v2.1.1 grants the agent a bounded role, so
  no human is needed per payment. Records that Turnkey's policy language is stateless (a rolling cap
  therefore stays ours), that nothing of Safe's stack is deployed on Aevum (probed: `eth_getCode` is
  `0x` at every canonical address), that the escrow's daily cap is a UTC-day bucket rather than a
  rolling window, and that it has no setter for `managerAgent`.

---

## [0.3.0] — 2026-11-27

A correctness release. Three claims in the previous documentation were false against the code, and
this release makes two of them true and withdraws the third. The decision audit that found them is in
[`docs/research/`](./docs/research/).

### Fixed

- **Audit chain detects excision.** The integrity view recomputed each row's hash from that row's own
  `prev_hash`, so editing a row was caught but deleting one was not: drop a middle row and every
  remaining row still validated. `src/db/migrations/004_audit_chain.sql` chains each row against the
  hash actually stored on its predecessor and exposes `link_valid` and `content_valid` separately.
  Verified on PostgreSQL 16 with `test/fixtures/audit_chain_check.sql` (edit → detected by both views;
  deletion → detected only by the new one).
- **Audit appends are serialized.** `recordAudit` read `MAX(seq)` and inserted with no lock, so two
  concurrent writers could claim the same sequence and fork the chain. It now allocates inside a
  transaction holding an advisory lock, and a unique index on `seq` turns any lost race into an error
  instead of a silent fork.

### Changed — x402 V2 over the Apache-2.0 SDK

- The payment path now speaks **x402 V2**: the payer signs an EIP-3009 authorization, the facilitator
  broadcasts and sponsors gas, and settlement is verified through `@x402/core`, `@x402/evm` and
  `@x402/hono` at 2.32.0 (all Apache-2.0). V1 is kept as an adapter (`src/payments/x402-legacy.ts`)
  so existing clients and tests keep working. `src/payments/x402-v2.ts`, `src/payments/x402-replay.ts`,
  6 new tests.
- The unscoped `x402` / `x402-hono` packages are the **V1** SDK (`x402Version = 1`, no
  `PAYMENT-SIGNATURE` header) and are deliberately not installed.
- **tUSD8 implements EIP-3009**, established behaviourally against `rpc-test.qday.info`: an invalid
  signature returns `ECRecover: invalid signature`, an expired `validBefore` returns
  `FiatTokenV2: authorization is expired`, and a genuine `TransferWithAuthorization` signed under
  domain `{name:"tUSD8", version:"2", chainId:44005}` reaches `ERC20: transfer amount exceeds
  balance`. It exposes the FiatTokenV2 subset only — no `cancelAuthorization`,
  `authorizationState`, `eip712Domain()` or `DOMAIN_SEPARATOR()`.
- `docs/X402.md` documents the wiring, the probes above, and what is still open.

### Fixed — the audit WORM export no longer fabricates a CID

- `src/audit/ipfs-worm.ts` returned `bafy-abundance-<hash>` when no IPFS client was configured. That
  string has the exact shape of a real IPFS address and resolves to nothing, so in an audit export it
  was a misrepresentation rather than a stub. It now returns `cid: null`, meaning "not exported", and
  the deterministic `batchHash` is still returned so the pipeline stays testable. The test that
  asserted the old behaviour was rewritten to assert the null, not deleted.

### Added

- `docs/research/` — a decision audit of the stack against the 2026 market
  (`VERDICTS.md`, `SETTLEMENT.md`, `CUSTODY.md`, `POLICY_COMPLIANCE.md`, `MARKET_POSITION.md`,
  `OSS_INTEGRATION.md`), each finding labelled verified-here or researched-externally.
- `docs/SITE.md` — the website content pack: sitemap, per-page copy, competitive comparisons and a
  claims register mapping every published claim to the file or document that backs it.
- `docs/HANDOFF.md` — the handoff: what is verified, what is open, where everything lives.
- `test/fixtures/audit_chain_check.sql` — a reproducible harness for the audit chain (honest chain
  verifies, single-row edit flagged, restore clears it, genesis deletion flagged, duplicate `seq`
  refused).

### Added — real sanctions screening, failing closed

- `src/compliance/sanctions.ts` (`SanctionsScreener`) replaces the simulated
  screening path with a real client for a self-hosted OpenSanctions
  [`yente`](https://github.com/opensanctions/yente) instance: `POST /match/<dataset>`
  with FollowTheMoney person/company queries, scored candidates at or above
  `SANCTIONS_THRESHOLD` (default 0.85) reported as hits.
- Screening now fails closed. An unreachable, slow (one 5 second attempt, no
  retries), non-2xx, misconfigured or disabled screener throws
  `ScreeningUnavailableError`; the KYB path records a `sanctions_unavailable`
  event and refuses, so no application (and no treasury) is created on a screen
  that did not happen.
- `SANCTIONS_MODE=disabled` is refused under `NODE_ENV=production`. The
  compliance summary reports screening mode, configuration, threshold and
  refusal count.
- `docker-compose.yml` gains the pinned `yente` and ElasticSearch index services;
  `.env.example` gains `SANCTIONS_YENTE_URL`, `SANCTIONS_THRESHOLD` and
  `SANCTIONS_MODE`; [`docs/SANCTIONS.md`](./docs/SANCTIONS.md) documents the
  index build, memory/disk sizing, licensing, failure semantics, and what this
  is not (no UBO resolution, no document verification, no ongoing monitoring).

### Added — passkey and SSO routes

- `src/routes/identity.ts` mounts WebAuthn registration and assertion plus `GET
  /api/auth/oidc/start` and `/api/auth/oidc/callback`, so the cryptographic verification in
  `src/identity/` is now reachable over HTTP instead of being library code with no caller. Passkey
  challenges are generated server-side, bound to the session that asked, single-use (consumed before
  verification, so a failed attempt burns the id) with a 5-minute TTL; OIDC state and nonce are
  per-attempt, consumed at the callback, with a 10-minute TTL and a 5-second timeout on the token
  exchange. `AuthSession.method` records `webauthn_passkey` or `oidc_sso`.
- `docs/IDENTITY.md` documents operator configuration (RP ID, origin, issuer, client credentials) and
  the caveat that credentials, provisioned subjects and ceremony state live in process memory rather
  than PostgreSQL.

### Fixed — Android client compiles

- `android/` now builds: `./gradlew assembleDebug` produces a 15 MB debug APK and
  `./gradlew assembleRelease` passes R8 and lintVital. The five Gradle/manifest
  configuration defects (project-level repositories under
  `FAIL_ON_PROJECT_REPOS`, missing `gradle.properties`, a non-existent
  `biometric-ktx` release, `@theme/` instead of `@style/`, missing launcher and
  notification icons) and all 61 Kotlin compile errors are fixed against the real
  library APIs.
- `MainActivity` declared `package bank.abundance.android.ui` while the manifest
  named `.MainActivity`; the launcher activity now resolves and is confirmed by
  `aapt2 dump badging`.
- The `google-services` plugin is skipped, with a build warning, while
  `google-services.json` still holds `REPLACE_WITH_*` placeholders, instead of
  producing an APK whose push channel is silently dead.
- New [`docs/ANDROID_BUILD.md`](./docs/ANDROID_BUILD.md) records what builds and
  what is still a stub (FCM, Play Integrity without a Cloud project, placeholder
  TLS pins that fail closed).

### Security
- **WebAuthn and OIDC verification are real** (`src/identity/`) — passkey registration and assertion now verify the COSE public-key signature over `authenticatorData || SHA-256(clientDataJSON)` using `@simplewebauthn/server`, checking the challenge, origin, RP ID, user verification and a strictly advancing signature counter (a counter that fails to advance is refused as a cloned authenticator). The previous placeholder compared a SHA-256 digest of the signing input to the signature, which any party could forge; it is deleted, not bypassed. OIDC ID tokens are verified against the provider JWKS with `jose` — RS256/ES256 signature, `iss`, `aud`, `exp`, `iat`, `nonce` and a present `sub` — with a TTL-cached JWKS that refetches when a token names an unknown `kid` and fails closed when the fetch fails. Pinned by `tests/identity/webauthn.test.ts` (13 tests) and `tests/identity/oidc.test.ts` (16 tests). Both are now wired to routes in `src/routes/identity.ts` (see above); the ceremony state they rely on is process-local, which is the open defect.

- **Withdrawn: the "ERC-8004 Payee Trust 98/100" rule.** The demo displayed a trust score that was a
  literal (`src/bank/engine.ts`), and `contracts/ERC8004ReputationRegistry.sol` implements functions
  that appear in no ERC-8004 client. The score is not evidence: Sybil registration on the live
  registries costs fractions of a cent. Trust must come from our own signed settlement history. The
  registry is slated to be replaced by a standards-compliant one or deleted — see
  [`docs/research/MARKET_POSITION.md`](./docs/research/MARKET_POSITION.md) §1.1.

---

## [0.2.0] — 2026-11-27

### Security
- **Arniko pre-spend gate is now fail-closed** (`src/bridge/arniko-bridge.ts`) — an unreachable scanner, a request timeout (`ARNIKO_TIMEOUT_MS`, default 5000 ms), a non-2xx response, or a body that is not JSON now refuses the spend instead of authorizing it. Previously a scan that could not complete returned `passed: true`. `ARNIKO_FAIL_OPEN=true` restores the old behaviour for local development only and is ignored under `NODE_ENV=production`. Pinned by `tests/security/arniko-gate.test.ts` (6 tests).
- **Production requires a reachable PostgreSQL** (`src/daemon/startup-guard.ts`) — startup exits non-zero when `NODE_ENV=production` and `DATABASE_URL`/`NEON_DATABASE_URL` is unset or unreachable, instead of falling back to a non-durable in-memory ledger. The guard moved out of the daemon entrypoint so it can be tested without booting the server; pinned by `tests/security/startup-durability.test.ts` (3 tests).
- **Reputation registry write authorization is real** (`contracts/ERC8004ReputationRegistry.sol`) — `onlySponsorOrManager` was an empty modifier, so any address could rewrite any agent's reputation and clear the 70-point trust threshold. It now checks the registry admin or a per-agent authority, `setAgentAuthority` lets an admin or the current authority appoint a manager, and permissionless self-registration can no longer seed a score above zero. Pinned by `test/ReputationRegistryAuth.t.sol` (6 tests).
- **MCP server restored** — `@modelcontextprotocol/sdk` added as a dependency, so `src/mcp/server.ts` (6 tools: `get_state`, `get_entity`, `list_listings`, `create_escrow`, `propose_kill_switch`, `list_proposals`) typechecks again under `tsc --noEmit` and `npm run mcp` has an entry point to start it.

### Documentation
- New [`docs/RELEASE_0.2.0.md`](docs/RELEASE_0.2.0.md): what shipped, a verification matrix (gate → command → observed result), known limitations, and operator upgrade notes.
- Corrected overstated test claims: `STATUS_AND_REMAINING.md` reported "all 23 invariant fuzz tests pass" for a 9-test Foundry suite, and `README.md` quoted 253 tests across 17 files against a larger suite. Both now match a re-run made on this branch: `tsc --noEmit` clean, vitest 271 tests across 20 files, `forge test` 20/20 across three suites, `npm run build` succeeds.
- Labelled simulated and unbuilt subsystems wherever they are claimed: Lit MPC (simulation), WebAuthn/OIDC (placeholder crypto, not wired to routes), Android (never compiled), KYB/sanctions (simulated screening), SOC 2 (logging primitives only, not certified), smart contracts (no third-party audit).
- The "Upgrading" link pointed at a `UPGRADING.md` that does not exist; it now points at the release notes.

### Added
- **`scripts/ci-local.mjs`** — runs the release gates (typecheck, tests, contracts, build, audit) locally and writes `artifacts/ci-local.json`, for use while hosted CI minutes are unavailable. `docs/CI.md` documents it alongside the self-hosted-runner and Forgejo paths.
- **Forgejo Actions workflow** (`.forgejo/workflows/ci.yml`) — the same gates, ready for a self-hosted Forgejo instance.
- **Deploy script** (`script/Deploy.s.sol`) — deploys the escrow and reputation registry from environment variables; proven end to end against a local `anvil` chain, with `test/DeployScript.t.sol` driving the real script. See `docs/TESTNET_DEPLOY.md`.

### Grant Integrations (funding eligibility)
- **x402 facilitator adapter** (`src/payments/x402-facilitator.ts`) — bridges native on-chain verifier with canonical Coinbase `x402` interface (verify/settle/supported); local + remote (X402_FACILITATOR_URL) modes. Bazaar manifest at `public/x402-bazaar.json`.
- **MCP server** (`src/mcp/server.ts`) — treasury operations over Model Context Protocol (get_state, get_entity, list_listings, create_escrow, propose_kill_switch, list_proposals). `npm run mcp`.
- **USDC settlement** — `SETTLEMENT_TOKENS` registry + `tokenContract` param on `verifyPayment()` (Circle grant).
- **IPFS audit WORM** (`src/audit/ipfs-worm.ts`) — content-addressed audit export (Filecoin/IPFS grant).
- **CI pipeline** (`.woodpecker.yml`) — tsc + vitest + forge + Slither on every PR. Slither now fails the pipeline on high-severity findings instead of ending in `|| true`, and `npm ci` runs once rather than per step.
- **Formal verification scaffold** (`spec/kill_switch.spec`) — Certora spec for kill-switch dual-control (NSF PESOSE).

### Security & Authentication
- **Institutional login** — three modes: QDay Aevum Wallet (SIWE, EIP-191 single-use nonce, zero-gas), Sponsoring Member credentials (first-run claim, server-side scrypt, automatic setup lock), and Sandbox Evaluation (scoped `sandbox_operator` token).
- **Server-enforced sessions** — Bearer tokens held in memory only (never `localStorage`/`sessionStorage`), verified on every `/api/bank/*` route; server-side revocation via JTI set on sign-out.
- **scrypt password hashing** — random 16-byte salt, 64-byte derivation, constant-time comparison (`timingSafeEqual`).
- **MFA (TOTP)** — RFC 4648 Base32 secrets, HMAC-SHA1, one-time login challenges, two-phase enrollment that only activates after a valid code, replay-protected time steps.
- **Account lockout** — failed attempts accumulate across logins; correct credentials cannot bypass an active lock.
- **JWT rotation** — refresh-token families with reuse detection (a replayed refresh token revokes the whole family).
- **Production secret enforcement** — `ABUNDANCE_SESSION_SECRET` must be ≥32 bytes in production or startup fails.

### Smart Contracts & On-Chain Policy
- **`AbundanceTreasuryEscrow.sol`** — 70/20/10 split, per-tx cap, daily cap with day-boundary reset, kill switch, payee allowlist, `nonReentrant` guard.
- **Dual-control kill switch** — requires independent sponsor **and** manager approval within a time window; a single party cannot toggle it. (Replaces the earlier broken modifier that required one `msg.sender` to equal both parties — impossible for distinct signers.)
- **ERC-4337 session keys** — max-per-tx, daily rolling limit, expiry, approved targets.
- **Foundry tests** — 9 behavioral tests (caps, dual-control, split conservation via 1000-run fuzz, dispute/refund-once, allowlist).

### Durable Ledger & Audit
- **PostgreSQL double-entry ledger** — `ledger_accounts`, `ledger_entries` (UNIQUE idempotency keys), `ledger_transactions`, `entity_policies`.
- **Hash-chained audit log** — `prev_hash → row_hash` SHA-256 chain with integrity verification view.
- **WORM streaming** — `streamAuditToWorm()` for S3 Object Lock / GCS Bucket Lock.
- **Row-level tenant isolation** — every query filtered by `entity_id`.

### x402 Hardened Verification
- **On-chain finality** — `eth_getTransactionReceipt` before HTTP 200.
- **ERC-20 Transfer log matching** — verifies `from`/`to`/`value` against the tUSD8 contract.
- **paymentId non-reuse** — each payment settles exactly once.
- **`aevum_live` vs `sandbox`** — live mode requires a real on-chain txHash; sandbox retains synthetic hashes.

### Enterprise Identity, Compliance & Ops
- **OIDC / SAML SSO** (Keycloak / Casdoor / Logto; Okta, Google Workspace) — *placeholder crypto: ID-token JWKS verification is skipped and the path is not wired to routes.*
- **WebAuthn passkeys** — passwordless where possible — *placeholder crypto: verification is a SHA-256 comparison and the path is not wired to routes.*
- **RBAC, 4 roles** — Viewer, Fleet Operator, Treasury Approver, Sponsoring Member, with granular permissions and **entity scoping** (a credential bound to one entity cannot act on another).
- **Rate limiting** — per-identifier windows; temporary blocks survive window rollover.
- **WAF** — SQLi, path traversal, XSS, bot detection.
- **KYB/KYC + sanctions** — Chainalysis / TRM integration with risk scoring — *simulated screening: no live provider credentials, `screenedBy` stays synthetic.*
- **SOC 2-style logging** — immutable events streamable to WORM storage — *logging primitives only; not a SOC 2 certification and no evidence has been collected.*
- **CSRF** — double-submit cookie on all state-changing endpoints.
- **CORS** — strict allowlist, no origin reflection, no wildcard with credentials.

### Android (Native Kotlin / Compose) — *written, never compiled; no Android SDK, no `.aab`, nothing device-tested*
- **StrongBox / Android Keystore** — hardware-backed operator keys and MPC shares.
- **BiometricPrompt** — fingerprint/face before kill-switch disarm, cap raise, escrow release.
- **Play Integrity API** — blocks rooted/tampered devices.
- **TLS pinning**, **FLAG_SECURE**, **FCM** alerts for cap/kill-switch events.

### Changed
- `settleX402Payment`, `createEscrowJob`, `runPayrollCycle`, `incorporateEntity`, `updateEntityPolicy`, `fulfillBounty` now write to the durable PostgreSQL ledger (in-memory fallback when `DATABASE_URL` unset).
- `updateEntityPolicy` kill-switch changes require 2-of-3 custody approval through the custody policy rather than direct execution *(the signing client behind it is a Lit simulation — the policy gate is real, the threshold cryptography is not)*.
- Entity-scoped credentials enforced across all `/api/bank/*` operations and the engine layer.

### Fixed (from adversarial security audit)
- Account lockout counter no longer reset on every login check (brute force was practical).
- MFA now uses valid Base32 + SHA1 + a real completion route (previously offered no real protection).
- Custody signatures are now cryptographically verified (previously any string was accepted).
- Solidity kill switch now usable by distinct sponsor/manager parties (previously impossible).
- Rate-limit blocks persist for their full duration.

### Removed
- Synthetic `makeSyntheticTxHash` in `aevum_live` (replaced by real `viem` receipt verification; retained for sandbox).

---

## [1.0.0] — 2026-11-23

### Added
- Initial project + governance (CLA, CODE_OF_CONDUCT, CONTRIBUTING, LICENSE, NOTICE, SECURITY, SUPPORT).
- Vite + React + Tailwind frontend; Hono HTTP server.
- libp2p mesh node (gossipsub, discovery, routing); distributed LLM inference adapter.
- Commit-reveal consensus engine; Lightning payments (Strike + LND) + HODL invoices.
- DAO governance (proposals, voting, quorum, timelock); code registry (AST dedup, semantic similarity).
- Firecracker microVM sandbox; autonomous task agents; per-node reputation; SQLite peer store.

---

## Upgrading
See the operator upgrade notes in [docs/RELEASE_0.2.0.md](docs/RELEASE_0.2.0.md) for the behaviour changes in 0.2.0 (`DATABASE_URL` mandatory under `NODE_ENV=production`, `ARNIKO_URL` must be reachable, `ARNIKO_FAIL_OPEN=true` ignored in production).

## Security
See [SECURITY.md](SECURITY.md) for the disclosure policy.

## License
Apache License 2.0 — see [LICENSE](LICENSE).

---

*Abundance Protocol 2.0 — Zero-Human Treasury for Autonomous AI Companies and Robotics Fleets.*