# ADR 0154: Retire obsolete migration helpers

- Date: 2026-12-11
- Status: accepted
- Supersedes: none

## Context

The migration audit (coo:1482.9mnj) found two compatibility paths absent
from fresh Postgres and SQLite databases. The current runners record
filename-derived extension components from the first application, and the
current migration chain never creates the old `missions.everhour_task_id`
column. The owner reported no matching core ledger rows and no legacy
Everhour column in hosted production Postgres. The owner waived the
desktop audit because no one is currently running those databases.

## Decision

Remove the ledger re-attribution and the runtime that copied and dropped
the old Everhour mission column. Keep the historical migration files and
their checksums. The database package, local launcher and Postgres runner
dispatch retained post-SQL finalizers through one registry before ledgering
the migration.

The project-status finalizer remains required on both adapters, and the
SQLite next-status finalizer remains part of its migration chain. The
mission-items finalizer remains available to upgrade delivery history.

## Consequences

The supported databases use exact migration ledger keys and retain the same
schema and checksums. No REST, Protocol, MCP, desktop or mobile interfaces
change. An archived database with either retired shape needs migration through
a release containing the relevant compatibility helper before opening it
with a release that includes this change.
