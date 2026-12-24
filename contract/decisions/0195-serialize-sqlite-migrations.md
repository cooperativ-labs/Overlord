# ADR 0195: Serialize SQLite migrations across processes

- Date: 2026-12-24
- Status: accepted
- Related: 0154
- Contract impact: minor

## Context

The SQLite runners read the `schema_migrations` ledger and then apply each
missing migration. Nothing stopped a second process from reading the same ledger
in between. Two processes that opened one fresh database file both applied the
migrations, and one failed with errors such as `table "user" already exists`.
The backend migrates its database when `backend/db.ts` loads, so parallel test
files that share an `OVLD_HOME` can hit this.

## Decision

Both SQLite runners (`migrateDatabase` and `launch-local`) hold one lock per
database file around the ledger check and all migrations. The lock is
`BEGIN EXCLUSIVE` on an empty SQLite file, `<database file>.migrate-lock`.

- A waiting process blocks for up to five minutes, then fails with an error that
  names the database and the lock file.
- The operating system releases the lock when its holder exits or crashes. No
  process has to judge whether a lock is stale.
- The file is never deleted by a runner. Deleting it would let two processes
  lock two different files.
- In-memory databases take no lock.

## Alternatives

- One `BEGIN IMMEDIATE` around the whole run on the database itself. Many
  migrations open their own transactions, and SQLite ignores changes to
  `foreign_keys` inside a transaction.
- A lock file that records a process ID. It needs stale-lock detection, which is
  unreliable when process IDs are reused, and taking over a stale lock has its
  own race.

## Consequences

An empty `.migrate-lock` file appears next to each SQLite database. Applied
migrations, checksums and ledger rows are unchanged. A process that is killed
between a migration's SQL and its ledger row still leaves that migration
unrecorded, as before. Older releases do not take the lock, so an old and a new
version that start together on one file can still race.
