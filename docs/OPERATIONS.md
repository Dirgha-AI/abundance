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

## Rate limits (A4.2)

Counters and blocks live in `rate_limit_windows`, one row per identifier, locked
`FOR UPDATE` per request so replicas share one limit. `GET /metrics` reports the
blocked count across all replicas. Without `DATABASE_URL` the limit is per process.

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

