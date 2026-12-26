# Orders — order-and-payment system of record (Phase 0–1)

Abundance owns the accepted job record and the money around it. This module
implements the Phase 0–1 order protocol described in the architecture: a pinned
`dirgha.job.v1` validator, an event-sourced order store, a lifecycle state
machine, escrow reservations over the existing wallet ledger, typed approvals,
scoped disputes and refunds, and a typed HTTP service.

No second ledger is introduced. Every money movement goes through the existing
`AbundanceBankEngine` wallet/ledger (`protocol: 'job_escrow'`) with idempotency
keys; the order store records references to those ledger transactions.

## Module map

| File | Responsibility |
| --- | --- |
| `src/orders/canonical.ts` | RFC 8785 JCS canonical JSON, strict JSON parser, `sha256:` digests, RFC 3339 timestamp normalization, Ed25519 sign/verify |
| `src/orders/schema.ts` | Pinned `dirgha.job.v1` types and strict validators; zero-rake invariants; bid, accepted-terms, approval, delivery, dispute, principal, public projection and receipt records |
| `src/orders/transitions.ts` | Job / funds / execution / milestone / obligation / bid state machines, funds-state derivation, order invariants |
| `src/orders/store.ts` | Event-sourced store with hash-chained events, projections, replay, optional JSONL `FileEventLog`, cursor pagination |
| `src/orders/escrow.ts` | `WalletPort`, `BankWalletPort` (existing bank engine), `SimulatedRail`, `OrderEscrow` policy layer, approval-set verification |
| `src/orders/service.ts` | `OrderService`: typed commands, idempotency, revisions, approvals, funding, delivery, verification, release, refund, disputes, cancellation, review expiry, reconciliation, receipts |
| `src/orders/index.ts` | Public exports |
| `src/routes/orders.ts` | Hono router for `/api/v1/jobs`, `/api/v1/operations`, `/api/v1/public/jobs`, `/api/v1/public/events` |
| `src/bank/engine.ts` | Job-wallet methods on the existing engine: `reserveJobFunds`, `validateJobRelease`, `validateJobRefund`, `releaseJobFunds`, `refundJobFunds`, `holdJobFundsPending`, `settlePendingJobFunds`, `getJobWalletBalance`, `getJobWalletPolicy`, `getJobReservation`, `findJobWalletOperation` |

The daemon mounts the router in `src/daemon/app.ts`; the actor principal is the
authenticated session subject (`session.sub`). Tests inject a deterministic
authenticator map.

## Lifecycle

Three independent views are tracked on every order:

- `job_state`: `draft → published → accepted → funding-pending → funded → active → milestone-submitted → review → release-pending → completed`, with branches `changes-requested`, `review-overdue`, `disputed → resolution-pending → closed`, `funding-failed`, `cancelled`, and `unknown` (pending/unknown money movement awaiting reconcile).
- `funds_state`: `unfunded`, `reserving`, `reserved`, `partially-released`, `release-pending`, `released`, `refund-pending`, `partially-refunded`, `refunded`, `funding-failed`, `unknown`.
- `execution_state`: `not-started`, `in-progress`, `delivered`, `verified`, `changes-requested`, `disputed`, `completed`, `cancelled`.

Every transition is explicit in `src/orders/transitions.ts`; an illegal
transition throws `TransitionError('ILLEGAL_TRANSITION')` and maps to HTTP 409.

Review expiry (`expireReviews`) runs only on orders in `review` whose milestone
review deadline has passed:

- if the accepted terms set `auto_release_on_review_expiry: true` **and** the
  wallet mandate sets `allowAutoReleaseOnReviewExpiry: true`, the milestone is
  released under that explicit pre-authorization;
- otherwise the order moves to `review-overdue` and the reservation is
  preserved. Nothing releases on a worker's own verdict.

## Zero rake

- `payment.zero_rake` must be `true`, `payment.platform_fee_minor` must be `0`,
  and `payment.escrow_policy` must be `full-reservation-before-start`.
- Beneficiary allocations may only use the roles `worker`, `guild`, `factory`,
  `member`, `subcontractor`; `platform`, `protocol`, `treasury`, `fee` and
  `rake` are rejected (`PLATFORM_ALLOCATION_FORBIDDEN`).
- Allocation amounts must sum exactly to the accepted amount, and milestone
  amounts must sum exactly to it as well (`ALLOCATION_SUM_MISMATCH`,
  `MILESTONE_SUM_MISMATCH`).
- Third-party costs are separate terms (`payment.third_party_cost_terms_ref`)
  and never part of the beneficiary allocation.
- Partial releases split proportionally across the accepted allocations with
  exact integer conservation (largest-remainder method, deterministic
  tie-break); zero shares are omitted.

The legacy 70/20/10 escrow flow is untouched and is not used for job escrow.

## Canonical JSON, digests and signatures

- All signed or digested documents use RFC 8785 JCS: keys sorted by UTF-16 code
  units, no whitespace, ECMAScript number serialization, `-0` normalized to `0`.
- Unicode normalization policy is **none**: code points are preserved exactly
  (NFC and NFD are distinct documents); lone surrogates are refused.
- `parseJsonStrict` refuses duplicate object keys, trailing data, leading zeros,
  non-finite numbers and lone surrogates.
- Digests are `sha256:<64 lowercase hex>` over canonical bytes.
- Bids and approvals are Ed25519 signatures over canonical payloads; the
  approver must be authenticated as the approver it names.

## Approvals

- Each approval binds: action (`fund`, `release`, `refund`, `cancel`,
  `resolve-dispute`), job, milestone (or null), amount, currency, sorted
  beneficiary IDs, wallet, accepted-terms digest and wallet `policy_revision`.
- Approvals are recorded by the named approver, verified against the approver's
  registered public key, and must match the current wallet policy revision.
- A model approver (`approver_kind: 'model'`) is refused.
- Approvals are consumed on operation creation (`consumed_at`,
  `consumed_by_operation`); a consumed approval cannot be reused
  (`APPROVAL_REPLAYED`). Approval IDs and `(approver, nonce)` pairs are unique.
- Wallet policy mandates the required distinct approver count
  (`fundingApprovalsRequired` / `releaseApprovalsRequired`, with
  `approvalThresholdMinor`); self-approval is refused when the requester is not
  an authorized approver. Mutual refunds and cancellations after work started
  require approvals from both parties bound to the exact action.
- Any wallet policy change increments `policy_revision`, invalidating approvals
  signed before the change (`APPROVAL_STALE_POLICY`).

## Escrow, crash safety and reconciliation

- Funding reserves the full accepted amount before work starts. One active
  reservation per job; the reservation is held in the existing ledger
  (`escrow_lock`), releases settle as `escrow_settle`, refunds as `refund`.
- Wallet operation keys are deterministic:
  `job:<jobId>:<command>:<milestoneId|->:<idempotencyKey>`. A crash before or
  after the wallet call resumes with the same key: the wallet returns the
  existing operation instead of moving money twice, and the service adopts it.
- A pending or unknown rail outcome holds funds in `pending` (not available, not
  paid) and returns HTTP 202 with an operation handle. `reconcile` looks up the
  rail outcome and settles or restores the reservation; an operation with no
  wallet record is reported as still pending, never assumed failed.
- Funds fail closed: unknown wallet, wrong owner, wrong currency, approval
  policy mismatch, kill switch, per-transaction cap, daily spend cap (including
  reserved and pending), insufficient balance, allowlist violation, unknown
  beneficiary wallet, zero-rake violation, reservation mismatch and
  over-allocation all refuse without moving money.

## Public vs private

- Private jobs never appear in public listings or public events.
- Publishing a `public` job requires an approved `public_summary { title, summary }`
  and creates a separate `public_job_id` (`pub_...`).
- The public projection is an allowlisted record: `public_job_id`, `title`,
  `summary`, `fulfillment_kind`, `budget`, `jurisdictions`, `party_types`,
  `milestone_count`, `delivery_deadline`, `review_deadline`, `zero_rake`,
  `platform_fee_minor`, `payment_rail`, `visibility`, `published_at`,
  `expires_at`, `status`. It never contains principal IDs, wallet IDs, job IDs,
  terms digests, bids, approvals, deliveries or evidence.
- Public events (`public.job-published`, `public.job-updated`) carry only the
  public projection. Accepting a bid or closing a job updates the projection
  status to `closed`.

## Receipts

`GET /api/v1/jobs/:jobId/receipts` returns `abundance.order-receipt.v1` with
separate `execution` (deliveries, verification results) and `financial`
(funds state, obligations, operations, ledger transaction refs, external state,
zero-rake conservation) sections, plus approvals, disputes and event-chain
integrity. `financial.paid` is true only when the job is `completed`, the funds
state is `released`, nothing was refunded, every milestone is `released`, and no
operation is pending or unknown.

## HTTP API

All command routes require `Authorization: Bearer <token>` and an
`Idempotency-Key` header (1–200 chars of `[A-Za-z0-9._:-]`). State-changing
commands require `expected_revision`; a stale revision returns 409
`STALE_REVISION`. Responses are `Cache-Control: no-store`.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/v1/jobs` | Create a job draft (201) |
| GET | `/api/v1/jobs` | List the actor's jobs (`role=buyer\|seller\|any`, `state`, `visibility`, `limit`, `cursor`) |
| GET | `/api/v1/jobs/:jobId` | Job view with bids, approvals, deliveries, obligations, operations, disputes |
| POST | `/api/v1/jobs/:jobId/revise` | Revise terms (draft/published); supersedes stale bids |
| POST | `/api/v1/jobs/:jobId/publish` | Publish (`public_summary` required for public visibility) |
| POST | `/api/v1/jobs/:jobId/bids` | Submit a signed bid (201) |
| POST | `/api/v1/jobs/:jobId/bids/:bidId/accept` | Accept one bid; rejects the rest |
| POST | `/api/v1/jobs/:jobId/approvals` | Record a signed approval (201) |
| POST | `/api/v1/jobs/:jobId/fund` | Reserve the full accepted amount (200, 202 pending, 403 refused) |
| POST | `/api/v1/jobs/:jobId/deliveries` | Submit milestone evidence; enters review |
| POST | `/api/v1/jobs/:jobId/milestones/:milestoneId/verify` | Accept or reject a delivery |
| POST | `/api/v1/jobs/:jobId/milestones/:milestoneId/release` | Release full or partial milestone amount |
| POST | `/api/v1/jobs/:jobId/milestones/:milestoneId/refund` | Refund under mutual, cancellation or dispute-resolution authorization |
| POST | `/api/v1/jobs/:jobId/milestones/:milestoneId/dispute` | Open a scoped dispute with an appointed resolver |
| POST | `/api/v1/jobs/:jobId/milestones/:milestoneId/resolve` | Resolver allocates the disputed amount (release/refund/split) |
| POST | `/api/v1/jobs/:jobId/cancel` | Cancel before work starts, or with mutual approval after |
| POST | `/api/v1/jobs/:jobId/operations/:operationId/reconcile` | Reconcile a pending/unknown operation |
| GET | `/api/v1/jobs/:jobId/receipts` | Receipt bundle |
| GET | `/api/v1/jobs/:jobId/events` | Private events (`after_seq`) |
| GET | `/api/v1/operations/:operationId` | Operation record |
| GET | `/api/v1/public/jobs` | Public directory (`kind`, `jurisdiction`, `party_type`, `limit`, `cursor`) — no auth |
| GET | `/api/v1/public/jobs/:publicJobId` | Public projection — no auth |
| GET | `/api/v1/public/events` | Public events (`after_seq`) — no auth |

Status mapping: 200/201 success, 202 pending/unknown operation handle, 400
missing/invalid Idempotency-Key or malformed JSON, 401 unauthenticated, 403
policy/role denial or refused money operation, 404 unknown resource, 409 stale
revision / illegal transition / replay / idempotency conflict, 413 payload too
large, 422 invalid terms, evidence, signature or binding.

## Tests

```bash
npx vitest run tests/orders
```

The suite covers canonical JSON byte stability and strict parsing, schema and
zero-rake invariants, allocation conservation, the state machine, the full
lifecycle, public/private separation, idempotency and stale revisions,
approval replay/forgery/dual control/policy changes, scoped disputes and
refunds, review expiry, cancellation, crash before/after reserve/release/refund,
pending/unknown rail outcomes and reconciliation, fail-closed wallet checks,
event-log replay and tamper detection, and the HTTP routes.

## Phase 0–1 boundaries

- Settlement uses the existing bank ledger and a deterministic simulated rail;
  no live payment rail, cross-chain settlement or external custody is wired.
- The daemon's order store is in-memory per process; `FileEventLog` provides
  append-only JSONL persistence and replay for a single writer. A shared
  database-backed store is a later phase.
- No public pricing figures, secrets or third-party names are part of this
  module.
