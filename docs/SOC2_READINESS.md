# SOC 2 readiness

This is not a SOC 2 report. No auditor is engaged, no observation window has
started, and no opinion exists. This page lists the controls that **run today**
in the code and CI, with the evidence an auditor would be handed, and the
controls that do not exist yet. The observation window (3–12 months) cannot start
before a control is actually running, so the gaps below are the blocker, not the
report.

## Security (CC)

| Control | What runs | Evidence |
| --- | --- | --- |
| CC6.1 logical access | Enterprise sessions are JWT access + rotating refresh tokens; refresh families are shared by every daemon and a replay revokes the family | `src/db/refresh-token-store.ts`, `tests/security/shared-refresh-tokens.test.ts` |
| CC6.1 authentication | MFA enrollment and login challenges are one-time and shared between daemons | `src/db/mfa-store.ts`, `tests/security/shared-mfa.test.ts` |
| CC6.1 brute force | Login lockout is one row per email shared by every daemon | `src/db/login-lockout-store.ts`, `tests/security/shared-lockout.test.ts` |
| CC6.1 credentials at rest | API keys are stored as hashes with a prefix for lookup, never in clear | `src/db/credential-store.ts`, migration `008_api_keys.sql` |
| CC6.1 authorization | Every bank route declares the permission it needs; entity scope is enforced per session | `src/routes/bank.ts` (`requirePermission` map), `src/bank/engine.ts` (`enforceEntityScope`) |
| CC6.6 boundaries | Rate limits are shared and per-entity; sanctions screening fails closed when the provider cannot be reached | `src/db/migrations/007_rate_limit_windows.sql`, `src/compliance/service.ts`, `tests/compliance/shared-rate-limit.test.ts` |
| CC7.2 monitoring | Every settlement appends to a hash-chained audit log; tampering breaks the chain | `src/db/migrations/004_audit_chain.sql`, `scripts/backup-db.sh verify` |
| CC7.3 incident response | Recovery and rotation runbook with exact commands | `docs/OPERATIONS.md` |
| CC8.1 change management | One release gate (typecheck, tests, contracts, build, audit) runs locally and in CI | `scripts/ci-local.mjs`, `.github/workflows/ci.yml` |

## Availability (A) and Processing integrity (PI)

| Control | What runs | Evidence |
| --- | --- | --- |
| A1.2 backup | Custom-format dump plus the audit-chain head, restored into a fresh database and chain-verified | `scripts/backup-db.sh`, `docs/OPERATIONS.md` (A4.3 rehearsal: 118 ms backup, 228 ms restore + verify, heads equal) |
| PI1.1 payment integrity | x402 payments are idempotent by durable `paymentId`; a replay cannot settle twice | `src/payments/x402-replay.ts`, migration `005_payment_idempotency.sql` |
| PI1.1 escrow invariants | Lock/settle conserves funds, refuses duplicates, and enforces caps and dual signatures | `test/AbundanceTreasuryEscrow.t.sol` (13/13), `test/EscrowApproval.t.sol` (12/12) |

## Confidentiality (C)

- Secrets arrive as environment variables or through Vault and are referenced by
  name; `scripts/secrets-detect.sh` scans a tree for committed material but is not
  wired into CI yet.
- Database access requires `DATABASE_URL`; without it the stores fall back to
  process memory, which is documented per store rather than silently assumed.

## Gaps that block an observation window

1. **Access reviews** — no periodic review of who holds an enterprise session,
   an API key or an operator role. Needs a monthly export and a sign-off.
2. **Vendor inventory and due diligence** — Turnkey, Lit, the sanctions provider,
   Base RPC and the hosting provider are used without a recorded review.
3. **Vulnerability remediation SLA** — `npm audit` reports but never fails the
   gate; there is no time bound on fixing a finding.
4. **Log retention** — audit rows are kept forever in PostgreSQL with no
   documented retention, archive or deletion policy.
5. **Disaster recovery targets** — the backup rehearsal records durations but no
   RTO/RPO is stated.
6. **Personnel and physical controls** — nothing exists to evidence them; this
   is a product with no employees yet.
7. **Change approval evidence** — CI proves a change builds and passes; it does
   not prove a second person reviewed it.

## What status to claim today

“Controls are being implemented; the observation window has not started.” Any
marketing line that says “SOC 2 ready”, “SOC 2 compliant” or “audited” is false
until an auditor issues a report.
