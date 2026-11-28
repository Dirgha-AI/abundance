# Operations

What an operator needs to keep an Abundance daemon alive after week one: back up the ledger, prove the backup restores, and know the numbers.

## Backup and restore (A4.3)

The daemon is stateless apart from PostgreSQL. Everything worth keeping is in that
one database: the ledger (`ledger_transactions`, `ledger_entries`, `ledger_accounts`),
the hash-chained audit log (`audit_events`), x402 payment claims, operator sessions
and rate-limit windows.

`scripts/backup-db.sh` wraps three steps.

```bash
export DATABASE_URL="postgres://user:pass@host:5432/abundance"

# 1. Back up: custom-format dump plus the audit chain head beside it.
scripts/backup-db.sh backup /var/backups/abundance

# 2. Restore into a fresh database (prints its name).
scripts/backup-db.sh restore /var/backups/abundance/abundance-20261128T022559Z.dump

# 3. Rehearse: restore into a throwaway database, verify the chain, drop it,
#    and print the measured restore time (RTO).
scripts/backup-db.sh verify /var/backups/abundance/abundance-20261128T022559Z.dump
```

`verify` does three things before it drops the rehearsal database:

1. Restores the dump and counts `audit_events`; every restored row must rehash to
   its stored `row_hash` and link to the row before it (`SELECT bool_and(hash_valid)
   FROM audit_chain_integrity` must be true).
2. Compares the restored chain head (`seq`, `row_hash`) with the `.audit-head.txt`
   written next to the dump.
3. Runs `test/fixtures/audit_chain_check.sql` — the tamper rehearsal — so a verifier
   that silently stopped detecting edits fails the rehearsal instead of passing it.

### Why the head file leaves the database

A backup stored next to the database it protects cannot prove much: whoever can
rewrite the database can rewrite the backup. The `.audit-head.txt` file is the
`(seq, row_hash)` of the newest audit row, written at dump time. Export it to
storage that is write-once (S3 Object Lock in compliance mode, or a WORM archive)
so a later restore can be checked against a head that was never writable.

### Schedule

Run `backup` hourly from cron or a systemd timer, and `verify` nightly:

```cron
7 * * * *  DATABASE_URL=... /opt/abundance/scripts/backup-db.sh backup /var/backups/abundance
23 3 * * * DATABASE_URL=... /opt/abundance/scripts/backup-db.sh verify "$(ls -t /var/backups/abundance/*.dump | head -1)"
```

### Measured numbers

RPO is the backup interval: hourly backups mean up to one hour of ledger entries
can be lost, and the audit head file is only as current as the last dump. RTO is
what `verify` prints on a comparable machine — the restore step plus the chain
check; on this workspace's PostgreSQL 18 with an empty database the restore took
under a second, which says nothing about a production data volume. Record the
verify output from the production host as the real RTO, and re-measure after any
change to data volume, indexes or the chain views.

A full rehearsal ran here on 2026-11-28 against a fresh database with all ten
migrations applied and three chained audit rows:

```
dump:  abundance-20261128T034518Z.dump (28K)
head:  3|58fffe7b10eb8a2a6ddb96206d081dab7e313ecfc2570816c565a59442bf0ec5
backup time: 118 ms
restored into abundance_restore_1795837529 in 228 ms
audit rows restored: 3, chain valid: t
head on disk == head restored
verify: chain verified on the restored copy (tamper rehearsal included)
```

Treat 228 ms as the floor for an empty-ish ledger, not a production figure. A
fresh database also needs `pgcrypto`, which `003_audit.sql` now creates itself;
before that fix the chain migration could not be applied to a new database in
order.

### What a backup does not cover

- Keys. The sponsor key, manager key and `ABUNDANCE_SESSION_SECRET` live outside
  the database; losing them makes a restore of the ledger useless for new writes.
- Chain-of-custody for on-chain settlement. The escrow's own history is on Base and
  is recovered from the chain, not from `pg_dump`.
- The WORM copy itself. If the head file is never exported, the restore proves the
  database is self-consistent but not that it matches what was signed before.

## Session durability (A4.1)

Access tokens are self-contained (HMAC + claims). The set of revoked tokens lives
in `auth_revoked_jtis` and is mirrored into the process on boot and every 5 s, so a
logout on one daemon is refused by the others and stays refused across a restart.
`auth_sessions` records every issued `jti` and stamps `revoked_at` on logout. With
no `DATABASE_URL` the mirror stays in process memory and none of this survives a
restart — acceptable for a single local daemon, not for a deployment.

## Database connections (A4.1d)

Every long-lived store — rate limits, lockouts, sessions, API keys, KYB, MFA,
wallet challenges, refresh tokens, OIDC ceremony state, multisig proposals,
travel rule, the x402 replay registry — shares **one pool per `DATABASE_URL`**
(`src/db/pool.ts`). `PG_POOL_MAX` sets its size; the default is 5.

```bash
# A daemon with 12 stores opens 5 connections, not 120.
export PG_POOL_MAX=10
```

Size it as `PG_POOL_MAX × daemons ≤ max_connections`, minus headroom for backups
and `psql`. The ledger, the auth session store and the DAO open their own pool
because they call `end()`; closing a shared pool would cut off every other store.

## Rate limits (A4.2)

Counters and blocks live in `rate_limit_windows`, one row per identifier, locked
`FOR UPDATE` per request so replicas share one limit. `GET /metrics` reports the
blocked count across all replicas. Without `DATABASE_URL` the limit is per process.

## Traces (enterprise 2.1)

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (for example `http://signoz:4318`) and the daemon
exports one OTLP/HTTP span per request to `<endpoint>/v1/traces`; `OTEL_SERVICE_NAME`
defaults to `abundance-daemon`. Unset means no exporter and no span allocation beyond
the API's no-op. The span name is the route **template** (`POST /api/bank/pay`), never
the caller's path, so account and payment identifiers do not land in the trace store.
A 5xx sets the span status to error; a thrown handler records the exception and
rethrows. Spans are flushed on shutdown, so a deploy that sends `SIGTERM` keeps the
last batch.

## Rotating the token signing keys (A4.4)

Access and refresh tokens are compact JWS (HS256), and the JWS header names the
key that signed it as `kid`. Keys come from `AUTH_SIGNING_KEYS`, a comma-separated
list of `kid:secret` pairs: **the last entry signs, every entry verifies**. Without
the variable the single `ABUNDANCE_SESSION_SECRET` is used as key `default`, so an
existing deployment needs no change.

To rotate without logging anyone out:

1. Append the new key: `AUTH_SIGNING_KEYS="old:…,new:…"`, then redeploy every daemon.
   New tokens are signed with `new`; tokens signed with `old` still verify.
2. Wait one access-token lifetime (and one refresh lifetime if you rotate refresh
   keys too), so nothing signed with `old` is still in flight.
3. Drop `old` from the list and redeploy. A token naming an unknown `kid` is
   refused, and `alg: "none"` is refused regardless of the key list.

Error messages name the `kid` or the variable, never the key material.

## Account lockout (A4.2b)

`login_lockouts` holds one row per email: the failed-password count and, once it
reaches five, `locked_until` (fifteen minutes). The count is incremented in a
single UPSERT, so two replicas guessing at once cannot both read the old value;
`/metrics` and the login response never reveal whether an email exists.


## Custody recovery and rotation (A5.4)

A 2-of-3 custody policy has one signer per role: `sponsoring_member` (s1),
`trusted_third_party` (s2) and `backup_guardian` (s3). Losing one key never loses
the treasury; losing two does. The procedures below are written for the
endpoints that exist today. The Safe-owner swap needs the deploy script from
A5.2, which is not built yet, so it is marked accordingly.

Before any procedure: `GET /api/bank/custody/policy?entityId=<id>` prints the
active policy, and `GET /api/bank/custody/proposals?entityId=<id>` prints every
pending proposal, so a replacement starts from the real state.

### Lost sponsor key (s1)

The manager (s2) and guardian (s3) are the remaining quorum, so the policy itself
can be replaced without s1.

1. Start a custody policy change from the entity that still holds an enterprise
   session for the sponsor (`POST /api/bank/custody/policy` with the new three
   signers). Two of the three remaining keys confirm it.
2. Until the new policy is active, a 2-of-3 proposal needs s2 and s3; the
   `s1` demoted key is refused by `signProposal` because it is no longer on the
   policy.
3. Record the old policy id and the transaction that activated the new one in the
   incident note.

### Lost manager key (s2)

s1 and s3 form the quorum. Same step as above: replace the policy with the new
manager address. Every proposal that already carries an s2 signature was bound
to the old policy's domain and must be re-raised.

### Compromised agent key

The agent key is never a policy signer; it signs EIP-712 `Payment` authorizations
bounded by `AgentWallet`'s chain, payee allowlist, per-payment and daily caps.

1. Revoke the session that minted the key: `DELETE /api/bank/session-keys/:id`
   (the engine only signs while the session key is `active`).
2. Rotate the token signing keys so outstanding access tokens die with the
   compromise: append a new `kid` to `AUTH_SIGNING_KEYS`, redeploy, then drop the
   old one (see “Rotating the token signing keys” above).
3. For a Turnkey-backed key, disable the API key in the Turnkey dashboard and
   issue a new one; the daemon reads `TURNKEY_API_PUBLIC_KEY`,
   `TURNKEY_API_PRIVATE_KEY`, `TURNKEY_SIGN_WITH`, `TURNKEY_ORGANIZATION_ID`, and
   refuses to start a Turnkey signer while any of them is missing.
4. Check the on-chain nonce and rolling counter: any authorization the attacker
   signed before revocation is only usable within the per-payment cap, and the
   rails reject a nonce that has already been used.

### Safe owner swap

**Not available yet:** this needs the Safe deployed per entity by
`scripts/deploy-safe.ts` (A5.2). Once it exists the swap is a Safe
`swapOwner(prevOwner, oldOwner, newOwner)` transaction signed by the other two
owners (threshold 2 of 3), with the Safe as escrow admin so the escrow's `admin`
does not change.

### Dry run status

The compromised-agent procedure has **not** been dry-run on a testnet: the
workspace has no funded Base Sepolia key, so no transaction hashes can be
recorded yet. The `DELETE /api/bank/sessions/:id`, key-rotation and
missing-credential paths are covered by tests (`tests/security/security.test.ts`,
`tests/security/jws-rotation.test.ts`, `tests/wallet/turnkey-signer.test.ts`).
