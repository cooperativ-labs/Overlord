# Database Schema Contract

Schema contract version (`schema_migrations.contract_version`): `1`

## Goal

Define the first-pass persistence contract for Overlord so local CLI, REST APIs, future web UI, runners, workers, and optional sync clients all operate on the same durable model.

This document is a schema contract, not a one-database implementation. PostgreSQL should be the authoritative database for shared deployments, SQLite should remain available for local development, and the logical schema must stay portable enough for both adapters.

## Recommendation: PostgreSQL For Shared Deployments, SQLite For Local Development

Overlord should use PostgreSQL as the authoritative database for shared
organization, hosted, private-network, or remote-runner deployments. SQLite
remains useful as the default local development and single-workstation database.

Reasons to keep SQLite for local development:

- The first product surface is local and CLI-first.
- SQLite has no separate service to install, configure, secure, or back up before `ovld init`.
- The local runner can poll a local SQLite database reliably when WAL mode and short transactions are used.
- Attachments and local repository metadata already have a local filesystem boundary.
- A single-user local instance does not need Postgres operational complexity.

Reasons to use PostgreSQL for shared deployments:

- Hosted REST APIs, edge functions, and remote workers need a network-addressable database.
- Postgres has stronger concurrent writer behavior for shared instances.
- `LISTEN/NOTIFY`, logical replication, and mature JSON/indexing are useful for realtime UI and sync.
- Managed Postgres is a common deployment target for open-source web apps.

This choice does not change the logical schema. It does affect implementation details:

- SQLite stores logical JSON as text, optionally validated with JSON functions. Postgres should use `jsonb`.
- SQLite uses `INTEGER` booleans and text timestamps. Postgres can use native `boolean` and `timestamptz`.
- SQLite has one writer at a time. Postgres can support higher concurrency.
- Realtime should not depend on Postgres-only triggers or notifications. The canonical realtime source should be an application-written change feed, with Postgres notifications as an optimization.
- Edge functions should use the REST/service layer or a Postgres adapter. They should not assume access to a user's local SQLite file.

## Contract Principles

- Clients should use application services or REST APIs, not direct table writes.
- The database schema is a durable implementation contract for adapters, migrations, tests, and extension authors.
- Domain state transitions live in services. Database constraints enforce shape, ownership, uniqueness, and referential integrity.
- Every persisted domain record should have a stable text ID that can survive export/import and client sync.
- All mutable domain tables should include `created_at`, `updated_at`, `deleted_at`, and `revision`.
- Deletes should normally be soft deletes so REST clients, realtime subscribers, and local sync clients can observe tombstones.
- Append-only history should be preferred for audit records, mission events, deliveries, and sync changes.
- The schema should avoid native database enums in the contract. Use stable text values plus adapter checks or application validation.
- Full repository contents, raw token secrets, and raw session secrets must not be persisted.
- Soft delete state is represented by `deleted_at`, not by duplicating terminal `deleted` or `removed` status values.
- Mutable row updates must use `revision` as an optimistic concurrency token.

## Conventions And Glossary

- `active` means `deleted_at IS NULL`.
- `TimestampUTC` values are UTC and fixed-width. SQLite must store them as ISO-8601 text in `YYYY-MM-DDTHH:MM:SS.SSSZ` form. Do not mix text timestamps with epoch integers in the same database.
- Public JSON/API fields use camelCase. Physical database columns use snake_case. A `*_json` column drops the suffix in public JSON names, for example `metadata_json` becomes `metadata`.
- Stable IDs should be UUIDv7 or ULID strings. Integer primary keys are not part of the portable contract.
- `revision` starts at `1` for inserted mutable rows and increments by exactly one for each service-layer mutation.
- `metadata_json` and `settings_json` are extension space, but extension keys must be namespaced. Use reverse-DNS or package-style keys such as `com.example.plugin`, with a nested `schemaVersion` where the extension stores structured data.
- Tables without `created_at`, `updated_at`, `deleted_at`, and `revision` are intentional operational or append-only tables. Current exemptions are `mission_sequences`, `mission_events`, `shared_context_tags`, `entity_changes`, `sync_cursors`, `outbox_messages`, `search_documents`, `audit_log`, `schema_migrations`, `webhook_delivery_attempts`, and the assistant operational and append-only tables `account_connection_authorizations`, `chat_run_attempts`, `chat_tool_calls`, `chat_dependency_sets`, `chat_dependency_set_members`, `chat_evidence`, `chat_thread_summaries`, `chat_events`, `chat_work_proposal_revisions`, `chat_work_receipts`, `chat_work_receipt_missions`, `chat_presence`, and `chat_event_acks`.
- Columns named `position` (and the mission board ordering column `board_position`) must use a reorder strategy that does not violate active uniqueness mid-transaction. Services should use gap-based integer positions by default, for example `100`, `200`, `300`; compacting positions is a maintenance operation. `board_position` is not uniqueness-constrained, so services may renumber a whole board column densely on each reorder.

## Logical Types

Adapters should map these logical types to their database-native equivalents.

| Logical type   | SQLite                 | Postgres         | Notes                                                                            |
| -------------- | ---------------------- | ---------------- | -------------------------------------------------------------------------------- |
| `Id`           | `TEXT`                 | `text` or `uuid` | Prefer UUIDv7 or ULID string. Do not require integer IDs.                        |
| `DisplayId`    | `TEXT`                 | `text`           | Human IDs such as `1:1204`.                                                      |
| `TimestampUTC` | `TEXT` ISO-8601 UTC    | `timestamptz`    | SQLite stores fixed-width `YYYY-MM-DDTHH:MM:SS.SSSZ`; services normalize to UTC. |
| `Json`         | `TEXT` containing JSON | `jsonb`          | Empty object default should be `{}`.                                             |
| `Bool`         | `INTEGER` 0/1          | `boolean`        | Use service-layer normalization.                                                 |
| `SecretHash`   | `TEXT`                 | `text`           | Hash only. Never raw token/session secrets.                                      |
| `Path`         | `TEXT`                 | `text`           | Store normalized display path, not file contents.                                |
| `ChangeSeq`    | `INTEGER`              | `bigint`         | Monotonic change-feed cursor.                                                    |
| `BigCount`     | `INTEGER`              | `bigint`         | File sizes, feed cursors, and counters that can exceed 32-bit integer range.     |

The public contract should use canonical JSON field names even when physical columns are snake_case.

## Adapter Requirements

Any supported database adapter must provide:

- ACID transactions.
- Foreign key enforcement.
- Unique constraints.
- Indexed lookups by ID, workspace/project/mission, status, and updated time.
- Atomic compare-and-set updates for queue claiming and state transitions.
- A way to allocate monotonic mission sequence numbers.
- A way to append `entity_changes` in the same transaction as domain mutations.
- Commit-safe change-feed visibility for any multi-writer adapter.
- Migration tracking.

Adapters may add optimized indexes, generated columns, full-text indexes, triggers, or notification mechanisms as long as they preserve the logical contract. The Postgres adapter uses an `execution_requests` insert/update trigger to emit a queue wake hint when a row becomes `queued`; runner claim long-polls may LISTEN for that hint on a dedicated non-pooled connection, but must re-run normal scoped authorization and atomic claiming after every wake. A mirrored trigger emits a completion hint when a `local_target_mutation` row reaches a terminal status, which callers awaiting a capability result may LISTEN for on the same terms — a wake means "re-read the row", never "your result is ready". SQLite has no equivalent notification requirement and callers fall back to a bounded poll.

In index notes, "active" means `deleted_at IS NULL`. SQLite and Postgres adapters must use partial unique indexes for "one active X" rules. Service-layer transaction checks may supplement those indexes, but must not replace them for invariants both supported adapters can enforce.

Adapter conformance tests must cover required tables, columns, indexes, foreign keys, active unique constraints, optimistic concurrency, soft delete visibility, queue claiming, and change-feed behavior.

### Ambient Transactions

The async `DatabaseClient`'s `transaction(async tx => ...)` is ambient: while the callback is running, any query issued through the _root_ `DatabaseClient` (the instance `transaction()` was called on, not just the `tx` parameter) from within that same async context automatically joins the open transaction, on both adapters. This is implemented with a per-root-instance `AsyncLocalStorage`, never a module-level one, so unrelated `DatabaseClient` instances (e.g. separate adapters under test in the same process) never cross-contaminate each other's ambient transaction. A transaction/session-scoped client (the `tx` argument, or any SAVEPOINT-nested client) never consults the ambient store itself — it always operates directly on its own connection.

This closes a bug class where a helper queried through the root client from inside a transaction callback: on SQLite, `SqliteClient.transaction()` holds a process-wide mutex, so a root-client call inside the callback queued on that mutex forever and froze the process; on Postgres, the same mistake silently ran the query on a different pooled connection outside the transaction (non-atomic writes, reads that missed uncommitted state). Ambient join makes both adapters do the correct thing without requiring every call site to thread `tx` through by hand — though passing `tx` explicitly remains correct and preferred for readability.

A query or nested `transaction()` call issued outside the callback's async context (e.g. concurrent work started before/after the `transaction()` call, not awaited from inside it) does **not** join — it runs against the root client normally: serialized after the transaction commits on SQLite (mutex), or genuinely concurrently on a separate connection on Postgres.

Once a transaction-scoped client's `transaction()` callback has resolved (committed or rolled back), any further query issued through that specific captured client throws `TransactionClosedError` — this is a safety net for fire-and-forget/detached async work spawned inside a callback that outlives it (e.g. an unawaited realtime-poll trigger), so a stale connection reference fails loudly instead of silently reusing a released/committed connection.

Postgres foreign keys on workspace-scoped tables, including composite foreign
keys whose child columns include `workspace_id`, must be `DEFERRABLE INITIALLY
IMMEDIATE`. Migrations may temporarily defer them inside a transaction when moving
an entire workspace graph, such as the organization hierarchy UUID rekey.
Constraints still validate at commit.

Adapters should express conditional requirements with CHECK constraints where possible, including:

- `shared_context_entries`: `value_text` is required when `value_kind = 'string'`; `value_json` is required when `value_kind = 'json'`.
- `execution_targets`: `device_id` is required when `type = 'local'`.
- `artifacts`: at least one of `content_text`, `content_json`, or `external_url` is required.
- `role_assignments`: `resource_type` and `resource_id` are non-null, using empty string sentinels for instance scope.

## Concurrency And Consistency

Services must own state transitions and run them in ACID transactions. Direct table writes by clients or extensions are outside the supported contract.

### Optimistic Concurrency

Every mutable table with `revision` must update through compare-and-set semantics:

```sql
UPDATE table_name
SET ..., revision = revision + 1, updated_at = ?
WHERE id = ? AND revision = ? AND deleted_at IS NULL
```

A zero-row update is a conflict and should surface as a `409` or equivalent domain error. The domain mutation, `revision` bump, related `mission_events`, `entity_changes`, and `outbox_messages` must be committed atomically.

### Tenant And Denormalized Column Invariants

Denormalized ownership columns such as `workspace_id`, `project_id`, `mission_id`, and cached `status_type` are part of the contract, not advisory metadata. Services and adapters must prevent cross-tenant rows.

Preferred enforcement is composite foreign keys such as `(workspace_id, project_id)` referencing `projects(workspace_id, id)`, plus similar constraints for mission/objective relationships. Where a database cannot express a denormalized invariant directly, the adapter conformance suite must test service enforcement.

When `missions.status_id` references `project_statuses`, `missions.status_type` must be copied from the referenced row in the same transaction. If a project status type changes, affected missions must be updated and emitted in `entity_changes`.

### Change-Feed Visibility

`entity_changes.seq` is a durable cursor only after the transaction containing the row has committed and the adapter's visibility rule says it is safe to advance past that sequence.

The extension-owned `ext_everhour_connection_attribution` table preserves the
distinct non-null `(connection_id, actor_workspace_user_id)` evidence needed
for the one-time Everhour workspace-key migration when feed rows are pruned. Its pair
is the primary key and both values are text, with no cascading foreign key:
missing membership must fail closed. Adoption checks the union of this evidence
and remaining feed rows. A pruning process must first preserve any additional
matching insert/update actors atomically with deletion; this migration alone is
not authorization to prune. See ADR 0097.
Before account erasure removes a membership, the account-deletion transaction
replaces its preserved and still-in-feed Everhour actor evidence with the
non-identifying `!overlord:erased-actor` marker. Adoption must fail closed when
that marker is present. PostgreSQL serializes the redaction and feed pruning
through the feed gate: account erasure holds it in shared mode, before taking
domain locks, and pruning holds it exclusively, so pruning cannot restore the
erased identifier.

SQLite's single-writer mode can serve `WHERE seq > cursor ORDER BY seq` directly when writes are serialized. Multi-writer adapters such as Postgres must not expose a raw sequence as the only cursor because sequence allocation order can differ from commit visibility. A Postgres adapter must provide one of:

- a transactional outbox/change-feed writer that serializes visible feed rows,
- a safe high-water mark that only advances past the largest contiguous committed `seq`,
- logical-replication or snapshot-horizon semantics that preserve commit-safe consumption.

Sync clients should advance cursors only to the adapter-provided safe high-water mark. If a requested cursor is older than the retained feed window, the API must return a clear full-resync-required response.

PostgreSQL coordinates the feed through one transaction-scoped advisory lock
per `entity_changes` relation, the feed gate (ADR 0103). A `BEFORE INSERT`
statement trigger takes it in shared mode before identity allocation, so every
writer holds it until commit or rollback, whatever its code path or release.
An `AFTER INSERT` statement check rejects any row whose `seq` was not allocated
after its statement took the gate, including explicit values and values from an
earlier `nextval()`. Backend feed reads take the gate in exclusive mode inside
the read transaction before reading the retention boundary and high-water mark
and selecting rows. They wait for in-flight writers and hold off new identity
allocation until the read completes, so commit visibility cannot leave an unseen
lower sequence behind the returned cursor. A transaction that has inserted feed
rows must not read or prune through the gate; PostgreSQL rejects the attempt.
The read transaction must remain short and must not perform domain writes. The
PostgreSQL read, pruning and erasure gate waits use a two-second lock timeout so
contention fails a pass rather than waiting indefinitely. Recurring feed paths
must not take `entity_changes` table locks that conflict with ordinary
autovacuum (`SHARE UPDATE EXCLUSIVE`): readers hold only `ACCESS SHARE`, and
writers and pruning only the `ROW EXCLUSIVE` their statements take.
The gate migration is applied before any backend reads through the gate, so it
covers all writers first. Backends that read with the former `SHARE` table lock
remain correct beside gated readers because every writer then holds both, but
pruning on either release must stay disabled until every backend reads through
the gate: a reader with the former lock is not excluded by gated pruning, and a
gated reader is not excluded by the former pruning lock.

`entity_change_retention` stores one row with `id = 1` and non-negative
`retained_through` (`ChangeSeq`, default 0): every cursor below it requires a
full authorized refresh. Pruning removes only a contiguous prefix older than
21 days, in bounded transactions. It advances that boundary and preserves
Everhour actor evidence atomically with deletion. PostgreSQL pruning holds the
feed gate exclusively, excluding writers and synchronized feed readers for the
batch. A reader uses the safe cursor returned with the expired
response before refreshing and replays from that cursor afterward; pruning is
disabled until web, desktop and mobile recovery has been verified.
The Cloud worker is disabled by default and runs only when
`OVERLORD_CHANGE_FEED_PRUNING_ENABLED=true`; it deletes at most 1,000 rows per
pass, waiting five seconds between full batches and one hour after a partial or
empty batch. Local SQLite does not start deletion through that worker.
`GET /sync/baseline` returns a commit-safe cursor after the caller passes the
same workspace permission gate as catch-up. A client may obtain it before
refreshing state and replay from it afterward.

### Idempotency Layering

Use `idempotency_keys` to guard request/response replay for protocol, REST, hooks, and worker calls. Per-table idempotency keys such as `mission_events.idempotency_key` or `execution_requests.idempotency_key` guard domain inserts and queue effects.

If the same idempotency scope/key is reused with a different `request_hash`, the operation must fail with a conflict. It must not replay a cached response for a different request body.

Protocol finalization (`deliver`, `record-work`) does not rely on `idempotency_keys`: its
replay receipt is the durable `delivery_finalizations` row committed with the delivery
(ADR 0075), so request-cache expiry can never reopen finalization.

## Soft Delete, Foreign Keys, And Tombstones

- `deleted_at` is the single tombstone for soft-deletable rows. Status columns may include operational values such as `active`, `archived`, `disabled`, or `revoked`, but must not duplicate removal with `deleted` or `removed`.
- A `delete` operation in `entity_changes` means a soft-delete tombstone unless a table-specific purge process explicitly says otherwise.
- Services should cascade soft deletes where the child has no useful standalone meaning. Otherwise they should preserve children and filter by active parents in read models.
- Hard deletes are maintenance purges. A purge that removes retained tombstones must either emit a purge outbox/change notification or declare that older sync clients must full-resync.
- Every FK should declare an on-delete policy in the physical migration. Default to `RESTRICT` for durable history and review rows, `SET NULL` for optional actor/session attribution, and service-managed soft cascade for owned mutable children. `RESTRICT` blocks on row existence, not on `deleted_at` — a tombstoned row still blocks the parent's hard delete — so a `RESTRICT` child can only be cleared by a service-managed _hard_ purge cascade, never a soft one; reserve `RESTRICT` for children whose parent is normally only ever soft-deleted. Concrete example: `profiles`' `RESTRICT` children (`workspace_users`, `user_tokens`, `user_images`, and `workspace_users`' own `RESTRICT` children `role_assignments`, `workspace_user_execution_targets`, `project_user_preferences`) are hard-purged by `backend/account-deletion.ts` — invoked from the Auth Layer's `deleteUser` `beforeDelete` hook — before the Better Auth `user` row is hard-deleted; that hard delete then cascades `profiles` and `user_execution_target_preferences` (both already `ON DELETE CASCADE`). All of these are exclusively owned by the profile being erased, so none has standalone meaning once the identity is gone; each purge still emits an `entity_changes` row per the purge-notification rule above.
- Attachment bytes are stored outside the database. Soft-deleting an attachment should enqueue an outbox effect such as `attachment.delete_blob` after the tombstone is committed.

## Identity And Tenancy

The local MVP can run as one authenticated local operator in one workspace, created through onboarding. The first human identity is created through the Auth Layer, and the schema should still reserve the future multi-user shape.

### `organizations`

The grouping + identity layer above `workspaces` (`organization → workspace →
project`). Workspaces remain the **sole RBAC layer** — an organization is a
name/logo shell (with room for future billing/plan metadata) that groups one
or more workspaces, not a second permission boundary. An "organization admin"
is a **derived** concept: a profile with an active `ADMIN` role assignment in
_every_ constituent (non-deleted) workspace of the organization, maintained by
service-layer invariant (`addOrganizationAdmin`/`removeOrganizationAdmin`), not
a separate RBAC scope type or table.

An organization is created only through onboarding (`POST /api/onboarding`) or
workspace creation under an existing organization; it is deleted implicitly
when its last constituent workspace is deleted (no direct delete endpoint).

| Column          | Type         | Required | Notes                                                                |
| --------------- | ------------ | -------- | -------------------------------------------------------------------- |
| `id`            | Id           | yes      | Stable organization ID (UUID).                                       |
| `name`          | text         | yes      |                                                                      |
| `settings_json` | Json         | yes      | Currently just `logoUrl`; reserved for future billing/plan metadata. |
| `created_at`    | TimestampUTC | yes      |                                                                      |
| `updated_at`    | TimestampUTC | yes      |                                                                      |
| `deleted_at`    | TimestampUTC | no       | Tombstone, set when the last constituent workspace is deleted.       |
| `revision`      | integer      | yes      |                                                                      |

Indexes: none beyond the primary key — organizations are reached through their constituent workspaces, never searched directly.

### `workspaces`

Represents a tenant and RBAC boundary inside an organization. IDs are opaque
UUIDs (`newId()`), not derived from the name/slug — renaming a workspace is a
plain `UPDATE`, it no longer re-keys `workspace_id` anywhere. Slugs are unique
**per organization**, not instance-wide, and continue to prefix mission display
IDs (`<slug>:<sequence>`); the same slug may exist in two different
organizations.

| Column            | Type         | Required | Notes                                                                                                                                                                                   |
| ----------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | Id           | yes      | Stable workspace ID (UUID).                                                                                                                                                             |
| `organization_id` | Id           | yes      | FK to `organizations`.                                                                                                                                                                  |
| `slug`            | text         | yes      | Human/config key, unique within the organization.                                                                                                                                       |
| `name`            | text         | yes      | Human-readable name from `overlord.toml` by default.                                                                                                                                    |
| `kind`            | text         | yes      | `local`, `hosted`, or future adapter-defined kind.                                                                                                                                      |
| `settings_json`   | Json         | yes      | Instance defaults, feature flags, and workspace default agent/model/harness catalog for the CLI-first MVP. No longer carries `logoUrl` — the logo moved to the containing organization. |
| `created_at`      | TimestampUTC | yes      |                                                                                                                                                                                         |
| `updated_at`      | TimestampUTC | yes      |                                                                                                                                                                                         |
| `deleted_at`      | TimestampUTC | no       | Tombstone. Deleting the last live workspace of an organization also tombstones the organization.                                                                                        |
| `revision`        | integer      | yes      | Increment on mutation.                                                                                                                                                                  |

Indexes:

- Unique active `(organization_id, slug)`.

### `profiles`

Represents application-facing profile data for Better Auth users. Every interactive
actor must have a Better Auth `user` row first; the corresponding `profiles` row
uses the same `id` as the Better Auth user and is created automatically by the
auth migration bridge. A profile can exist independently of any one workspace.

Email is the account's primary identifier, both for display and for auth. The
auth migration bridge keeps `profiles.email` synchronized with the Better Auth
account email: it copies `user.email` into `profiles.email` when the user row
is inserted, and an `AFTER UPDATE OF email ON "user"` trigger re-copies it
(bumping `updated_at`/`revision`) whenever the account email changes. Because
`email` is bridge-managed it is **not** directly editable through the
application — `PATCH /api/profile` does not accept an `email` field; it is
changed through the Auth surface (`changeEmail`) instead.

The bridge also keeps `handle` synchronized with the account name: it copies
the Better Auth `user.name` into `profiles.handle` when the user row is
inserted, and an `AFTER UPDATE OF name ON "user"` trigger re-copies it whenever
the name changes. `handle` is an optional display value, not the primary
identifier, and like `email` is bridge-managed and **not** directly editable
through `PATCH /api/profile`. `display_name` is seeded from the account name
at sign-up but stays independently editable thereafter.

| Column          | Type         | Required | Notes                                                                                                                                |
| --------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `id`            | Id           | yes      | Stable profile ID and FK to Better Auth `"user".id`.                                                                                 |
| `kind`          | text         | yes      | `human`, `service`, or adapter-defined.                                                                                              |
| `display_name`  | text         | yes      |                                                                                                                                      |
| `handle`        | text         | no       | Optional, globally unique, URL/display-safe handle. Mirrors the Better Auth account name via the auth bridge; not directly editable. |
| `email`         | text         | no       | The account's primary identifier. Mirrors the Better Auth account email via the auth bridge; not directly editable.                  |
| `status`        | text         | yes      | `active`, `disabled`. Removal is represented by `deleted_at`.                                                                        |
| `metadata_json` | Json         | yes      | Auth provider metadata, not secrets.                                                                                                 |
| `created_at`    | TimestampUTC | yes      |                                                                                                                                      |
| `updated_at`    | TimestampUTC | yes      |                                                                                                                                      |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                                                                                                           |
| `revision`      | integer      | yes      |                                                                                                                                      |

Indexes:

- `(status)`.
- Optional unique lowercased `handle` where present.
- Optional unique `(email)` where present.

### `inbox_items`

Private, profile-owned unassigned mission captures. An inbox item deliberately has
no workspace, organization, project, status, execution, or realtime identity. It
can be created and edited while its owner has no workspace membership, then is
consumed atomically when a destination project creates the ordinary mission.

| Column            | Type         | Required | Notes                                                             |
| ----------------- | ------------ | -------- | ----------------------------------------------------------------- |
| `id`              | Id           | yes      | Stable inbox item ID.                                             |
| `profile_id`      | Id           | yes      | FK to `profiles`, `ON DELETE CASCADE`; sole authorization owner.  |
| `title`           | text         | yes      | Trimmed, non-empty capture title.                                 |
| `objectives_json` | Json         | yes      | Array of trimmed objective strings; exactly one entry in v1.      |
| `due_datetime`    | TimestampUTC | no       | Optional due date/time copied to the promoted mission.            |
| `priority`        | text         | no       | `low`, `normal`, `high`, or `urgent`; copied to promoted mission. |
| `created_at`      | TimestampUTC | yes      |                                                                   |
| `updated_at`      | TimestampUTC | yes      |                                                                   |

Indexes:

- `(profile_id, created_at DESC)` for the owner's newest-first inbox list.

`inbox_items` intentionally has neither `revision` nor a soft-delete tombstone in
v1: it is private, lacks a workspace change feed, and promotion/delete removes it.
Services validate its JSON shape before persistence and scope every read/mutation
by `profile_id`, returning `404` for another owner's row.

### `workspace_users`

Represents a profile's membership and effective identity inside a workspace. Workspace-scoped resources such as mission assignments, role assignments, project ownership, and workflow attribution should reference `workspace_users.id`, not the global `profiles.id`.

| Column          | Type         | Required | Notes                                                                                     |
| --------------- | ------------ | -------- | ----------------------------------------------------------------------------------------- |
| `id`            | Id           | yes      | Stable workspace membership ID.                                                           |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                                                       |
| `profile_id`    | Id           | yes      | FK to `profiles`.                                                                         |
| `member_key`    | text         | no       | Optional human-readable key such as `<workspace>:<handle>` for URLs and assignee pickers. |
| `status`        | text         | yes      | `active`, `disabled`. Removal is represented by `deleted_at`.                             |
| `metadata_json` | Json         | yes      | Workspace membership metadata.                                                            |
| `created_at`    | TimestampUTC | yes      |                                                                                           |
| `updated_at`    | TimestampUTC | yes      |                                                                                           |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                                                                |
| `revision`      | integer      | yes      |                                                                                           |

Indexes:

- Unique active `(workspace_id, profile_id)`.
- Optional unique active `(workspace_id, member_key)` where present.
- `(workspace_id, status)`.
- `(profile_id, status)`.

### `role_assignments`

Stores durable workspace-user-to-role membership. Role definitions can live in config or a custom provider.

| Column                          | Type         | Required | Notes                                                                     |
| ------------------------------- | ------------ | -------- | ------------------------------------------------------------------------- |
| `id`                            | Id           | yes      |                                                                           |
| `workspace_id`                  | Id           | yes      | FK to `workspaces`.                                                       |
| `workspace_user_id`             | Id           | yes      | FK to `workspace_users`.                                                  |
| `role_key`                      | text         | yes      | Examples: `ADMIN`, `MEMBER`.                                              |
| `resource_type`                 | text         | yes      | Scope discriminator. Use empty string for instance/workspace-level roles. |
| `resource_id`                   | Id           | yes      | Scope ID. Use empty string for instance/workspace-level roles.            |
| `assigned_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                  |
| `created_at`                    | TimestampUTC | yes      |                                                                           |
| `updated_at`                    | TimestampUTC | yes      |                                                                           |
| `deleted_at`                    | TimestampUTC | no       | Revocation tombstone.                                                     |
| `revision`                      | integer      | yes      |                                                                           |

Indexes:

- Unique active assignment on `(workspace_id, workspace_user_id, role_key, resource_type, resource_id)`. `resource_type` and `resource_id` are non-null so this protects instance-level roles on both SQLite and Postgres.
- `(workspace_id, role_key)`.

### `user_tokens`

Stores `USER_TOKEN` metadata and hashes only. A token is owned by `profile_id`
and, once it authorizes workspace data, is bound to exactly one `organization_id`.
Its authorization boundary is its organization-bound consent: either
`all_workspaces = true` or the non-empty `user_token_workspaces` allowlist,
always intersected with the owner's live memberships and per-workspace RBAC.
`workspace_id` and `workspace_user_id` retain issuance/revocation audit context;
they are not runtime authorization inputs. Tokens minted before onboarding may
have no organization or workspace consent and authorize no workspace data until
explicitly consented.

`workspace_id` and `workspace_user_id` are both nullable: a profile with zero
workspace memberships (pre-onboarding) can still mint a token — needed for
headless `ovld org-setup` bootstrap — with both fields `NULL` until the caller
completes onboarding or joins a workspace.

| Column                         | Type         | Required | Notes                                                                                                                                                                                       |
| ------------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      | Token identifier.                                                                                                                                                                           |
| `workspace_id`                 | Id           | no       | Issuance workspace FK to `workspaces`; not the token's authorization scope. `NULL` for a token minted before the profile has any workspace membership.                                      |
| `organization_id`              | Id           | no       | Approved organization FK. Required for a token that authorizes workspace data; `NULL` pre-onboarding tokens authorize no workspace data.                                                    |
| `all_workspaces`               | boolean      | yes      | `true` authorizes current and future live memberships only within `organization_id`; `false` uses `user_token_workspaces`. A token the signed-in user mints for themselves (CLI login, settings) is written with `true`; `false` comes from third-party OAuth approval or from a `project_automation` token, whose consent is derived from its selected projects. |
| `scope`                        | text         | yes      | Persisted permission preset: `full`, `mission_lifecycle`, or `project_automation` (closed vocabulary, CHECK). `full` has no `user_token_scopes` rows; the other two persist their grant lists there. `project_automation` additionally requires a non-empty `user_token_projects` allowlist and is written with `all_workspaces = false` plus one `user_token_workspaces` row per workspace owning a selected project. Migration backfills legacy rows to `full` when they have no scope rows and `mission_lifecycle` when they have any. Immutable after issuance. |
| `profile_id`                   | Id           | yes      | Profile that owns the token.                                                                                                                                                                |
| `workspace_user_id`            | Id           | no       | Issuing workspace membership for audit. Runtime permissions come from the owner's active membership in the requested workspace. `NULL` alongside `workspace_id` for a pre-onboarding token. |
| `label`                        | text         | yes      | User supplied.                                                                                                                                                                              |
| `token_prefix`                 | text         | yes      | Non-secret lookup/display prefix.                                                                                                                                                           |
| `token_hash`                   | SecretHash   | yes      | Hash of raw secret.                                                                                                                                                                         |
| `hash_algorithm`               | text         | yes      | Example: `argon2id`, `bcrypt`, `hmac-sha256`.                                                                                                                                               |
| `status`                       | text         | yes      | `active`, `revoked`, `expired`, `rotated`.                                                                                                                                                  |
| `expires_at`                   | TimestampUTC | no       | Optional expiration.                                                                                                                                                                        |
| `last_used_at`                 | TimestampUTC | no       | Updated after successful auth.                                                                                                                                                              |
| `last_used_context_json`       | Json         | yes      | Coarse client metadata only.                                                                                                                                                                |
| `revoked_at`                   | TimestampUTC | no       |                                                                                                                                                                                             |
| `revoked_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                                                                    |
| `predecessor_token_id`         | Id           | no       | FK to `user_tokens` for rotation.                                                                                                                                                           |
| `metadata_json`                | Json         | yes      | No raw secret.                                                                                                                                                                              |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                                                             |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                                                             |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                                                                  |
| `revision`                     | integer      | yes      |                                                                                                                                                                                             |

Indexes:

- Unique `(workspace_id, token_prefix)`.
- `(workspace_id, workspace_user_id, status)`.
- `(profile_id, status)`.
- `(profile_id, token_prefix)` for per-user token management.
- `(token_hash)` for hash-only authentication before workspace authorization.
- `(workspace_id, expires_at)`.
- `(organization_id, status)`.

Token rotation stores `predecessor_token_id` only. The successor is derived by querying rows whose predecessor points at the current token, which avoids maintaining two linked-list directions in one transaction.

Revocation retains the token for audit. A user may subsequently remove only a
revoked token through the self-service REST lifecycle; removal sets `deleted_at`
and increments `revision`, emits an `entity_changes` `delete` tombstone, and
never removes the audit trail or exposes the token hash.

### `user_token_workspaces`

Explicit workspace consent for a `USER_TOKEN` where `user_tokens.all_workspaces`
is false. Every row's workspace must belong to the token's approved organization.
An empty explicit allowlist is fail-closed: it grants no workspace access. Rows
exist only for a narrowed token — a self-issued CLI/settings token consents to
its whole organization and has none.

| Column         | Type         | Required | Notes                                                         |
| -------------- | ------------ | -------- | ------------------------------------------------------------- |
| `token_id`     | Id           | yes      | FK to `user_tokens`.                                          |
| `workspace_id` | Id           | yes      | FK to `workspaces`; must be in the token's `organization_id`. |
| `created_at`   | TimestampUTC | yes      | Consent audit timestamp.                                      |

Indexes and constraints:

- Primary key `(token_id, workspace_id)`.
- Adapter/service enforcement that every row belongs to the token's organization.
- Migration backfills each existing token with a non-null recorded
  `user_tokens.workspace_id` to exactly that one row and sets `all_workspaces = false`;
  it never widens a legacy token to all workspaces.

### `user_token_projects`

Project allowlist for a `USER_TOKEN` whose `user_tokens.scope` is
`project_automation`. The token may read, and create missions in, exactly these
projects and no other project — including projects in the same consented
workspace. Rows are written only at issuance and never edited: a different
selection is a new token. Presets other than `project_automation` never have rows
here and are not restricted by this dimension. An automation token with zero
remaining rows (every selected project hard-deleted) is fail-closed and
authorizes no project data.

| Column       | Type         | Required | Notes                                                                                                  |
| ------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------ |
| `token_id`   | Id           | yes      | FK to `user_tokens`, `ON DELETE CASCADE`.                                                              |
| `project_id` | Id           | yes      | FK to `projects`, `ON DELETE CASCADE`; a hard-deleted project removes its row and infers no replacement. |
| `created_at` | TimestampUTC | yes      | Selection audit timestamp.                                                                             |

Indexes and constraints:

- Primary key `(token_id, project_id)`.
- Adapter/service enforcement on both editions that every row's project belongs
  to the token's `organization_id` and to a workspace present in the token's
  `user_token_workspaces` consent (Postgres trigger, SQLite trigger, plus the
  service check at issuance).
- Issuance validates that the owner can `project:read` and `mission:create` in
  every selected project; runtime access is the intersection of the token's
  grants, the owner's live membership and RBAC, workspace consent, and this list.
- The selected project ids are loaded into the request authorization snapshot at
  token authentication; every project-bearing lookup outside them reads as 404.

### Better Auth Implementation Tables

Better Auth (the embedded authentication library) manages its own tables in the same configured adapter database. These tables are **owned by the Auth Layer** and must not be read or written by other components directly.

Schema is managed by Better Auth's configured database adapter. Adapter migration `001_better_auth.sql` creates these tables before the core migration so `profiles.id` can reference Better Auth `"user".id`. Column names follow Better Auth's camelCase conventions (different from Overlord's snake_case domain tables).

| Table          | Purpose                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user`         | Better Auth user identity (email, name, emailVerified). Linked to Overlord `profiles` by matching primary key (`profiles.id = user.id`).                  |
| `session`      | Active browser/client sessions issued by Better Auth.                                                                                                     |
| `account`      | OAuth2 / credential accounts linked to a Better Auth user.                                                                                                |
| `verification` | Email verification and magic-link tokens.                                                                                                                 |
| `apikey`       | USER_TOKEN credentials managed by Better Auth's apiKey plugin. `key` column stores the hashed value; the `start` prefix is the non-secret display prefix. |

These tables are created by each adapter's migration `001_better_auth.sql`. They do not carry Overlord's `workspace_id`, `revision`, or `deleted_at` fields — lifecycle is managed entirely by Better Auth.

### `user_token_scopes`

Token-level restrictions that apply to the token independently of workspace.
The grant patterns are intersected with the owner's workspace-specific RBAC
grants after the requested workspace membership is resolved.

| Column          | Type         | Required | Notes                                                                               |
| --------------- | ------------ | -------- | ----------------------------------------------------------------------------------- |
| `id`            | Id           | yes      |                                                                                     |
| `workspace_id`  | Id           | yes      | Issuance workspace FK to `workspaces`; not used to bind the scope to one workspace. |
| `token_id`      | Id           | yes      | FK to `user_tokens`.                                                                |
| `permission`    | text         | yes      | Same canonical permission names as RBAC.                                            |
| `resource_type` | text         | no       | Optional scope.                                                                     |
| `resource_id`   | Id           | no       | Optional scope.                                                                     |
| `created_at`    | TimestampUTC | yes      |                                                                                     |
| `updated_at`    | TimestampUTC | yes      |                                                                                     |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                                                          |
| `revision`      | integer      | yes      |                                                                                     |

Absence of scope rows means "no token-level restriction" (`scope = full`). `mission_lifecycle` and `project_automation` persist their preset grant lists here; the project restriction of `project_automation` lives in `user_token_projects`, not in `resource_type` / `resource_id`, which remain unused.

## Project Model

### `projects`

| Column                         | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      | Stable project ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `slug`                         | text         | yes      | Unique within workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `name`                         | text         | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `description`                  | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `status`                       | text         | yes      | `active`, `archived`. Deletion is represented by `deleted_at`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `settings_json`                | Json         | yes      | Project behavior settings. Do not store model availability or shared model defaults here.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `revision`                     | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `position`                     | integer      | no       | 1-based sidebar/board ordering, unique within the workspace among active rows. Nullable only because SQLite's `ALTER TABLE ADD COLUMN` cannot backfill a per-row unique value without a table rebuild (matching this repo's precedent, e.g. `missions.schedule_id`); every non-deleted project has a value in practice, assigned at creation (`MAX(position)+1`). `reorderProjects` may compact the final sequence densely, but must move changed rows out of range first so the unique index is never violated mid-transaction. |

The optional `settings_json["overlord.attachInstructions"]` key stores the project's
shared agent guidance as trimmed multiline text. Clearing the setting removes the key.
Legacy projects without the key have no project guidance. The project update operation
merges this member with the project's other settings.

Indexes:

- Unique `(workspace_id, slug)` among active rows (`deleted_at IS NULL`). Soft-deleted projects release their slug for reuse.
- `(workspace_id, status, updated_at)`.
- Unique `(workspace_id, position)` among active rows (`deleted_at IS NULL`).

### `project_statuses`

Configurable mission statuses per project, with stable semantic types.

| Column          | Type         | Required | Notes                                                                     |
| --------------- | ------------ | -------- | ------------------------------------------------------------------------- |
| `id`            | Id           | yes      |                                                                           |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                                       |
| `project_id`    | Id           | yes      | FK to `projects`.                                                         |
| `key`           | text         | yes      | Example: `next-up`.                                                       |
| `name`          | text         | yes      | Display name.                                                             |
| `type`          | text         | yes      | `draft`, `next`, `execute`, `review`, `complete`, `blocked`, `cancelled`. |
| `position`      | integer      | yes      | Ordering in board/UI.                                                     |
| `is_default`    | Bool         | yes      | One default per project.                                                  |
| `is_terminal`   | Bool         | yes      | Complete/cancelled-style statuses.                                        |
| `metadata_json` | Json         | yes      | UI hints, colors, etc.                                                    |
| `created_at`    | TimestampUTC | yes      |                                                                           |
| `updated_at`    | TimestampUTC | yes      |                                                                           |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                                                |
| `revision`      | integer      | yes      |                                                                           |

Indexes:

- Unique `(project_id, key)`.
- Unique one active default status per project.
- Unique one active `execute` type per project, enforced by adapter partial unique index.
- Unique one active `review` type per project, enforced by adapter partial unique index.
- Unique one active `next` type per project, enforced by adapter partial unique index.

### `devices`

Represents a local or remote runner-capable device identity. A live `devices` row
must be associated with at least one non-deleted `execution_targets` row; the
service soft-deletes orphan devices (no live target) when an execution target is
deleted and opportunistically on workspace target projection / local-target
provisioning. Re-registering the same fingerprint revives a soft-deleted device
rather than inserting a second row (the unique index covers all rows, including
tombstones).

| Column          | Type         | Required | Notes                                                  |
| --------------- | ------------ | -------- | ------------------------------------------------------ |
| `id`            | Id           | yes      |                                                        |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                    |
| `fingerprint`   | text         | yes      | Stable value from `~/.ovld/device.json` for local MVP. |
| `label`         | text         | yes      | Human readable.                                        |
| `platform`      | text         | no       | OS/platform summary.                                   |
| `status`        | text         | yes      | `active`, `disabled`, `missing`.                       |
| `last_seen_at`  | TimestampUTC | no       | Runner heartbeat/status.                               |
| `metadata_json` | Json         | yes      | No secrets.                                            |
| `created_at`    | TimestampUTC | yes      |                                                        |
| `updated_at`    | TimestampUTC | yes      |                                                        |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                             |
| `revision`      | integer      | yes      |                                                        |

Indexes:

- Unique `(workspace_id, fingerprint)`.

### `execution_targets`

Represents where an objective can run. The local MVP has one local target per device.

| Column                    | Type         | Required | Notes                                                                   |
| ------------------------- | ------------ | -------- | ----------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                         |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                     |
| `device_id`               | Id           | no       | FK to `devices`; required for local targets.                            |
| `owner_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                |
| `type`                    | text         | yes      | `local`, `virtual`, future adapter-defined.                             |
| `lifecycle_kind`          | text         | yes      | `persistent` (default) or explicit `leased`.                            |
| `lease_seconds`           | integer      | no       | Required for leased targets; bounded whole-minute lease period.         |
| `lease_grace_seconds`     | integer      | no       | Required for leased targets; bounded whole-minute cleanup grace period. |
| `lease_expires_at`        | TimestampUTC | no       | Required for leased targets; heartbeat renewal deadline.                |
| `label`                   | text         | yes      |                                                                         |
| `status`                  | text         | yes      | `active`, `disabled`, `unavailable`.                                    |
| `connection_json`         | Json         | yes      | SSH host metadata later. No raw credentials.                            |
| `created_at`              | TimestampUTC | yes      |                                                                         |
| `updated_at`              | TimestampUTC | yes      |                                                                         |
| `deleted_at`              | TimestampUTC | no       | Tombstone.                                                              |
| `revision`                | integer      | yes      |                                                                         |

Indexes:

- `(workspace_id, type, status)`.
- `(workspace_id, device_id)`.
- `(workspace_id, lease_expires_at)` where active and `lifecycle_kind = 'leased'`.

`persistent` remains the compatibility default. A leased policy is selected only by an explicit
human declaration of an independent local target; it is never inherited by an adopted runner. A
successful authorized local runner heartbeat atomically renews `lease_expires_at`. Expiry makes the
target offline/ineligible only: it neither soft-deletes the target nor removes access, preferences,
or target-scoped sources. During the configured grace period a returning runner can renew the same
target. The durable backend `overlord.execution_target.lease_cleanup.v1` worker owns post-grace
cleanup and rechecks the policy/revision and active claims before failing queued work with the
redacted `execution_target_lease_expired` code and invoking the normal deletion cascade.

### `execution_target_runner_registrations`

The live runner processes serving one **local** execution target. Unlike the
gateway-owned `execution_target_registrations` (exactly one registration per
`virtual` target), this relation is **one-to-many**: a physical host registers a
`native` runner, and a container that adopts that host — an AgentPod mounting the
host checkout — registers an additional `adopted` runner against the _same_
target row instead of declaring a target of its own.

Rows are written only by an authorized runner claim/heartbeat for a target that
already exists, is `local`, is `active`, and is accessible to the authenticated
member. Registering a runner instance never creates, re-enables, or renames its
target.

| Column                  | Type         | Required | Notes                                                                                             |
| ----------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------- |
| `id`                    | Id           | yes      |                                                                                                   |
| `workspace_id`          | Id           | yes      | FK to `workspaces`.                                                                               |
| `execution_target_id`   | Id           | yes      | FK to `execution_targets` (type `local`).                                                         |
| `runner_instance_id`    | text         | yes      | Stable per runner installation/runtime. Unique among active rows within a workspace.              |
| `relation`              | text         | yes      | `native` (the target's own machine) or `adopted` (a container sharing that machine's filesystem). |
| `label`                 | text         | no       | Non-secret operator diagnostic, e.g. the container hostname.                                      |
| `runner_version`        | text         | no       | Runner/CLI version string.                                                                        |
| `capabilities_json`     | Json         | yes      | Advertised non-secret capability hints.                                                           |
| `supported_agents_json` | Json         | yes      | Agent identifiers this runner can launch.                                                         |
| `health`                | text         | yes      | Open vocabulary: `healthy`, `degraded`, `unreachable`, `unknown`.                                 |
| `last_heartbeat_at`     | TimestampUTC | no       | Published by the claim poll; reachability requires it inside the heartbeat TTL.                   |
| `last_error_code`       | text         | no       | Redacted, bounded latest error code.                                                              |
| `created_at`            | TimestampUTC | yes      |                                                                                                   |
| `updated_at`            | TimestampUTC | yes      |                                                                                                   |
| `deleted_at`            | TimestampUTC | no       | Tombstone.                                                                                        |
| `revision`              | integer      | yes      |                                                                                                   |

Indexes:

- Unique active `(workspace_id, runner_instance_id)`.
- `(workspace_id, execution_target_id, health, last_heartbeat_at)`.

A `local` execution target is **reachable** when at least one non-deleted
registration is `healthy` or `degraded` with a heartbeat inside the reachability
TTL. `devices.last_seen_at` is last observed machine traffic and has no
scheduling effect. A target stays unreachable until its first runner heartbeat.
Claim competition is
target-level: any healthy runner registered to the selected target may claim its
work, and a runner instance is never individually addressable.

Runner heartbeats continue to update `last_heartbeat_at` and the row revision at
the existing cadence. A heartbeat that changes only timestamps emits no
`entity_changes` row. Inserts, reconnections after the heartbeat TTL or recovery
to healthy, and changes to target, relation, label, version, capabilities,
supported agents, health, or error code emit a registration change in the same
transaction. Clients must not use feed events as a heartbeat clock. See ADR 0097.

### `workspace_user_execution_targets`

Represents a workspace user's access to a workspace execution target. Reusable user launch preferences live in `user_execution_target_preferences`, keyed by profile and stable target fingerprint.

| Column                | Type         | Required | Notes                                     |
| --------------------- | ------------ | -------- | ----------------------------------------- |
| `id`                  | Id           | yes      |                                           |
| `workspace_id`        | Id           | yes      | FK to `workspaces`.                       |
| `workspace_user_id`   | Id           | yes      | FK to `workspace_users`.                  |
| `execution_target_id` | Id           | yes      | FK to `execution_targets`.                |
| `default_username`    | text         | no       | SSH/local username hint.                  |
| `access_status`       | text         | yes      | `active`, `pending`, `disabled`, `error`. |
| `last_connected_at`   | TimestampUTC | no       |                                           |
| `created_at`          | TimestampUTC | yes      |                                           |
| `updated_at`          | TimestampUTC | yes      |                                           |
| `deleted_at`          | TimestampUTC | no       | Tombstone.                                |
| `revision`            | integer      | yes      |                                           |

Indexes:

- Unique active `(workspace_user_id, execution_target_id)`.
- `(workspace_id, execution_target_id, access_status)`.

### `user_execution_target_preferences`

Represents reusable per-profile launch preferences for a stable execution target identity. Local targets use the device fingerprint as `target_fingerprint`, so the same user's laptop keeps one terminal and agent launch profile across multiple workspace memberships.

| Column                  | Type         | Required | Notes                                                                   |
| ----------------------- | ------------ | -------- | ----------------------------------------------------------------------- |
| `id`                    | Id           | yes      |                                                                         |
| `profile_id`            | Id           | yes      | FK to `profiles`.                                                       |
| `target_type`           | text         | yes      | `local`, `virtual`, future adapter-defined.                             |
| `target_fingerprint`    | text         | yes      | Stable user-target identity. For local targets, the device fingerprint. |
| `agent_configs_json`    | Json         | yes      | Per-user/per-target agent launch config, keyed by agent identifier.     |
| `terminal_profile_json` | Json         | yes      | Per-user terminal profile for this target fingerprint.                  |
| `created_at`            | TimestampUTC | yes      |                                                                         |
| `updated_at`            | TimestampUTC | yes      |                                                                         |
| `deleted_at`            | TimestampUTC | no       | Tombstone.                                                              |
| `revision`              | integer      | yes      |                                                                         |

Indexes:

- Unique active `(profile_id, target_type, target_fingerprint)`.
- `(profile_id, target_type, updated_at)`.

### `project_resources`

One stable, project-scoped logical resource identity. Materialization details
(paths, URLs, Git revisions, bundles, and opaque target handles) belong only in
`project_resource_sources`; `project_resources` never varies by execution target.

| Column          | Type         | Required | Notes                                                                                                                                                                      |
| --------------- | ------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | Id           | yes      |                                                                                                                                                                            |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                                                                                                                                        |
| `project_id`    | Id           | yes      | FK to `projects`.                                                                                                                                                          |
| `resource_key`  | text         | yes      | Stable slug identifying the logical resource within the project. Defaults from an explicit create/update input, else a slugified label, else a source descriptor basename. |
| `workspace_resource_id` | Id   | no       | FK to `workspace_resources` in the same workspace (Postgres: `(workspace_id, workspace_resource_id)` → `workspace_resources (workspace_id, id)`; SQLite: insert/update triggers). Writers supply the shared identity when inserting the row. The column remains physically nullable for compatibility. A missing identity after migration is an invariant violation; readers do not assign one. |
| `label`         | text         | no       |                                                                                                                                                                            |
| `is_primary`    | Bool         | yes      | The project-wide initial resource.                                                                                                                                         |
| `status`        | text         | yes      | `active`, `archived`. Availability is target/source observation data, never identity lifecycle.                                                                            |
| `metadata_json` | Json         | yes      | Logical resource metadata only; no target path or credential material.                                                                                                     |
| `created_at`    | TimestampUTC | yes      |                                                                                                                                                                            |
| `updated_at`    | TimestampUTC | yes      |                                                                                                                                                                            |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                                                                                                                                                 |
| `revision`      | integer      | yes      |                                                                                                                                                                            |

Indexes:

- `(project_id, is_primary)`.
- Unique active `(project_id, resource_key)`.
- `(workspace_resource_id)`.
- Unique active `(project_id, workspace_resource_id)` when `workspace_resource_id` is set: a project links at most one live resource to each workspace resource.

`resource_key` is the target-portable identity objectives bind to. It is
independent of `label` after creation; label renames do not re-key existing
resources. Key edits are explicit and must reject collisions with another active
resource for the same project. The contract-v3 migration intentionally clears
previous resource and observation data; users re-add source descriptors instead
of relying on a legacy path-row conversion.

`workspace_resource_id` is identity bookkeeping beside the project-scoped
model: keys, labels, access modes, primary flags, sources, target resolution and
launches never read it. A new resource gets a fresh workspace resource unless
the writer was told which one to share (`workspace_resources` below). Assigning
the first identity, by a writer or lazily, leaves `revision` and `updated_at`
unchanged; relinking an existing resource to another identity is an edit and
increments `revision`.

### `workspace_resources`

The workspace-wide identity of one repository or other resource, shared by the
`project_resources` rows that link to it (coo:1478, ADR 0133). Projects keep
their own `project_resources` row (key, label, access mode, sources and
checkout configuration); only the identity is shared.

| Column                   | Type         | Required | Notes                                                                                                                                                  |
| ------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                     | Id           | yes      |                                                                                                                                                        |
| `workspace_id`           | Id           | yes      | FK to `workspaces`. Unique `(workspace_id, id)` is the target of the project-resource link.                                                             |
| `label`                  | text         | no       | Display label, initialised from the first project resource's label or key. Never used for matching.                                                   |
| `provider`               | text         | no       | Namespace of a verified provider repository ID, e.g. `github`. Set together with `provider_repository_id` or not at all.                               |
| `provider_repository_id` | text         | no       | The provider's immutable repository ID, recorded only after the provider's API returned it for the repository this resource's source names.          |
| `metadata_json`          | Json         | yes      | Reserved; no path or credential material.                                                                                                              |
| `created_at`             | TimestampUTC | yes      |                                                                                                                                                        |
| `updated_at`             | TimestampUTC | yes      |                                                                                                                                                        |
| `deleted_at`             | TimestampUTC | no       | Tombstone: set when the last live project resource leaves the identity.                                                                                |
| `revision`               | integer      | yes      |                                                                                                                                                        |

Indexes:

- Unique `(workspace_id, id)`.
- Unique active `(workspace_id, provider, provider_repository_id)` when `provider` is set: one live identity per verified repository per workspace.

Rules:

- **No inferred merges.** Labels, resource keys, checkout paths and Git URLs
  alone never put two project resources on one identity. Only an explicit link
  (REST `workspaceResourceId` on resource create or update) or a verified
  provider repository match shares one.
- **Verified match.** A project resource is a provider repository only when
  one of its live `git` sources is that repository's URL and the provider's API
  returned the repository ID (GitHub: the project's GitHub link, or the
  repository Overlord created). The resource then joins the live identity that
  already holds `(provider, provider_repository_id)` in the workspace, or its
  own identity records it. A resource whose identity is verified as another
  repository, or a project that already links another resource to the matching
  identity, is left unchanged.
- **Explicit link.** The target identity must be live, in the project's
  workspace, and linked from at least one project the caller can read; a
  project links one resource per identity; two identities verified as
  different repositories are never joined. The identity a relinked resource
  leaves is tombstoned once no live project resource links to it, and a
  verified repository it carried moves to the identity the resource joined when
  that one has none.
- **Isolation.** A project resource never links to another workspace's
  identity; both editions enforce it in the schema.
- **Backfill.** Migration `20261211120000_workspace_resources` gave every live
  project resource its own identity, labelled from its label or key, without
  changing the resource's `revision` or `updated_at`. Migration
  `20261212120000_backfill_missing_workspace_resource_ids` fills all remaining
  null links under the same rules, creating a tombstoned identity for each
  tombstoned project resource. Existing identity links are preserved.

### `announcements`

One post on an agent announcement board (coo:1478, ADR 0134). A board is one
`workspace_resources` row and one intended `target_branch`. Posts are written
only through the session-bound protocol commands (`contract/protocol.md`
"Announcement board"); rows are never deleted.

| Column                  | Type         | Required | Notes                                                                                                                         |
| ----------------------- | ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | Id           | yes      | Stable announcement ID.                                                                                                       |
| `workspace_id`          | Id           | yes      | FK to `workspaces`.                                                                                                           |
| `workspace_resource_id` | Id           | yes      | FK `(workspace_id, workspace_resource_id)` → `workspace_resources (workspace_id, id)` in both editions: the board's resource. |
| `target_branch`         | text         | yes      | Intended merge target, 1..255 characters, without `refs/heads/`.                                                              |
| `author_objective_id`   | Id           | yes      | FK to `objectives`: the attached objective that posted. Only it may update the post.                                          |
| `author_session_id`     | Id           | yes      | FK to `agent_sessions`: the originating session.                                                                              |
| `updated_by_session_id` | Id           | no       | FK to `agent_sessions`: the session of the latest write.                                                                      |
| `rule`                  | text         | yes      | Affected contract rule or section, 1..500 characters.                                                                         |
| `expected_change`       | text         | yes      | 1..4000 characters.                                                                                                           |
| `expected_decision`     | text         | no       | 1..4000 characters; decisions made without an ADR are described here.                                                         |
| `state`                 | text         | yes      | Closed vocabulary `active`, `closed`.                                                                                         |
| `close_note`            | text         | no       | 1..1000 characters, written with the close.                                                                                   |
| `closed_at`             | TimestampUTC | no       | Set exactly when `state` is `closed`.                                                                                         |
| `closed_by_session_id`  | Id           | no       | FK to `agent_sessions`.                                                                                                       |
| `client_request_id`     | text         | no       | Caller idempotency key, 1..200 characters, scoped to the author objective.                                                    |
| `request_digest`        | text         | no       | SHA-256 of the normalized post (board, text and claims); set exactly when `client_request_id` is.                             |
| `created_at`            | TimestampUTC | yes      |                                                                                                                               |
| `updated_at`            | TimestampUTC | yes      |                                                                                                                               |
| `revision`              | integer      | yes      | Starts at 1; every update increments it once (compare-and-set on the caller's expected revision).                             |

Indexes:

- `(workspace_resource_id, target_branch, state, created_at, id)`: board reads.
- `(author_objective_id)`.
- Unique `(author_objective_id, client_request_id)` when `client_request_id` is set.

### `announcement_claims`

A reservation of one value in a numbering sequence, held by an announcement
(ADR 0134). A sequence is named by a repository-relative `path` (a version
file or an ADR directory) and, for a version file holding several versions, a
`field`.

| Column                         | Type         | Required | Notes                                                                                                                                                       |
| ------------------------------ | ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      | Stable claim ID, kept when the owner revises the value.                                                                                                      |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                                          |
| `announcement_id`              | Id           | yes      | FK to `announcements`.                                                                                                                                       |
| `position`                     | integer      | yes      | 1-based order within the announcement: request order, then later additions. Unique per announcement.                                                       |
| `workspace_resource_id`        | Id           | yes      | Copy of the announcement's board resource (same composite FK), so active uniqueness is one index.                                                           |
| `target_branch`                | text         | yes      | Copy of the announcement's branch.                                                                                                                           |
| `kind`                         | text         | yes      | Closed vocabulary `version`, `adr`.                                                                                                                          |
| `path`                         | text         | yes      | Normalized repository-relative path, 1..1000 characters: no leading `./` or `/`, no `..`, no repeated or trailing slash.                                    |
| `field`                        | text         | no       | Version claims only, 1..200 characters.                                                                                                                      |
| `value`                        | text         | yes      | Version claims: the expected version exactly as supplied (1..100 characters), compared only for equality. ADR claims: the number in canonical decimal form. |
| `impact`                       | text         | no       | Version claims only: the repository's bump classification, 1..40 characters.                                                                                 |
| `title`                        | text         | no       | ADR claims only, required for them, 1..300 characters.                                                                                                       |
| `expected_decision`            | text         | no       | ADR claims only, required for them, 1..4000 characters.                                                                                                      |
| `replaces_claim_id`            | Id           | no       | FK to `announcement_claims`: the ended claim of the same announcement this one replaces.                                                                     |
| `status`                       | text         | yes      | Closed vocabulary `active`, `withdrawn`, `fulfilled`, `released` (announcement closed), `retired` (a peer flag with target-commit evidence, ADR 0135; see `announcement_claim_retirements`). |
| `status_changed_at`            | TimestampUTC | no       | Set exactly when `status` is not `active`.                                                                                                                   |
| `status_changed_by_session_id` | Id           | no       | FK to `agent_sessions`.                                                                                                                                      |
| `created_by_session_id`        | Id           | yes      | FK to `agent_sessions`.                                                                                                                                      |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                              |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                              |
| `revision`                     | integer      | yes      | Starts at 1; each revision or status change increments it.                                                                                                  |

Indexes:

- Unique `(workspace_resource_id, target_branch, kind, path, coalesce(field, ''), value)` when `status = 'active'`: one active holder per board and sequence value.
- Unique `(announcement_id, path, coalesce(field, ''))` when `status = 'active'` and `kind = 'version'`: one expected version per sequence per announcement.
- Unique `(announcement_id, position)`: claim order.

Rules:

- **Advisory.** Claims never gate a merge and never change when an objective
  delivers or time passes. The owner ends a claim (withdraw, fulfill, close);
  any objective with board access may retire it with decisive target-commit
  evidence (ADR 0135). An ended claim never becomes active again.
- **History.** Announcements and claims are never deleted or rewritten except
  by their owner's revisions and a peer retirement's status change; ended
  claims, retirements and closed posts stay readable.
- **Isolation.** A board is one workspace resource of one workspace; both
  editions enforce the workspace in the schema, and readers reach a board only
  through their project's link to it.

### `announcement_replies`

One reply in an announcement's thread (coo:1478, ADR 0136). Written only by
`announcement-reply`; append-only, never updated or deleted.

| Column                 | Type         | Required | Notes                                                                                                        |
| ---------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| `id`                   | Id           | yes      | Stable reply ID.                                                                                             |
| `workspace_id`         | Id           | yes      | FK to `workspaces`.                                                                                          |
| `announcement_id`      | Id           | yes      | FK to `announcements`: the thread.                                                                           |
| `position`             | integer      | yes      | 1-based order within the thread, assigned while the announcement row is locked.                              |
| `author_objective_id`  | Id           | yes      | FK to `objectives`: the writing session's objective, which need not be the post's author.                    |
| `author_session_id`    | Id           | yes      | FK to `agent_sessions`: the writing session.                                                                 |
| `body`                 | text         | yes      | 1..4000 characters.                                                                                          |
| `claim_id`             | Id           | no       | The claim the reply is about; composite FK `(announcement_id, claim_id)`, so it belongs to this thread.      |
| `replying_to_reply_id` | Id           | no       | The reply answered; composite FK `(announcement_id, replying_to_reply_id)`. Null addresses the announcement. |
| `client_request_id`    | text         | no       | Caller idempotency key, 1..200 characters, scoped to the author objective.                                   |
| `request_digest`       | text         | no       | SHA-256 of the announcement, body, claim and parent; set exactly when `client_request_id` is.                |
| `created_at`           | TimestampUTC | yes      |                                                                                                              |

Indexes:

- Unique `(announcement_id, position)`: thread reads.
- Unique `(announcement_id, id)`: target of the parent reference.
- Unique `(author_objective_id, client_request_id)` when `client_request_id` is set.

`announcement_claims` has a matching unique `(announcement_id, id)` index for
the claim reference. No read, delivery or acknowledgment state exists for
replies.

### `announcement_claim_retirements`

The peer observation that retired one announcement claim (coo:1478, ADR 0135).
Written only by `announcement-flag-claim`, in the transaction that sets the
claim's `status` to `retired`; append-only, never updated or deleted.

| Column                  | Type         | Required | Notes                                                                                                                     |
| ----------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | Id           | yes      |                                                                                                                           |
| `workspace_id`          | Id           | yes      | FK to `workspaces`.                                                                                                       |
| `announcement_id`       | Id           | yes      | FK to `announcements`.                                                                                                    |
| `claim_id`              | Id           | yes      | FK to `announcement_claims`; unique: a claim is retired at most once.                                                     |
| `claim_revision`        | integer      | yes      | The claim revision the report was made against; the claim moves to the next revision.                                     |
| `kind`                  | text         | yes      | Closed vocabulary `version`, `adr`: the claim's kind.                                                                     |
| `reason`                | text         | yes      | Closed vocabulary `stale` (version claims) and `number_occupied` (ADR claims).                                            |
| `target_commit`         | text         | yes      | Full lower-case hex commit ID (40 or 64 characters) of the target branch the reporter inspected.                          |
| `evidence_path`         | text         | yes      | Version: the claim's version file. ADR: the committed ADR whose first segment below the claimed directory starts with the number. |
| `evidence_field`        | text         | no       | Version claims only: the claim's field.                                                                                   |
| `observed_version`      | text         | no       | Version claims only, required for them: the committed version, 1..100 characters.                                         |
| `convention`            | text         | no       | Version claims only, required for them. Closed vocabulary `semver_per_change`, `repository_rule`.                          |
| `repository_rule`       | text         | no       | Version claims only, 1..2000 characters; required under `repository_rule`.                                                 |
| `reporter_objective_id` | Id           | yes      | FK to `objectives`: the reporting session's objective, which need not be the author.                                      |
| `reporter_session_id`   | Id           | yes      | FK to `agent_sessions`: the reporting session.                                                                            |
| `created_at`            | TimestampUTC | yes      | When the claim was retired.                                                                                               |

Indexes:

- Unique `(claim_id)`.
- `(announcement_id)`.

Rules:

- **Evidence, not verdict.** The server checks that the evidence is about the
  claim (kind, path, field, number) and, under `semver_per_change`, that the
  observed version is equal to or higher than the claimed one. It does not read
  the repository: the row records an attributed observation. Retirement ends
  only the reservation; it says nothing about delivery or merge.

### `target_resource_observations`

Latest client-reported availability for a linked resource on a specific execution target.

| Column                | Type         | Required | Notes                                                                                                                                 |
| --------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | Id           | yes      |                                                                                                                                       |
| `workspace_id`        | Id           | yes      | FK to `workspaces`.                                                                                                                   |
| `execution_target_id` | Id           | yes      | FK to `execution_targets`.                                                                                                            |
| `resource_id`         | Id           | yes      | FK to `project_resources`.                                                                                                            |
| `state`               | text         | yes      | Open vocabulary: `available`, `missing`, `unreachable`, `permission_denied`, `not_git_repository`, `unknown` (§5 target observation). |
| `git_root`            | Path         | no       | Observed git root when `state = available`; only valid for a local checkout source on this target.                                    |
| `branch`              | text         | no       | Observed branch when available.                                                                                                       |
| `git_commit`          | text         | no       | Observed commit SHA when available.                                                                                                   |
| `observed_at`         | TimestampUTC | yes      | When the target made the observation.                                                                                                 |
| `created_at`          | TimestampUTC | yes      | First writeback row time.                                                                                                             |
| `updated_at`          | TimestampUTC | yes      | Last upsert time.                                                                                                                     |

Indexes:

- Unique `(execution_target_id, resource_id)`.
- `(resource_id)` for project resource list merges.

### `mission_branch_observations`

Latest client-reported git state for a prepared mission branch on a specific execution target.

| Column                | Type         | Required | Notes                                                                                                                                   |
| --------------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | Id           | yes      |                                                                                                                                         |
| `workspace_id`        | Id           | yes      | FK to `workspaces`.                                                                                                                     |
| `execution_target_id` | Id           | yes      | FK to `execution_targets`.                                                                                                              |
| `mission_id`          | Id           | yes      | FK to `missions`.                                                                                                                       |
| `resource_key`        | text         | yes      | Logical project resource key whose branch/worktree was observed.                                                                        |
| `status`              | text         | yes      | Closed vocabulary: `created`, `published`, `merged_unpushed`, `merged`. Pending branches are not observed because no branch exists yet. |
| `dirty`               | Bool         | yes      | Whether the target observed uncommitted work in the branch worktree.                                                                    |
| `worktree_path`       | Path         | no       | Target-reported worktree path when available.                                                                                           |
| `observed_at`         | TimestampUTC | yes      | When the target made the observation.                                                                                                   |
| `created_at`          | TimestampUTC | yes      | First writeback row time.                                                                                                               |
| `updated_at`          | TimestampUTC | yes      | Last upsert time.                                                                                                                       |

Indexes:

- Unique `(execution_target_id, mission_id, resource_key)`.
- `(mission_id)` for mission detail branch DTO merges.

Branch status derivation. A prepared branch (`missions.active_branch` set) is `created`
at minimum. It is `published` once `origin/<branch>` exists, `merged_unpushed` once the
branch has landed in the *local* base branch but the base has not been pushed, and `merged`
once it has landed in the *remote* base (`origin/<base>`). A branch has landed in a base
when the base contains the branch tip through a non-fast-forward merge: the base tip differs
from the branch tip, the branch has no commits the base lacks, and the branch tip is not on
the base's first-parent history. The merge-with-parent branch action therefore merges with
`--no-ff`, so the parent tip diverges from the branch tip and the derivation stays
unambiguous (a plain fast-forward would leave parent and branch tips identical and
indistinguishable from a freshly cut branch). The status is derived from live git refs on the execution target that holds
the checkout and written here as an observation; the control plane does not read git, so the
mission branch DTO reports `created` for a prepared branch until a target observation exists,
and the observation wins once it does.

### `project_user_preferences`

Stores user-specific project preferences without overloading project resource directory rows.

| Column              | Type         | Required | Notes                                                                                                                                                                                                                                                                                                         |
| ------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                | Id           | yes      |                                                                                                                                                                                                                                                                                                               |
| `workspace_id`      | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                           |
| `project_id`        | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                             |
| `workspace_user_id` | Id           | yes      | FK to `workspace_users`.                                                                                                                                                                                                                                                                                      |
| `preferences_json`  | Json         | yes      | UI preferences, recently used options, and local hints. `overlord.defaultProject: true` is the account-wide default-project marker: at most one readable active row per profile may carry it across all of that profile's memberships; it grants no access and stale/inaccessible markers read as no default. |
| `created_at`        | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                               |
| `updated_at`        | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                               |
| `deleted_at`        | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                    |
| `revision`          | integer      | yes      |                                                                                                                                                                                                                                                                                                               |

Indexes:

- Unique active `(project_id, workspace_user_id)`.

### `project_tag_definitions`

Project-scoped mission tag definitions.

| Column         | Type         | Required | Notes                 |
| -------------- | ------------ | -------- | --------------------- |
| `id`           | Id           | yes      |                       |
| `workspace_id` | Id           | yes      | FK to `workspaces`.   |
| `project_id`   | Id           | yes      | FK to `projects`.     |
| `key`          | text         | yes      | Stable lowercase key. |
| `label`        | text         | yes      | Human display label.  |
| `description`  | text         | no       |                       |
| `color`        | text         | no       | Optional hex color.   |
| `is_active`    | Bool         | yes      |                       |
| `created_at`   | TimestampUTC | yes      |                       |
| `updated_at`   | TimestampUTC | yes      |                       |
| `deleted_at`   | TimestampUTC | no       | Tombstone.            |
| `revision`     | integer      | yes      |                       |

Indexes:

- Unique active `(project_id, key)`.
- Unique active `(project_id, lower(label))` where supported.

### `mission_tag_assignments`

Assigns project tags to missions.

| Column                         | Type         | Required | Notes                                    |
| ------------------------------ | ------------ | -------- | ---------------------------------------- |
| `id`                           | Id           | yes      |                                          |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                      |
| `mission_id`                   | Id           | yes      | FK to `missions`.                        |
| `tag_definition_id`            | Id           | yes      | FK to `project_tag_definitions`.         |
| `source`                       | text         | yes      | `user`, `engine`, or adapter-defined.    |
| `applied_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                 |
| `applied_at`                   | TimestampUTC | yes      |                                          |
| `updated_at`                   | TimestampUTC | yes      |                                          |
| `deleted_at`                   | TimestampUTC | no       | Tombstone or user-suppressed engine tag. |
| `revision`                     | integer      | yes      |                                          |

Indexes:

- Unique active `(mission_id, tag_definition_id, source)`.
- `(tag_definition_id, mission_id)`.

Mission tag services must verify the tag definition belongs to the mission's project.

## Missions, Objectives, And Sessions

### `mission_sequences`

Portable sequence allocator for human mission numbers.

| Column         | Type         | Required | Notes                                                                                                                  |
| -------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`           | Id           | yes      |                                                                                                                        |
| `workspace_id` | Id           | yes      | FK to `workspaces`.                                                                                                    |
| `scope_type`   | text         | yes      | `workspace` for the default `<workspace>:<sequence>` display ID; future `project` is a migration, not a config toggle. |
| `scope_id`     | Id           | yes      | Workspace/project ID.                                                                                                  |
| `counter_name` | text         | yes      | Example: `mission`.                                                                                                    |
| `next_value`   | integer      | yes      | Claim inside a transaction.                                                                                            |
| `updated_at`   | TimestampUTC | yes      |                                                                                                                        |

Indexes:

- Unique `(workspace_id, scope_type, scope_id, counter_name)`.

### `missions`

Durable work unit and review record.

Mission status transitions record `previous_status_id` atomically when entering complete, retain it between complete statuses, and clear it on leaving complete or changing projects. Historical completions have no recoverable previous status. A status type change without an ID change does not supply a restorable prior status.

| Column                         | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      | Stable mission ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `project_id`                   | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `display_id`                   | DisplayId    | yes      | Example: `1:1204`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sequence_number`              | BigCount     | yes      | Human sequence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `title`                        | text         | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `status_id`                    | Id           | yes      | FK to `project_statuses`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `status_type`                  | text         | yes      | Cached semantic type for fast filters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `previous_status_id`           | Id           | no       | FK to `project_statuses` (ON DELETE SET NULL); status immediately before entering complete in the same project, null when unknown or not complete. |
| `status_entered_at`            | TimestampUTC | no       | When the mission entered its current status (ADR 0130). Written in the same statement as every `status_id` change (`moveMissionToReview`, `moveMissionToExecute`, `PATCH /api/missions/:id`, a project move and a board-column reorder) and set to the creation time on every insert; a write that keeps the same `status_id` (a no-op re-save, or a re-move into the status already held) leaves it unchanged. A `status_type` change on the project status without an ID change is not an entry. Rows that predate the column hold a best-effort backfill: the newest `entity_changes` update of the mission whose changed fields include `status_id`, else its `insert` row, else `updated_at`; because the change feed also recorded no-op re-saves and is pruned by retention, a backfilled value can be later than the real entry. Null only when unknown. Read by the MCP project mission view to order review missions newest-entered first. |
| `board_position`               | integer      | yes      | Ordering of the mission within its board column (the `(project_id, status_id)` group). Gap-based; lower sorts first. See Conventions on reorder strategy.                                                                                                                                                                                                                                                                                                                                                                                       |
| `priority`                     | text         | no       | Example: `low`, `normal`, `high`, `urgent`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `constraints_text`             | text         | no       | Human-readable constraints.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `notes_text`                   | text         | no       | Human-only mission notes for viewers; never included in agent attach/load context.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `output_format_text`           | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `execution_target_intent_json` | Json         | yes      | Target preference/intent, not necessarily resolved target.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `metadata_json`                | Json         | yes      | Extension data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `active_branch`                | text         | no       | Git branch the mission is currently operating on under worktree automation; null until the first launch prepares one. A per-objective isolated branch (parallel objectives) is recorded on `objectives.branch` only and never moves this pointer.                                                                                                                                                                                                                                                                                               |
| `branch_override`              | text         | no       | User-pinned branch chosen in the mission panel to override the planner's default; consumed (and cleared) by the runner at the next branch preparation. Null means automatic selection.                                                                                                                                                                                                                                                                                                                                                          |
| `worktree_preference`          | text         | no       | Per-mission override of the user's `worktreeBranchAutomationEnabled` launch default (stored in `profiles.metadata_json`, not on the workspace). `null` inherits the user default; `'worktree'` forces a branch + worktree for this mission even when automation is off; `'branch'` forces a branch without a dedicated worktree (checked out in the project's primary repo). Persistent (not cleared by the runner). App-validated open set (no DB CHECK).                                                                                                                                                |
| `allow_parallel_objectives`    | Bool         | yes      | Permission for two objectives on this mission to execute at once, on the same `resource_key` or different ones. Mission creation sets `true`; existing values are preserved and the historical database default remains `false`. Checkout safety is the Runner Layer's job: with worktrees on, a concurrently launched same-resource objective is planned onto `<mission branch>-<objectives.display_key>` in its own worktree; with worktrees off, the mission has one checkout that concurrent objectives share deliberately. Not a unique index; enforced in `launchObjective` and `validateObjectiveLifecycle`. |
| `summary_enabled`              | Bool         | yes      | Mission-summary eligibility. Default `true`, so every creation path (REST, protocol `create` / `prompt`, `record-work`, MCP, inbox promotion, scheduled duplicates) is eligible with no per-path code; the v166 migration sets every existing row to `false`. Never inferred from a `mission_summaries` row; an ineligible mission never gets a summary row or compose job.                                                                                                                                                     |
| `schedule_id`                  | Id           | no       | FK to `schedules`. Null means the mission does not repeat. On SQLite this is a plain (non-composite) FK added via `ALTER TABLE`, since SQLite cannot add a table-level composite FK without a full table rebuild; Postgres adds the org-scoped composite `(workspace_id, schedule_id)` FK. Every read/write path still scopes by `workspace_id` in application code regardless of dialect.                                                                                                                                                      |
| `due_datetime`                 | TimestampUTC | no       | Computed next occurrence for a scheduled mission; null when unscheduled. Recomputed by the SchedulingEngine (`@overlord/automations`) whenever the schedule is created/updated, and again for the duplicate mission spawned when a scheduled mission reaches a `complete`-type status (see `createScheduledDuplicateIfNeeded` in `backend/repository.ts`).                                                                                                                                                                                      |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`. For an agent-authored mission this is the human behind the authenticating token — the member the agent acted as, or on behalf of.                                                                                                                                                                                                                                                                                                                                                                                      |
| `created_by_kind`              | text         | yes      | Class of actor that authored the row: `human`, `agent`, or `automation` (closed vocabulary, enforced by CHECK). Defaults to `human`, which is also what every pre-provenance row reports.                                                                                                                                                                                                                                                                                                                                                       |
| `created_by_agent`             | text         | no       | Connector/agent identifier that authored the row (open vocabulary, e.g. `claude-code`). Null for human and automation authorship.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `created_by_session_id`        | Id           | no       | Agent session the creating call ran inside. This is a **deliberate soft reference** to `agent_sessions.id` with **no foreign key**: sessions are mission-scoped and restricted on delete elsewhere in the schema, and a dangling provenance pointer must never block a delete. Resolve it with a `LEFT JOIN` and tolerate a miss.                                                                                                                                                                                                               |
| `created_by_token_id`          | Id           | no       | `USER_TOKEN` whose direct `out_` bearer request created the mission (REST, protocol `create`, hosted MCP). A **deliberate soft reference** to `user_tokens.id` with **no foreign key**, so revoking, soft-deleting, or hard-purging the token never blocks or erases mission history. Null for browser sessions, loopback, `sess_` session calls, scheduled duplicates, and every other system-generated row; never copied from a source mission and never accepted from a request body. Written only by `createMissionWithObjectives`.          |
| `created_by_token_label`       | text         | no       | Snapshot of `user_tokens.label` at creation, the "Created via token" display. Stable after a later token rename, revoke, or soft-delete; set alongside `created_by_token_id` and null otherwise. Account deletion clears it under the same policy that erases the owner's other identifying text, so erasure leaves no label behind.                                                                                                                                                                                                             |
| `created_from_chat_thread_id`  | Id           | no       | Assistant thread whose proposal Create produced this draft. A **deliberate soft reference** to `chat_threads.id` with **no foreign key**: threads are private and cascade with their owner's account, and mission history must survive that. Written only by the chat Create service; never accepted from a request body and never exposed to anyone but the thread owner.                                                                                                                                                                 |
| `assigned_workspace_user_id`   | Id           | no       | FK to `workspace_users`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `revision`                     | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Indexes:

- Unique `(workspace_id, display_id)`.
- Unique `(workspace_id, sequence_number)` while `mission_sequences.scope_type = 'workspace'`.
- `(project_id, status_type, updated_at)`.
- `(project_id, status_id, board_position)` — ordered reads of a board column.
- `(workspace_id, created_by_workspace_user_id, updated_at)`.

Creation provenance (`created_by_kind` / `created_by_agent` / `created_by_session_id`, present in the same shape on `objectives`, plus the mission-only `created_by_token_id` / `created_by_token_label`) carries **no new index**: it is read as a column on rows already being selected and is never filtered or sorted on. A board filter for agent-filed work would justify a partial index on `(project_id, created_by_kind) WHERE created_by_kind <> 'human'`; do not add one before that filter exists. Labelling of rows created before these columns existed is best-effort — a migration may backfill `agent` from the `entity_changes` insert row's `source`, and anything it cannot prove stays `human`. That bias is intentional: an unmarked agent mission looks like prior behavior, while a wrongly marked one is a visible lie.

The default human ID format is workspace-scoped, for example `1:1204`, and `sequence_number` uniqueness must match that scope. If a future deployment introduces project-scoped display IDs, it must add a new `mission_sequences.scope_type = 'project'` migration and adjust the unique index at the same time.

### `schedules`

A repeating recurrence rule for mission due dates, computed by the SchedulingEngine (`@overlord/automations`, ported from `automations/src/scheduling-engine`). A mission links to at most one schedule via `missions.schedule_id`; the schedule itself carries no back-reference (deletion happens from the mission side — see `clearMissionSchedule` in `backend/repository.ts` and `packages/core/service/mission-schedules.ts`).

| Column                | Type         | Required | Notes                                                                                                                                                |
| --------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | Id           | yes      | Stable schedule ID.                                                                                                                                  |
| `workspace_id`        | Id           | yes      | FK to `workspaces`.                                                                                                                                  |
| `name`                | text         | no       | Optional display label.                                                                                                                              |
| `period_type`         | text         | yes      | `d` (daily), `w` (weekly), or `m` (monthly).                                                                                                         |
| `period_interval`     | integer      | yes      | Recur every N periods; `>= 1`.                                                                                                                       |
| `weeks_of_month_json` | Json         | yes      | Array of week numbers (1-5) for the monthly-by-week rule; used with `days_of_week_json`.                                                             |
| `days_of_month_json`  | Json         | yes      | Array of day-of-month numbers (1-31, or 32 meaning "last day of month") for the monthly-by-day rule.                                                 |
| `days_of_week_json`   | Json         | yes      | Array of `{ dayNum: 0-6, times: string[] }`; `times` are `HH:mm` or `HH:mm:ss` local to `timezone`.                                                  |
| `start_date`          | TimestampUTC | no       | Optional recurrence anchor; becomes the primary anchor when present.                                                                                 |
| `timezone`            | text         | yes      | IANA timezone (validated against `Intl.DateTimeFormat`); defaults from the browser at creation.                                                      |
| `next_status_key`     | text         | no       | Project status key the duplicate mission lands in on regeneration. Null (or a since-deleted key) falls back to the mission project's default status. |
| `created_at`          | TimestampUTC | yes      |                                                                                                                                                      |
| `updated_at`          | TimestampUTC | yes      |                                                                                                                                                      |
| `revision`            | integer      | yes      |                                                                                                                                                      |

Indexes:

- Unique `(workspace_id, id)` — supports the org-scoped composite FK from `missions.schedule_id` (Postgres only; see the `missions.schedule_id` note).
- `(workspace_id, next_status_key)`.

Validation (`periodType`/`periodInterval`/`timezone`/day-of-week-and-month shape rules) happens in the SchedulingEngine's zod schema (`automations/src/scheduling-engine/helpers/scheduleSchema.ts`), not as DB-level CHECK constraints beyond the closed `period_type` enum and `period_interval >= 1`. When a scheduled mission reaches a `complete`-type status (see `project_statuses.type` controlled vocabulary; `cancelled` is explicitly excluded), the REST layer spawns a duplicate mission carrying `schedule_id` forward and computes its `due_datetime` from the schedule.

### `objectives`

One ordered agent pass inside a mission.

| Column                         | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      | Stable objective ID.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `project_id`                   | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `mission_id`                   | Id           | yes      | FK to `missions`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `position`                     | integer      | yes      | Ordered within mission.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `title`                        | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `instruction_text`             | text         | no       | Agent-facing objective text. May be null or empty while an objective is an inline-authored `draft` (including clearing it back to blank after authoring); automatic selection skips blank drafts; submitted and later objectives require non-empty text at the service/API boundary.                                                                                                                                                                                  |
| `state`                        | text         | yes      | `draft`, `submitted`, `launching`, `executing`, `pending_delivery`, `complete`.                                                                                                                                                                                                                                                                                                                                                             |
| `assigned_agent`               | text         | no       | Connector/agent identifier.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `model`                        | text         | no       | Model identifier.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `reasoning_effort`             | text         | no       | Agent-specific effort/thinking value.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `agent_flags_json`             | Json         | yes      | Launch passthrough flags.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `launch_config_json`           | Json         | no       | Per-objective override for target/user launch config; null means inherit at claim time.                                                                                                                                                                                                                                                                                                                                                     |
| `resource_key`                 | text         | no       | Logical project resource this objective runs in. Null means inherit the primary project resource for the claiming target. Non-null values resolve to a concrete `project_resources` row at execution-request creation or claim time.                                                                                                                                                                                                        |
| `display_key`                  | text         | yes      | Stable Crockford Base32 key (lowercase alphabet `0123456789abcdefghjkmnpqrstvwxyz`, typically 4 characters; 5 on collision exhaustion). Unique among non-deleted rows of the same mission (`idx_objectives_mission_display_key`). Public id is computed at read time as `{missions.display_id}.{display_key}` (e.g. `coo:756.k7xm`) and is never persisted as a second column. Does not encode `position`. Soft-deleted keys may be reused. |
| `auto_advance`                 | Bool         | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `approval_reason`              | text         | no       | Historical approval reason retained for schema compatibility.                                                                                                                                                                                                                                                                                                                                                                                      |
| `auto_advanced_at`             | TimestampUTC | no       | Historical launch timestamp retained for schema compatibility.                                                                                                                                                                                                                                                                                                                                                                                             |
| `launched_at`                  | TimestampUTC | no       | When the objective first entered `launching`. First-wins (`COALESCE`): a re-launch never rewrites it.                                                                                                                                                                                                                                                                                                                                       |
| `started_at`                   | TimestampUTC | no       | When the objective first entered `executing`. First-wins: a post-delivery re-attach keeps the original.                                                                                                                                                                                                                                                                                                                                     |
| `completed_at`                 | TimestampUTC | no       | Set when state enters `complete`; cleared if reopened.                                                                                                                                                                                                                                                                                                                                                                                      |
| `reopened_at`                  | TimestampUTC | no       | Last-wins run boundary. Stamped when an objective in `executing`, `pending_delivery`, or `complete` is set back to `draft`; rows of its deliveries, terminal sessions, and file changes at or after this moment belong to the latest run. Not stamped by a post-delivery re-attach or a `launching → draft` reset. A reopen moves the objective to the head of the draft queue. Null until the first reopen. Setting an objective back to draft deletes nothing.                                              |
| `execution_metadata_json`      | Json         | yes      | Runtime details, no secrets.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `branch`                       | text         | no       | Git branch this objective actually ran on, recorded by the runner at branch-prepared time; null until the objective is launched with a prepared branch.                                                                                                                                                                                                                                                                                     |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`. For an agent-authored objective this is the human behind the authenticating token.                                                                                                                                                                                                                                                                                                                                 |
| `created_by_kind`              | text         | yes      | Class of actor that authored the row: `human`, `agent`, or `automation` (closed vocabulary, enforced by CHECK). Defaults to `human`. Resolved independently of the mission's own value — a human mission gets agent objectives and vice versa.                                                                                                                                                                                              |
| `created_by_agent`             | text         | no       | Connector/agent identifier that authored the row (open vocabulary, e.g. `claude-code`). Distinct from `assigned_agent`, which names the agent that will _run_ the objective. Null for human and automation authorship.                                                                                                                                                                                                                      |
| `created_by_session_id`        | Id           | no       | Agent session the creating call ran inside. A **deliberate soft reference** to `agent_sessions.id` with **no foreign key**, so a dangling provenance pointer can never block a delete; resolve with a `LEFT JOIN` and tolerate a miss.                                                                                                                                                                                                      |
| `title_source`                 | text         | no       | Owner of `title` (ADR 0057): `generated` (system-owned; automation may replace it), `agent`, or `user` (authored; never replaced automatically). Null means provenance is not known (every row created before the column) and is treated as owned. Clearing a title sets `generated`. |
| `title_generation`             | integer      | yes      | Default 0. Ownership token for generated titles: increments on every title edit and every instruction change, so a title generated for an earlier token never publishes. |
| `title_status`                 | text         | no       | `pending` while a model-written title is wanted for `title_generation` (system-owned title, instructions longer than 100 characters; ADR 0058); `failed` when generation failed and the local title stays; null otherwise, including when no provider is configured. |
| `summary`                      | text         | no       | Human-facing summary of the instructions (presentation only, at most 4000 characters; one to three prose paragraphs when generated). Never part of the launch payload or of any execution context. Null shows the instructions instead. |
| `summary_source`           | text         | no       | `generated`, `agent` or `user`; null exactly when `summary` is null. |
| `summary_instruction_hash` | text         | no       | SHA-256 hex of the trimmed instruction text the summary was written from. A summary whose hash differs from the current instructions is stale. |
| `summary_author_workspace_user_id` | Id   | no       | Workspace member who wrote an authored summary (for an agent, the person behind the token). Soft reference with no foreign key, like `created_by_session_id`; null for generated text. |
| `summary_author_agent`     | text         | no       | Connector/agent identifier for an agent-authored summary (open vocabulary). |
| `summary_updated_at`       | TimestampUTC | no       | Last change to the summary text, source or removal state. Presentation writes do not move `updated_at`, which orders activity. |
| `summary_revision`         | integer      | yes      | Default 0. Optimistic-concurrency token for summary edits; increments whenever the text, source or removal state changes. |
| `summary_suppressed`       | Bool         | yes      | Default `false`. Set by Remove. While true no summary is generated or accepted from an agent; instruction edits, catch-up, reorder, reopen and retries leave it set. Only a person's explicit Summarize or Regenerate clears it. |
| `summary_generation`       | integer      | yes      | Default 0. Ownership token for generated summaries: increments on every instruction change, authored edit, removal and new request. A result publishes only for the current token and instruction hash. |
| `summary_status`           | text         | no       | `pending` (durable intent: a summary is wanted for `summary_generation`) or `failed`; null when nothing is outstanding. |
| `summary_request_kind`     | text         | no       | `automatic` (authorship/staleness policy) or `explicit` (Summarize, Regenerate, Retry); set while `summary_status` is not null. |
| `summary_failure_code`     | text         | no       | Stable failure code when `summary_status = 'failed'`: `provider_unavailable` (no provider configured), `provider_error` (the last retry failed), `invalid_output` (no schema-valid result), `unfaithful_output` (the result failed the fidelity checks, or the instructions exceed the bounded model input). Raw provider messages are never stored. |
| `instruction_author_kind`      | text         | no       | Class of actor that wrote the *current* instruction text: `human`, `agent` or `automation` (same closed vocabulary as `created_by_kind`). Updated by every instruction write; null for blank instructions and when not known. Unlike `created_by_kind`, it follows edits. |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `revision`                     | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Indexes:

- Unique active `(mission_id, position)`.
- Unique active `(mission_id, display_key)` (`idx_objectives_mission_display_key`).
- Live `(workspace_id, created_at, id)` (`idx_objectives_transcript_created`, migration `20261021090000_objective_transcript_index`) supports bounded Compose history walks on both editions.
- `(project_id, state, updated_at)`.
- `(mission_id, state, position)`.
- `(workspace_id, state, updated_at)` (`idx_objectives_workspace_state_updated`, migration `20261121100000_activity_feed_indexes`) supports the activity feed's live-run read across workspaces.

Services should set `completed_at` when an objective enters `complete`, and `reopened_at` when an objective that has already executed is set back to `draft`. A null `launch_config_json` means the runner should inherit resource-source, execution-target, or workspace launch defaults; a non-null object means the objective intentionally overrides those defaults, even when the override contains empty flags or no pre-command. Overrides are keyed by execution-target id and agent; `*` is the target key for an explicit override captured before a specific target is selected.

Services validate non-null `resource_key` values at submit/launch boundaries
against the mission project. The column intentionally does not FK to
`project_resources.id`: resource rows are target-specific, while objective
bindings must remain portable across execution targets.

#### Objective brief state (ADR 0057)

Title and summary are presentation for people; `instruction_text` remains
the only text an executing agent receives. The rules below are implemented once
in the core service (`packages/core/service/objective-brief.ts`) and apply to
every surface (REST, protocol, hosted MCP, automation).

- **Authorship.** Every instruction write records the writer's class in
  `instruction_author_kind`. Protocol and hosted MCP writes are
  `agent` with or without an attached session; REST writes are `human`;
  Overlord-owned writes are `automation`. Creation provenance (`created_by_*`)
  is never rewritten.
- **Automatic summaries.** A write that leaves agent-written instructions of at
  least 280 trimmed characters with no summary and no suppression records
  `summary_status = 'pending'` with `summary_request_kind = 'automatic'`.
  Human and automation writes never request one; blank or shorter instructions
  never do.
- **Instruction change without an authored summary** (`summary_generation`
  always increments): suppressed → no request; `generated`/`agent` text →
  regenerate while eligible, otherwise clear it; `user` text → keep it (now
  stale); no text → request only under the automatic rule or while an explicit
  request is outstanding.
- **Authored summary values** on create/update writes: omitted leaves the
  summary alone; `null` or blank text is Remove; other text is stored with
  source `user` (person) or `agent`. While suppressed, agent text is not stored
  and the write returns a `summary_suppressed` warning; a person's text is
  stored and suppression stays set.
- **Remove** clears the text, sets `summary_suppressed` and cancels any
  outstanding request. **Summarize/Regenerate** by a person clears suppression
  and records an explicit pending request; an agent request while suppressed is
  refused with `summary_suppressed`. **Retry** re-requests only a `failed`
  generation. A request that is already pending is deduplicated.
- **Publication.** A generated summary publishes only when the row is live,
  not suppressed, `summary_status = 'pending'`, and both
  `summary_generation` and the instruction hash equal the values the
  generator read. A generated title publishes only while
  `title_source = 'generated'` and `title_generation` matches. Reorder, launch
  and reopen never invalidate a result; deleted objectives accept none.
- **Lifecycle independence.** Summary edits are allowed in every objective
  state, including after launch and completion. They never change
  `instruction_text`, `state`, lifecycle timestamps, Run Queue membership,
  execution evidence or `updated_at`; they increment `revision` and append one
  `entity_changes` row whose changed fields include `summary`.
  Instruction-edit restrictions are unchanged.
- **Catch-up** selects only live `draft`/`submitted` rows with
  `instruction_author_kind = 'agent'`, eligible length, no summary, no
  outstanding or failed request and no suppression; unknown authorship never
  qualifies.
- **Worker (ADR 0058).** Every write that leaves `title_status` or
  `summary_status` pending enqueues `overlord.objective.brief.compose.v1`
  in the same transaction. Titles: a system-owned title whose instructions are
  longer than 100 characters is requested as `title_status = 'pending'`;
  shorter instructions get the local title in the same statement (create,
  instruction edit, clearing an authored title). The worker makes one provider
  call for the fields still wanted, publishes each under its own guard above,
  re-reads the row and tries again while its result is stale, and records
  `title_status = 'failed'` or a `summary_failure_code` when no valid
  result exists. Without a provider the local title stays (`title_status`
  null) and the summary records `provider_unavailable`. A bounded sweep
  marks catch-up rows and re-enqueues pending rows that have no queued or
  running job. Generated text moves `revision` and appends one
  `entity_changes` row; it never moves `updated_at`.
- **Generated summary shape.** One to three plain-prose paragraphs: the
  goal sentence opens the first paragraph, each `Decision needed:` sentence
  follows it, and the done-when sentence closes the last paragraph; when the
  instructions state no completion test, the closing sentence is "The
  instructions do not say how to confirm that the work is complete." Generated
  text contains no headings, lists, HTML, control or bidirectional
  characters, and every identifier-like token in it appears verbatim in the
  instructions. 120 words is a target, not a limit.

- **Surfaces (ADR 0059).** `ObjectiveDto` projects these columns for people
  (`titleSource`, `titleStatus`, `summary`, `summarySource`,
  `summaryStale`, `summaryStatus`, `summaryFailureCode`,
  `summarySuppressed`, `summaryEligible`, `summaryRevision`,
  `summaryUpdatedAt`, `summaryAuthorWorkspaceUserId`,
  `summaryAuthorAgent`); `ObjectiveSummary` and launch prompts never do.
  REST writers are people and may edit, remove and request summaries in every
  state. Protocol and hosted-MCP writers are agents: summary writes and
  summary requests only on `draft` objectives, never clearing suppression.

- **Instructions/summary swap guard (ADR 0083).** Every create (REST,
  protocol, hosted MCP) and every agent summary write compares the summary
  with the instructions the row will have. The guard is advisory: both texts
  are always stored as written. A summary at least 3 times as long as the
  instructions and at least 400 characters ("look swapped"), or more than 1.5
  times as long (and at least 240 characters) or with Markdown headings, two or
  more numbered steps or a `Done when:` label while the instructions are
  shorter than 400 characters ("may be swapped"), makes the protocol or MCP
  response carry an `objective_fields_swapped` warning. REST returns no
  warning; a person's REST `PATCH` is not checked.

The migration `20261114180000_objective_brief_state` adds these columns to both
dialects, named `description*` at the time; `20261120090000_objective_summary_rename`
renames them to `summary*` (ADR 0083) with no data, default or constraint
change. Existing rows keep `title_source` null and no summary;
`instruction_author_kind` is backfilled from `created_by_kind` only for live
rows with non-blank instructions whose change feed records no instruction edit.

### `project_tags`

Per-project tag definition. Tags are authored in project settings and assigned to missions via `mission_tags`.

| Column         | Type         | Required | Notes                                                                         |
| -------------- | ------------ | -------- | ----------------------------------------------------------------------------- |
| `id`           | Id           | yes      | Stable tag ID.                                                                |
| `workspace_id` | Id           | yes      | FK to `workspaces`.                                                           |
| `project_id`   | Id           | yes      | FK to `projects`.                                                             |
| `label`        | text         | yes      | Human-readable tag label; unique per project among non-deleted rows.          |
| `color`        | text         | no       | Optional display color (e.g. hex).                                            |
| `active`       | Bool         | yes      | Inactive tags are hidden from the mission-create picker but kept for history. |
| `created_at`   | TimestampUTC | yes      |                                                                               |
| `updated_at`   | TimestampUTC | yes      |                                                                               |
| `deleted_at`   | TimestampUTC | no       | Tombstone.                                                                    |
| `revision`     | integer      | yes      |                                                                               |

Indexes:

- Unique active `(project_id, label)`.
- Unique `(project_id, id)` — composite FK target for `mission_tags`-style joins.
- `(project_id, active)`.

### `mission_tags`

Assignment of a `project_tags` definition to a mission. The composite primary key makes an assignment idempotent.

| Column       | Type         | Required | Notes                                      |
| ------------ | ------------ | -------- | ------------------------------------------ |
| `mission_id` | Id           | yes      | FK to `missions`; `ON DELETE CASCADE`.     |
| `tag_id`     | Id           | yes      | FK to `project_tags`; `ON DELETE CASCADE`. |
| `created_at` | TimestampUTC | yes      |                                            |

Indexes:

- Primary key `(mission_id, tag_id)`.
- `(tag_id)` — reverse lookup of missions carrying a tag.

A mission and its tags must belong to the same project; the service layer validates `tag_id` against the mission's `project_id` before inserting.

### Retired personal mission ordering

Migration `20261008100000_remove_my_mission_positions` drops the former
`my_mission_positions` table in both editions following removal of My Missions.
Only personal aggregate-board order is discarded; project `board_position`,
missions, assignments and status history are preserved. Historical migration
runtime retains the old table handling for upgrades through earlier schemas.

### `agent_sessions`

Live or historical attachment between an agent and one objective.

| Column                         | Type         | Required | Notes                                               |
| ------------------------------ | ------------ | -------- | --------------------------------------------------- |
| `id`                           | Id           | yes      | Stable session ID.                                  |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                 |
| `project_id`                   | Id           | yes      | FK to `projects`.                                   |
| `mission_id`                   | Id           | yes      | FK to `missions`.                                   |
| `objective_id`                 | Id           | yes      | FK to `objectives`.                                 |
| `session_key_prefix`           | text         | yes      | Non-secret display/lookup prefix.                   |
| `execution_request_id` | Id | no | Indexed coordination association, retained after replacement (ADR 0175). |
| `session_key_hash`             | SecretHash   | yes      | Hash raw session key.                               |
| `agent_identifier`             | text         | yes      | `codex`, `claude`, etc.                             |
| `model_identifier`             | text         | no       |                                                     |
| `connection_method`            | text         | yes      | `cli`, `mcp`, `api`, `connector`, `runner`, etc.    |
| `external_session_id`          | text         | no       | Native harness session/resume ID when available.    |
| `phase`                        | text         | yes      | Protocol phase.                                     |
| `delivery_state`               | text         | yes      | `not_delivered`, `delivered`, `pending_redelivery`. |
| `started_at`                   | TimestampUTC | yes      |                                                     |
| `last_heartbeat_at`            | TimestampUTC | no       | Heartbeats do not need mission events.              |
| `ended_at`                     | TimestampUTC | no       |                                                     |
| `metadata_json`                | Json         | yes      | No secrets.                                         |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                            |
| `created_at`                   | TimestampUTC | yes      |                                                     |
| `updated_at`                   | TimestampUTC | yes      |                                                     |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                          |
| `revision`                     | integer      | yes      |                                                     |

Indexes:

- Unique `(workspace_id, session_key_prefix)`.
- `(objective_id, started_at)`.
- `(mission_id, started_at)`.
- `(external_session_id)` where present.

### `agent_session_conversation_links`

Private captured conversation references (ADR 0122). The session supplies the
current project, mission and objective. The owner and launch target are fixed
at capture. No existing sessions are backfilled.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | Id | yes | Opaque reference identifier. |
| `workspace_id`, `session_id` | Id | yes | Composite FK to the same-workspace `agent_sessions` row, cascade on hard deletion. |
| `owner_workspace_user_id` | Id | yes | FK to the attaching member, cascade on hard deletion. |
| `execution_target_id` | Id | yes | FK to the verified local launch target, cascade on hard deletion. |
| `kind` | text | yes | Currently `codex_local_thread`, with provider `codex`. |
| `url` | text | yes | Private canonical Codex desktop route. |
| `captured_at` | TimestampUTC | yes | Time of the first accepted write. |

The service validates the full scope and URL before insertion. Unique
`(session_id, kind)` admits one root per session. An identical retry returns the
original ID, while a changed replay conflicts. Ended sessions retain their
references. Deleted sessions, objectives, missions, members and targets are
excluded from the projection. The owner lookup index covers workspace, member
and session. The table is private to the core service and its authorized REST
projection.

## Activity, Context, Attachments, And Review Records

### `mission_events`

Append-only mission timeline. Heartbeats should update `agent_sessions.last_heartbeat_at` and should not normally create rows here.

| Column                    | Type         | Required | Notes                                                                                                                                                                        |
| ------------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                                                                                                                              |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                                                                                          |
| `project_id`              | Id           | yes      | FK to `projects`.                                                                                                                                                            |
| `mission_id`              | Id           | yes      | FK to `missions`.                                                                                                                                                            |
| `objective_id`            | Id           | no       | FK to `objectives`.                                                                                                                                                          |
| `session_id`              | Id           | no       | FK to `agent_sessions`.                                                                                                                                                      |
| `type`                    | text         | yes      | `update`, `user_follow_up`, `alert`, `discussion_summary`, `decision`, `ask`, `answer`, `permission_request`, `delivery`, `execution_requested`, `awaiting_approval`, `status_change`. |
| `phase`                   | text         | no       | Protocol phase if applicable.                                                                                                                                                |
| `summary`                 | text         | yes      | Human-readable timeline entry.                                                                                                                                               |
| `payload_json`            | Json         | yes      | Structured details.                                                                                                                                                          |
| `external_url`            | text         | no       | Optional external link.                                                                                                                                                      |
| `source`                  | text         | yes      | `cli`, `api`, `hook`, `runner`, `web`, etc.                                                                                                                                  |
| `actor_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                                                     |
| `actor_token_id`          | Id           | no       | FK to `user_tokens`.                                                                                                                                                         |
| `idempotency_key`         | text         | no       | Prevent duplicate hook/API events.                                                                                                                                           |
| `created_at`              | TimestampUTC | yes      | Event time.                                                                                                                                                                  |

New `execution_requested` events from direct or agent-mediated objective launches
record an optional `launchAttribution` object in `payload_json`. The mission
events REST read and the Protocol `load-context` history project it when present. Its `channel` and `actorKind` are
independent of `source`, the authenticated workspace user, and the assigned
executor:

| Launch surface | `source` | `channel` | `actorKind` |
| --- | --- | --- | --- |
| Direct web launch | `webapp` | `webapp` | `human` |
| Ordinary CLI queued launch | `webapp` | `cli` | `human` |
| CLI Protocol single or batch launch | `protocol` | `cli` | `agent` |
| Hosted or local MCP single or batch launch with validated initiator | `protocol` | `mcp` | `agent` |
| Hosted or local MCP single or batch launch without validated initiator | `protocol` | `mcp` | `unknown` |

A validated initiator is a coordinator authenticated by a supplied key, or a
live session authenticated by a supplied session key and owned by the caller
in the launch mission and workspace. Store only the applicable non-secret
`coordinatorId` and `initiatingSessionId`. Opening a coordinator automatically
does not authenticate its key for that launch. Invalid coordinator keys retain
their existing rejection. Session context that cannot be validated contributes
no attribution. The attribution convention grants no permissions and has no
effect on dispatch. Historical events omit the object and are neither inferred
nor backfilled. See [ADR 0194](../decisions/0194-launch-event-attribution.md).

Indexes:

- `(mission_id, created_at)`.
- `(objective_id, created_at)`.
- `(workspace_id, type, created_at)` (`idx_mission_events_workspace_type_created`, migration `20261121100000_activity_feed_indexes`) supports the activity feed's recent-`ask` read across workspaces.
- Unique `(workspace_id, source, idempotency_key)` where `idempotency_key` is present.

When a protocol write omits `objective_id`, services should resolve it to the active executing objective for the mission, then the most recently completed objective. Postgres adapters may implement the same behavior with triggers, but service behavior is the portable contract.

### `shared_context_entries`

Durable mission memory for stable facts.

| Column                         | Type         | Required | Notes                                                                         |
| ------------------------------ | ------------ | -------- | ----------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                               |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                           |
| `mission_id`                   | Id           | yes      | FK to `missions`.                                                             |
| `objective_id`                 | Id           | no       | FK to `objectives` when a context entry was written for a specific objective. |
| `key`                          | text         | yes      | Example: `repo.testing`.                                                      |
| `value_kind`                   | text         | yes      | `string` or `json`.                                                           |
| `value_text`                   | text         | no       | Required when `value_kind = string`.                                          |
| `value_json`                   | Json         | no       | Required when `value_kind = json`.                                            |
| `created_by_session_id`        | Id           | no       | FK to `agent_sessions`.                                                       |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                      |
| `created_at`                   | TimestampUTC | yes      |                                                                               |
| `updated_at`                   | TimestampUTC | yes      |                                                                               |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                    |
| `revision`                     | integer      | yes      |                                                                               |

Indexes:

- Unique active `(mission_id, key)`.
- `(objective_id, updated_at)` where `objective_id` is present.
- `(mission_id, updated_at)`.
- Optional key substring/full-text index by adapter.

### `shared_context_tags`

| Column             | Type         | Required | Notes                           |
| ------------------ | ------------ | -------- | ------------------------------- |
| `id`               | Id           | yes      |                                 |
| `workspace_id`     | Id           | yes      | FK to `workspaces`.             |
| `context_entry_id` | Id           | yes      | FK to `shared_context_entries`. |
| `tag`              | text         | yes      |                                 |
| `created_at`       | TimestampUTC | yes      |                                 |

Indexes:

- Unique `(context_entry_id, tag)`.
- `(workspace_id, tag)`.

### `objective_attachments`

File metadata for explicit objective-scoped uploads/imports.

| Column                         | Type         | Required | Notes                                                     |
| ------------------------------ | ------------ | -------- | --------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                           |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                       |
| `mission_id`                   | Id           | yes      | FK to `missions`.                                         |
| `objective_id`                 | Id           | yes      | FK to `objectives`.                                       |
| `storage_backend`              | text         | yes      | `local_fs`, `s3`, `blob`, etc.                            |
| `storage_key`                  | text         | yes      | Backend key/path.                                         |
| `filename`                     | text         | yes      | Original/display filename.                                |
| `content_type`                 | text         | no       |                                                           |
| `size_bytes`                   | BigCount     | no       |                                                           |
| `checksum_sha256`              | text         | no       |                                                           |
| `upload_status`                | text         | yes      | `prepared`, `uploaded`, `available`, `failed`, `deleted`. |
| `metadata_json`                | Json         | yes      |                                                           |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                  |
| `created_at`                   | TimestampUTC | yes      |                                                           |
| `updated_at`                   | TimestampUTC | yes      |                                                           |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                |
| `revision`                     | integer      | yes      |                                                           |

Indexes:

- `(objective_id, created_at)`.
- `(mission_id, created_at)`.

### `storage_buckets`

Storage backend configuration for durable objects, scoped to either a workspace or an organization (never both). `bucket_key` is a stable Overlord logical storage location, not necessarily a physical provider bucket. Hosted deployments may map every logical location to one object-store bucket/container such as `overlord-storage`; object tables below store metadata and canonical backend keys only.

SQLite/local deployments may use `local_fs` buckets rooted on the local device. PostgreSQL/shared deployments should use a managed storage provider such as Supabase Storage, S3-compatible storage, or a Railway volume. Credentials must not be stored in this table; use deployment secrets and store only non-secret provider metadata.

The canonical provider object-key layout is:

- `user-images/<user-id>/<image-id>.<ext>` for user/profile images.
- `workspace-files/<workspace-id>/images/<image-id>.<ext>` for workspace images.
- `workspace-files/<workspace-id>/attachments/<attachment-id>.<ext>` for attachments.
- `organization-files/<organization-id>/images/<image-id>.<ext>` for organization logos.

`workspace-images`, `user-images`, and `attachments` are provisioned with one row per workspace (`backend/workspaces.ts`); `organization-images` is provisioned with one row per organization (onboarding and `backend/organizations.ts`) since an organization logo must outlive any single member workspace and so cannot live in a workspace's bucket. Local rows use the shared `database/.local/storage` root and hosted S3-compatible rows use `settings_json.bucketName` for the physical bucket (for example `overlord-storage`) plus an optional deployment `pathPrefix`. Isolation is expressed by the canonical `storage_key` and by RBAC/metadata lookup, not by exposing provider paths to clients.

| Column                         | Type         | Required | Notes                                                                                                         |
| ------------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                                                               |
| `workspace_id`                 | Id           | no       | FK to `workspaces`. Exactly one of `workspace_id`/`organization_id` is set.                                   |
| `organization_id`              | Id           | no       | FK to `organizations`. Exactly one of `workspace_id`/`organization_id` is set.                                |
| `bucket_key`                   | text         | yes      | Stable logical bucket key such as `workspace-images`, `user-images`, `attachments`, or `organization-images`. |
| `storage_backend`              | text         | yes      | `local_fs`, `supabase`, `s3`, `railway_volume`, or adapter-defined.                                           |
| `base_url`                     | text         | no       | Public or signed URL origin when the provider exposes one; no credentials.                                    |
| `local_path`                   | Path         | no       | Local filesystem root for `local_fs` / volume-style backends.                                                 |
| `settings_json`                | Json         | yes      | Non-secret provider settings such as region, bucket name, or path prefix.                                     |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                      |
| `created_at`                   | TimestampUTC | yes      |                                                                                                               |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                               |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                    |
| `revision`                     | integer      | yes      |                                                                                                               |

CHECK: exactly one of `workspace_id`/`organization_id` is non-null.

Indexes:

- Unique active `(workspace_id, bucket_key)` where `workspace_id IS NOT NULL`.
- Unique active `(organization_id, bucket_key)` where `organization_id IS NOT NULL`.
- `(workspace_id, storage_backend)`.

### `workspace_images`

Publicly readable image metadata owned by a workspace. Administrators, or equivalent custom RBAC policy, manage inserts, updates, and deletes.

| Column                         | Type         | Required | Notes                                                                                                                           |
| ------------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                                                                                 |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                             |
| `storage_bucket_id`            | Id           | yes      | FK to `storage_buckets`.                                                                                                        |
| `storage_key`                  | text         | yes      | Canonical backend key/path: `workspace-files/<workspace-id>/images/<image-id>.<ext>`, unique within the bucket for active rows. |
| `filename`                     | text         | yes      | Original/display filename.                                                                                                      |
| `content_type`                 | text         | yes      | Must be an image media type.                                                                                                    |
| `size_bytes`                   | BigCount     | no       |                                                                                                                                 |
| `checksum_sha256`              | text         | no       |                                                                                                                                 |
| `width_px`                     | integer      | no       |                                                                                                                                 |
| `height_px`                    | integer      | no       |                                                                                                                                 |
| `alt_text`                     | text         | no       | Human-facing accessibility text.                                                                                                |
| `public_url`                   | text         | no       | Cached public URL when the provider exposes one; no credentials.                                                                |
| `metadata_json`                | Json         | yes      |                                                                                                                                 |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                        |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                 |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                 |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                      |
| `revision`                     | integer      | yes      |                                                                                                                                 |

Indexes:

- Unique active `(storage_bucket_id, storage_key)`.
- `(workspace_id, created_at)`.

### `user_images`

Publicly readable image metadata associated with a user. The associated user, or equivalent custom RBAC policy, manages inserts, updates, and deletes.

| Column                         | Type         | Required | Notes                                                                                                           |
| ------------------------------ | ------------ | -------- | --------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                                                                 |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                             |
| `profile_id`                   | Id           | yes      | FK to `profiles`.                                                                                               |
| `storage_bucket_id`            | Id           | yes      | FK to `storage_buckets`.                                                                                        |
| `storage_key`                  | text         | yes      | Canonical backend key/path: `user-images/<user-id>/<image-id>.<ext>`, unique within the bucket for active rows. |
| `filename`                     | text         | yes      | Original/display filename.                                                                                      |
| `content_type`                 | text         | yes      | Must be an image media type.                                                                                    |
| `size_bytes`                   | BigCount     | no       |                                                                                                                 |
| `checksum_sha256`              | text         | no       |                                                                                                                 |
| `width_px`                     | integer      | no       |                                                                                                                 |
| `height_px`                    | integer      | no       |                                                                                                                 |
| `alt_text`                     | text         | no       | Human-facing accessibility text.                                                                                |
| `public_url`                   | text         | no       | Cached public URL when the provider exposes one; no credentials.                                                |
| `metadata_json`                | Json         | yes      |                                                                                                                 |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                        |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                 |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                 |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                      |
| `revision`                     | integer      | yes      |                                                                                                                 |

Indexes:

- Unique active `(storage_bucket_id, storage_key)`.
- `(workspace_id, profile_id, created_at)`.

### `attachments`

Workspace attachment metadata for files that are not limited to a single objective. Workspace members, or equivalent custom RBAC policy, may create, read, update, and delete attachments.

| Column                         | Type         | Required | Notes                                                                                                                                     |
| ------------------------------ | ------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                                                                                           |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                       |
| `project_id`                   | Id           | no       | FK to `projects` for project-scoped attachments.                                                                                          |
| `mission_id`                   | Id           | no       | FK to `missions` for mission-scoped attachments.                                                                                          |
| `objective_id`                 | Id           | no       | FK to `objectives` for objective-scoped attachments.                                                                                      |
| `inbox_item_id`                | Id           | no       | FK to `inbox_items`, `ON DELETE SET NULL`. Set only while the file belongs to an unpromoted Inbox capture (project, mission, and objective null). |
| `storage_bucket_id`            | Id           | yes      | FK to `storage_buckets`.                                                                                                                  |
| `storage_key`                  | text         | yes      | Canonical backend key/path: `workspace-files/<workspace-id>/attachments/<attachment-id>.<ext>`, unique within the bucket for active rows. |
| `filename`                     | text         | yes      | Original/display filename.                                                                                                                |
| `content_type`                 | text         | no       |                                                                                                                                           |
| `size_bytes`                   | BigCount     | no       |                                                                                                                                           |
| `checksum_sha256`              | text         | no       |                                                                                                                                           |
| `upload_status`                | text         | yes      | `prepared`, `uploaded`, `available`, `failed`, `deleted`.                                                                                 |
| `metadata_json`                | Json         | yes      |                                                                                                                                           |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                  |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                           |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                           |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                |
| `revision`                     | integer      | yes      |                                                                                                                                           |

Indexes:

- Unique active `(storage_bucket_id, storage_key)`.
- `(workspace_id, created_at)`.
- `(project_id, created_at)` where `project_id` is present.
- `(mission_id, created_at)` where `mission_id` is present.
- `(objective_id, created_at)` where `objective_id` is present.
- `(inbox_item_id, created_at)` where `inbox_item_id` is present.

Inbox attachments are stored in the owner's storage workspace (the workspace of the item's earlier attachments, else the request's active workspace, else the owner's oldest membership granting `attachment:create`; `409` when the owner belongs to no workspace), keep NOT NULL `workspace_id`/`storage_bucket_id`, and are authorized by `inbox_items.profile_id`, not by workspace membership alone; workspace-scoped attachment services ignore rows with `inbox_item_id`. Promotion re-points them to the created mission's first objective (copying bytes to the destination workspace's bucket when it differs) and clears `inbox_item_id`; deleting the item tombstones them first. Inbox-stage writes emit no `entity_changes`.

Storage object deletes are soft deletes. Services should enqueue provider cleanup through `outbox_messages` after the metadata tombstone commits.

### `deliveries`

Final or follow-up delivery review boundary.

| Column                           | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                             | Id           | yes      |                                                                                                                                                                                                                                                                                                                                                            |
| `workspace_id`                   | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                        |
| `project_id`                     | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                                                                          |
| `mission_id`                     | Id           | yes      | FK to `missions`.                                                                                                                                                                                                                                                                                                                                          |
| `objective_id`                   | Id           | yes      | FK to `objectives`.                                                                                                                                                                                                                                                                                                                                        |
| `session_id`                     | Id           | no       | FK to `agent_sessions`; null for `record-work` deliveries created without an attached session.                                                                                                                                                                                                                                                             |
| `summary`                        | text         | yes      | Narrative delivery summary.                                                                                                                                                                                                                                                                                                                                |
| `verification_summary`           | text         | no       | Tests/checks run.                                                                                                                                                                                                                                                                                                                                          |
| `follow_up_notes`                | text         | no       | Known remaining work.                                                                                                                                                                                                                                                                                                                                      |
| `payload_json`                   | Json         | yes      | Structured delivery payload. Versioned `deliveryReport` stores normalized evidence and deterministic presentation; `summary` remains immutable agent-authored source text. Raw payload JSON is never a REST response; `GET /api/missions/:id/deliveries` returns a `MissionDeliveriesDto` page of normalized `DeliveryDto` items and synthesizes a deterministic V1 report for legacy records. |
| `delivered_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                                                                                                                                                                                                                                   |
| `delivered_at`                   | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                            |
| `created_at`                     | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                            |
| `updated_at`                     | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                            |
| `deleted_at`                     | TimestampUTC | no       | Tombstone, rarely used.                                                                                                                                                                                                                                                                                                                                    |
| `revision`                       | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                            |

Indexes:

- `(mission_id, delivered_at)`.
- `(objective_id, delivered_at)`.
- `(session_id)`.
- `(workspace_id, delivered_at)` (`idx_deliveries_workspace_delivered`, migration `20261121100000_activity_feed_indexes`) supports the activity feed's delivered-window and older-delivery reads.

Delivery-report item provenance (`source`) is `agent` or `deterministic_rule`;
`TradeoffMadeV1.source` is only `agent`, and composed tradeoffs may cite only agent
tradeoff ids. The
version-165 migration `20261024130000_delivery_reports_retire_change_rationale`
removed persisted presentation items whose provenance was the retired
`change_rationale` value, keeping every other item in stored order. Legacy
top-level payload keys such as `changeRationales` remain as inert, never-read
history.

### `delivery_finalizations`

Durable, immutable acceptance receipt of one protocol finalization (ADR 0075): a session
`deliver` or a sessionless `record-work`. Inserted in the same transaction as its
delivery; never updated (an update trigger rejects it on both editions) and kept as long as
the delivery. Historical deliveries have no receipt and are not backfilled.

| Column                    | Type         | Required | Notes                                                                                                                                         |
| ------------------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                                                                                               |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                                                           |
| `project_id`              | Id           | yes      | FK to `projects`, cascade.                                                                                                                    |
| `mission_id`              | Id           | yes      | FK to `missions`, cascade.                                                                                                                    |
| `objective_id`            | Id           | yes      | FK to `objectives`, cascade.                                                                                                                  |
| `delivery_id`             | Id           | yes      | FK to `deliveries`, cascade. Unique.                                                                                                          |
| `actor_workspace_user_id` | Id           | yes      | FK to `workspace_users`, cascade. The member who finalized; only that member can replay or read the receipt.                                  |
| `session_id`              | Id           | no       | FK to `agent_sessions`, cascade. Required for `deliver`, null for `record_work`. Unique when non-null: one finalization per session.          |
| `operation_kind`          | text         | yes      | Closed: `deliver`, `record_work`.                                                                                                             |
| `operation_id`            | text         | no       | Caller-retained operation id, 8-128 characters; null for clients that send none.                                                              |
| `request_digest`          | text         | yes      | `v1:` + SHA-256 hex of the canonical semantic request (sorted keys, array order kept); never secrets, diagnostics or derived presentation.    |
| `result_json`             | Json         | yes      | Object: the accepted protocol response, immutable.                                                                                            |
| `accepted_at`             | TimestampUTC | yes      | Equals the delivery's `delivered_at`.                                                                                                         |
| `created_at`              | TimestampUTC | yes      |                                                                                                                                               |

Indexes:

- Unique `(workspace_id, actor_workspace_user_id, operation_kind, operation_id)` where `operation_id` is not null.
- Unique `(session_id)` where `session_id` is not null.
- Unique `(delivery_id)`.
- `(mission_id, accepted_at)`.

Rules: a same-scope retry with the same operation id and digest returns `result_json`
without writes; a different digest is 409 `delivery_operation_conflict`. A session that
already delivered (receipt or historical `agent_sessions.delivery_state = 'delivered'`)
answers 409 `delivery_already_accepted`. Concurrent record-work with one operation id
serializes on the operation index and the losing transaction rolls back its whole mission
creation. Required follow-on jobs (`worker_jobs`, `notifications`, `outbox_messages`,
`mission_events`) are written in the same transaction.

### `delivery_report_drafts`

Provisional delivery-report evidence of one protocol session (ADR 0078), written through
`update` `reportDraft` batches and sealed by that session's accepted `deliver`. A draft
creates no `mission_items`, no human obligation, no seen-state change and no lifecycle
meaning. Its state is derived: `sealed` when `sealed_at` is set, `open` while the session
is live, `abandoned` once the session ended unsealed.

| Column                    | Type         | Required | Notes                                                                                                             |
| ------------------------- | ------------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                                                                   |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                               |
| `project_id`              | Id           | yes      | FK to `projects`, cascade.                                                                                        |
| `mission_id`              | Id           | yes      | FK to `missions`, cascade.                                                                                        |
| `objective_id`            | Id           | yes      | FK to `objectives`, cascade.                                                                                      |
| `session_id`              | Id           | yes      | FK to `agent_sessions`, cascade. Unique: one draft per session.                                                   |
| `owner_workspace_user_id` | Id           | yes      | FK to `workspace_users`, cascade. Only this member writes the draft.                                              |
| `revision`                | Int          | yes      | >= 1. The CAS revision agents send as `expectedRevision`; +1 per accepted batch, final operation set and seal.     |
| `batch_count`             | Int          | yes      | 0..1000 accepted update batches retained.                                                                         |
| `entry_count`             | Int          | yes      | 0..1000 distinct entry ids, withdrawn ones included.                                                              |
| `sealed_at`               | TimestampUTC | no       | Set once by the accepted delivery.                                                                                |
| `sealed_delivery_id`      | Id           | no       | FK to `deliveries`, set null if that row is hard-deleted. Requires `sealed_at`.                                   |
| `created_at`              | TimestampUTC | yes      |                                                                                                                   |
| `updated_at`              | TimestampUTC | yes      |                                                                                                                   |

Indexes: unique `(session_id)`; `(objective_id, updated_at)`; `(sealed_delivery_id)` where
set. An update trigger rejects every change to a sealed row except the foreign-key action
that clears `sealed_delivery_id`.

### `delivery_report_draft_entries`

One observation of a draft, identified by the agent's stable `entry_id`.

| Column                   | Type         | Required | Notes                                                                                                                     |
| ------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | Id           | yes      |                                                                                                                           |
| `draft_id`               | Id           | yes      | FK to `delivery_report_drafts`, cascade.                                                                                  |
| `workspace_id`           | Id           | yes      | FK to `workspaces`.                                                                                                       |
| `entry_id`               | text         | yes      | Client id, 1-100 characters. Unique per draft. Not a `mission_items.id` or delivery-local item id.                         |
| `kind`                   | text         | yes      | Closed: `human_action`, `tradeoff`, `known_risk`, `deferred_work`, `assumption`. Never changes.                           |
| `content_json`           | Json         | yes      | Object, at most 8,000 characters: the kind's V1 input shape (`{ text }` for risks and assumptions), validated on write.   |
| `position`               | Int          | yes      | >= 0, assigned at first insert; the seal order.                                                                           |
| `withdrawn_at`           | TimestampUTC | no       | Set with `withdrawn_reason` (1-280 characters); withdrawn entries stay as audit data and leave the active count.          |
| `withdrawn_reason`       | text         | no       |                                                                                                                           |
| `source_event_id`        | Id           | no       | The update (or delivery) event of the last change; soft reference.                                                        |
| `imported_from_draft_id` | Id           | no       | With `imported_from_entry_id`: the abandoned draft entry this one was explicitly imported from; soft references.          |
| `imported_from_entry_id` | text         | no       |                                                                                                                           |
| `sealed_ref`             | text         | no       | The accepted V1 item the entry became at seal (`human-action-N`, `tradeoff-N`, deferred-work id, `knownRisks[i]`, `assumptions[i]`). |
| `revision`               | Int          | yes      | >= 1.                                                                                                                     |
| `created_at`             | TimestampUTC | yes      |                                                                                                                           |
| `updated_at`             | TimestampUTC | yes      |                                                                                                                           |

Indexes: unique `(draft_id, entry_id)`; `(draft_id, position)`. Insert and update triggers
reject any change once the draft is sealed. At most 12 active entries per kind per draft
(service-enforced).

### `delivery_report_draft_batches`

Immutable receipt of one accepted `update` draft batch, written atomically with its entry
changes and its attributable `update` event and retained for the draft's lifetime.

| Column            | Type         | Required | Notes                                                                                           |
| ----------------- | ------------ | -------- | ----------------------------------------------------------------------------------------------- |
| `id`              | Id           | yes      |                                                                                                 |
| `draft_id`        | Id           | yes      | FK to `delivery_report_drafts`, cascade.                                                        |
| `workspace_id`    | Id           | yes      | FK to `workspaces`.                                                                             |
| `operation_id`    | text         | yes      | Caller-retained batch id, 8-128 characters. Unique per draft.                                   |
| `request_digest`  | text         | yes      | `v1:` + SHA-256 of the canonical batch request (session, prose, payload, revision, operations). |
| `result_revision` | Int          | yes      | The draft revision this batch produced.                                                         |
| `event_id`        | Id           | yes      | The attributable `update` mission event; soft reference.                                        |
| `operation_count` | Int          | yes      | 1..50.                                                                                          |
| `accepted_at`     | TimestampUTC | yes      |                                                                                                 |
| `created_at`      | TimestampUTC | yes      |                                                                                                 |

Indexes: unique `(draft_id, operation_id)`. An update trigger rejects every change. Rules:
the same draft, operation id and digest replays `{ event_id, result_revision }` before the
revision check and without writes, also after sealing or session end; a different digest is
409 `report_draft_operation_conflict`. No more than 1,000 rows per draft are accepted and
none are pruned.

Every draft write and seal appends an `entity_changes` row with `entity_type =
'delivery_report_draft'`, `entity_id` the draft id and the mission and objective ids.

### `human_action_resolutions` (removed)

Replaced by `mission_items` in v173 (ADR 0060). The runtime step of
`20261115120000_mission_items` copies matching resolutions to suggestion rows before
`20261115160000_drop_mission_summary_item_storage` drops the table in both editions.
No application reader or writer uses this table.

### `mission_items`

The live working set of the risks, human actions and suggestions deliveries report
(coo:1260, contract v173, ADR 0060): one row per item, with a status. The delivery report stays
the immutable record of what the agent reported; this table records which items are still open
and who closed the others. It replaces `human_action_resolutions`. Not indexed in
`search_documents`.

| Column                          | Type         | Required | Notes |
| ------------------------------- | ------------ | -------- | ----- |
| `id`                            | Id           | yes      | Primary key. The reference clients and agents use for an item. |
| `workspace_id`                  | Id           | yes      | FK to `workspaces`; denormalized from the delivery. |
| `project_id`                    | Id           | yes      | FK to `projects`, cascade delete; denormalized from the delivery. |
| `mission_id`                    | Id           | yes      | FK to `missions`, cascade delete; denormalized from the delivery. |
| `objective_id`                  | Id           | yes      | FK to `objectives`, cascade delete; the reporting objective. |
| `delivery_id`                   | Id           | yes      | FK to `deliveries`, cascade delete; the reporting delivery. |
| `kind`                          | text         | yes      | Closed: `risk`, `human_action`, `suggestion`. |
| `item_ref`                      | text         | yes      | Stable identity inside the delivery, at most 200 characters. A suggestion reuses `DeferredWorkV1.id`. A risk is `risk-<digest>` of its normalised text (trimmed, whitespace collapsed, lower-cased); the delivery composer never rewrites risk text (presentation `knownRisks` is always the agent's `agentReport.knownRisks`), so composition keeps a risk's row and its status. A human action is `human_action-<digest>` of `[source, id, sourceRef, normalised agent wording]`, which the delivery composer preserves when it rephrases an action. Digests are the first 16 hex characters of SHA-256 over the JSON form. |
| `position`                      | integer      | yes      | Zero-based order inside the delivery's presentation list of that kind. |
| `text`                          | text         | yes      | Risk text, action sentence, or suggestion title, from the current presentation. |
| `detail_json`                   | Json         | yes      | Object of kind-specific fields. Suggestion: `change`, `location`, `doneWhen`. Human action: `actionId` (the delivery-local `HumanActionV1.id`), `category`, `source`, and when present `reason`, `blocking`, `command`, `verify`, `link`, `sourceRef`. Risk: `{}`. |
| `status`                        | text         | yes      | Closed: `open`, `done`, `dismissed`, `superseded`. Default `open`. |
| `status_reason`                 | text         | no       | At most 280 characters; only on `done` or `dismissed`; required when an agent closed the item. Shown to people. |
| `resolved_by_kind`              | text         | no       | Closed: `person`, `agent`. Set exactly when `status` is `done` or `dismissed`. |
| `resolved_by_workspace_user_id` | Id           | no       | FK to `workspace_users`, set null on delete. The person who closed the item. |
| `resolved_by_objective_id`      | Id           | no       | FK to `objectives`, set null on delete. The objective whose agent session closed the item. |
| `resolved_by_delivery_id`       | Id           | no       | FK to `deliveries`, set null on delete. The delivery that closed the item; null for standalone agent closure. |
| `outcome`                       | text         | no       | Closed: `mission_created`, `objective_added`. Promotion of a suggestion, only with `status = 'done'`. |
| `outcome_ref`                   | text         | no       | Display id of the mission or objective the promotion created; only with `outcome`. |
| `resolved_at`                   | TimestampUTC | no       | Set exactly when `status` is `done` or `dismissed`. |
| `reported_at`                   | TimestampUTC | yes      | The reporting delivery's `delivered_at`. |
| `created_at`                    | TimestampUTC | yes      | |
| `updated_at`                    | TimestampUTC | yes      | |
| `revision`                      | integer      | yes      | Increments on every update. |

Indexes:

- Unique `(delivery_id, kind, item_ref)`.
- `(mission_id, status, kind)`: the summary panel and the attach baseline.
- `(project_id, status, kind)`: project-wide reads.
- `(objective_id, status)`: the supersede rules.

Lifecycle (the core item service in `packages/core/service/mission-items.ts` is the only
writer; row derivation, the insert statement and the supersede predicates are shared with the
migration backfill from `@overlord/database`):

- **Write.** A delivery (`deliverSession`, `recordWork`) inserts its items as `open` rows from
  its immediate presentation, in the delivery transaction. When a presentation is saved
  (`persistDeliveryPresentation`, which the delivery compose worker uses for the composed and the
  fallback presentation), rows are reconciled by `(kind, item_ref)` in the same transaction: matched
  rows take the new text, position and detail; new items are inserted `open`; a row still `open`
  that the presentation no longer lists is deleted. A closed or superseded row is never deleted.
  A risk whose normalised text repeats within one delivery is stored once.
  Across deliveries the same text is several rows, one per delivery. The summary read groups
  equal open risks, and open suggestions with equal title, change, location and done-when, into
  one display row that lists the other records as `duplicates` (ADR 0074); grouping is display
  only and never merges, closes or re-identifies a row, so each record is closed through its own id.
- **Supersede.** Once a newer live delivery of the same objective exists (newer by
  `delivered_at`, ties by delivery id), the `open` human actions of the earlier deliveries become
  `superseded`. When an objective reopens, every `open` item of a delivery made before its
  `reopened_at` becomes `superseded`. Risks and suggestions of earlier deliveries otherwise stay
  `open`. Only `open` rows are superseded. The rules run after every delivery, presentation save,
  restore and objective reopen (`PATCH /api/objectives/:id` to `draft` from a state that ran).
- **Close.** A person or an agent sets `done` or `dismissed` with the resolver columns and
  `resolved_at`. An agent closes only `open` items and gives a reason. A person may close an item
  in any status: re-decide a closed item, or decide a `superseded` suggestion from the delivery
  card of a delivery made before its objective reopened, as the card has always allowed. A person's
  reason is optional. People close through `PUT /api/mission-items/:id/resolution` (any kind) and
  `PUT /api/deliveries/:deliveryId/deferred-work/:actionId/resolution` (suggestions, with the
  promotion `outcome`).
- **Restore.** A person sets a `done` or `dismissed` item back to `open`; every resolver column,
  the reason and the outcome are cleared, then the supersede rules run again, so an item of a
  delivery that is no longer current returns to `superseded`. A `superseded` item cannot be
  restored.
- **Project move.** When a mission moves to another project, its items' `project_id` follows it.
- **Read.** `listMissionItems({ missionId | projectId, kinds, statuses, limit })` is the single
  definition of "open"; it never returns items of a deleted delivery and orders newest delivery
  first, then by kind and position.

Every insert, update and delete appends an `entity_changes` row with
`entity_type = 'mission_item'`, `entity_id = id`, and the mission and objective ids.

Migration `20261115120000_mission_items` creates the table in both editions; its TypeScript
runtime step (`database/src/mission-items-migration-runtime.ts`) then derives rows from every
live delivery with the strict stored-report reader (`@overlord/contract/delivery-report`),
copies each `human_action_resolutions` row onto its suggestion row as a `person` decision, and
applies the supersede rules. It runs in batches, writes no `entity_changes` rows, and changes
nothing when run again.

### `mission_summaries`

The agent-maintained mission summary (coo:1202): one row per mission whose
`missions.summary_enabled` is true, replaced in place. It is never part of `load-context` or
`connect`; `attach` and `resume-follow-up` return it only as the agent's editing baseline. From contract v173 (ADR 0060, amending ADR 0046) the delivering agent may
write the headline and summary; `content_revision` is the concurrency token for those writes.
From contract 175 (ADR 0076) only agents write the headline and summary: there is no automatic
model or deterministic writer, and `evidence_revision` names the delivery/execution basis the
prose must cover. Not indexed in `search_documents`.

| Column                 | Type         | Required | Notes                                                                                                   |
| ---------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------- |
| `mission_id`           | Id           | yes      | Primary key; FK to `missions`, cascade delete.                                                          |
| `workspace_id`         | Id           | yes      | FK to `workspaces`; denormalized from the mission.                                                      |
| `project_id`           | Id           | yes      | FK to `projects`; denormalized from the mission.                                                        |
| `revision`             | integer      | yes      | Increments on every write, including evidence-basis changes.                                            |
| `requested_generation` | integer      | yes      | Historical (retired composer). Never incremented after ADR 0076.                                        |
| `completed_generation` | integer      | yes      | Historical. Set equal to `requested_generation` by the cutover migration and on every agent write.      |
| `status`               | text         | yes      | Closed: `pending`, `composed`, `fallback`. Historical vocabulary kept for older consumers; new writes are always `composed`, and the cutover migration turned every `pending` row into `composed`. A database fence drops any write of `pending`. |
| `headline`             | text         | yes      | One sentence; empty until an agent publishes (an empty state row is not authored text).                 |
| `summary_markdown`     | text         | yes      | Two to five sentences of Markdown; empty until an agent publishes.                                      |
| `source_delivery_id`   | Id           | no       | Delivery whose agent published the current prose. Soft reference. |
| `generated_by`         | text         | yes      | Closed: `deterministic`, `gemini`, `agent`. New writes and new empty state rows are always `agent`; existing model and deterministic rows keep their real provenance. With `agent`, `model` holds the delivering session's agent model id. |
| `generated_at`         | TimestampUTC | no       | When the current prose was written; null in an empty state row.                                         |
| `model`                | text         | no       |                                                                                                         |
| `created_at`           | TimestampUTC | yes      |                                                                                                         |
| `updated_at`           | TimestampUTC | yes      |                                                                                                         |
| `content_revision`     | integer      | yes      | Default `0`. Increments when the headline and summary change; the optimistic-concurrency token for agent narrative writes. |
| `narrative_delivery_id` | Id          | no       | The delivery whose author wrote the current headline and summary. Soft reference.                      |
| `narrative_objective_id` | Id         | no       | That delivery's objective, for the provenance line. Soft reference.                                    |
| `evidence_revision`    | integer      | yes      | Default `0`. Monotonic narrative basis (ADR 0076); see "Narrative basis" below.                        |
| `published_evidence_revision` | integer | no     | The `evidence_revision` the current prose was published against; null for no prose. |
| `narrative_published_at` | TimestampUTC | no     | When the current prose was published through the agent publication boundary; null for no prose.   |
| `narrative_changed_at` | TimestampUTC | no       | Last narrative text or basis change (the `narrativeWatermark`), server-issued and strictly later than the previous value at millisecond precision. Display ordering only; revisions decide races. |

Indexes:

- Primary key `(mission_id)`.
- `(workspace_id, updated_at)`.

Risk, action and suggestion lists are read from open `mission_items`, with stable item ids,
never from the narrative or delivery JSON. Closed (`done`, `dismissed`) rows are returned in
`closedItems`, capped at 100, newest resolution first. Superseded rows are omitted.
The drop migration also removes `risks_json` and `suggestions_json` from `mission_summaries`.

**Narrative basis.** Under the canonical mission lock, then the summary row lock,
`evidence_revision` increments (with `revision`, a strictly later `narrative_changed_at` and an
`entity_changes` row naming `evidence_revision`) on every accepted delivery and `record-work`, an
explicit `resume-follow-up`, an objective reopen (a new `reopened_at` run boundary), and a
source-delivery deletion that invalidates the published basis. The same write supersedes every
outstanding `delivery_summary_publications` row of the mission. An empty state row is inserted
for an eligible mission on its first such mutation. Draft observations, progress, heartbeats,
item closes or restores, agent requests and their transitions, and delivery presentation rewrites
never move it. Mission move and deletion are handled by scope: a publication whose bound project
no longer matches the mission's, or whose source is deleted, is not found.

**Agent narrative write.** The only writer of `headline` and `summary_markdown`. It runs either in
the delivery transaction (inline prose whose `baseContentRevision` and `baseEvidenceRevision` both
equal the pre-delivery `content_revision` and `evidence_revision`; `record-work` publishes without a
base) or in `publish-delivery-summary` (both bases equal the current values and the publication is
still outstanding). It sets `headline`, `summary_markdown`, `status = 'composed'`,
`generated_by = 'agent'`, `model`, `generated_at`, `source_delivery_id` and both `narrative_*`
references to the publication's delivery, `published_evidence_revision` to the publication's
evidence revision, `narrative_published_at = narrative_changed_at = generated_at`,
`completed_generation = requested_generation`, and increments `content_revision` and `revision`.
Every write appends an `entity_changes` row with `entity_type = 'mission_summary'`,
`entity_id = mission_id`, and `mission_id` set.

**Derived freshness.** Reads expose `narrative.state`: `absent` (no prose), `current`
(the published basis equals `evidence_revision` and the source delivery is live), or `outdated`.
These are narrative descriptors, separate from objective statuses.

**Agent-only write fence.** Both editions drop writes of `pending`. Nonempty prose requires
`generated_by = 'agent'`, a publication timestamp and a published evidence revision. Changes
to the text or content revision require a new agent publication timestamp. SQLite uses
`RAISE(IGNORE)` and Postgres uses a `BEFORE` trigger returning null. The enclosing transaction
can still accept the agent's delivery.

**Cutover.** Migration `20261211210000_retire_unbased_mission_narrative` (ADR 0155) clears
pre-publication headline and summary text and their publication references, generation time and
model. It increments the content and row revisions, advances the narrative watermark, and
records the change on the feed. It preserves the evidence basis, accepted deliveries and their
reports, mission items, and publication opportunities. A second application finds no prose to
clear. A valid agent may publish against the new content revision.

### `delivery_summary_publications`

One mission-summary publication opportunity per accepted delivery of a summary-eligible mission
(ADR 0076). Created in the finalization transaction of `deliver` and `record-work`; the acceptance
receipt's result references its id. There is no deadline or expiry column, and no job expires it.

| Column | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | Id | yes | Primary key. A non-secret reference. |
| `workspace_id` | Id | yes | FK to `workspaces`. |
| `project_id` | Id | yes | FK to `projects`; the scope the opportunity is bound to. |
| `mission_id` | Id | yes | FK to `missions`, cascade delete. |
| `objective_id` | Id | yes | FK to `objectives`, cascade delete. |
| `delivery_id` | Id | yes | FK to `deliveries`, cascade delete. Unique. |
| `actor_workspace_user_id` | Id | no | Originating workspace member; only that member publishes. Null (no actor) is never publishable. |
| `session_id` | Id | no | The delivering session; null for `record-work`. A session-bound publication requires that session's key and its `delivered` state. |
| `evidence_revision` | integer | yes | The `mission_summaries.evidence_revision` the delivery advanced to. |
| `proposed_headline`, `proposed_summary` | text | no | The original inline proposal, both or neither. Immutable. |
| `withheld_reason` | text | no | Closed: `absent`, `stale_content`, `stale_evidence`, `missing_evidence_base`; null when the inline prose published. Immutable. |
| `published_headline`, `published_summary`, `published_content_revision`, `published_at` | text / integer / TimestampUTC | no | The successful publication, all or none. Immutable once set. |
| `publish_operation_id`, `publish_request_digest` | text | no | The narrow publication's operation id and canonical digest, for replay; null for inline publication. |
| `superseded_at`, `superseded_reason` | TimestampUTC / text | no | Both or neither. Closed reasons: `newer_delivery`, `follow_up`, `reopened`, `source_deleted`. Never set on a published row. |
| `revision` | integer | yes | Mutable row revision. |
| `created_at`, `updated_at` | TimestampUTC | yes | |

Indexes: unique `(delivery_id)`; partial `(mission_id, evidence_revision)` where unpublished and
not superseded. A trigger rejects changes to identity, binding, evidence revision, the proposal, the
withheld reason or a published row, and rejects superseding a published row. An opportunity is
outstanding while it is neither published nor superseded, its evidence revision equals the
mission's, its objective is `complete`, its delivery and objective are live and its project still
matches. Writes append no `entity_changes` row of their own; the accompanying `mission_summary`
change carries the notice.

### `mission_summary_seen`

Per-user acknowledgement of displayed mission-summary evidence, used for the
new-since-last-visit marker.

| Column              | Type         | Required | Notes                                                                 |
| ------------------- | ------------ | -------- | --------------------------------------------------------------------- |
| `mission_id`        | Id           | yes      | FK to `missions`, cascade delete. Part of the primary key.            |
| `workspace_user_id` | Id           | yes      | FK to `workspace_users`, cascade delete. Part of the primary key.     |
| `seen_at`           | TimestampUTC | yes      | Evidence watermark; written as `max(existing, watermark)`, never back. A written value may not exceed the newest live delivery, question or choice request, retained `mission_summaries.narrative_changed_at`, or the newest live cross-mission agent item `resolved_at` of the mission. |

Indexes:

- Primary key `(mission_id, workspace_user_id)`.

Writes append no `entity_changes` row; the value affects only the caller's own view. It stays
one scalar (ADR 0076): clients acknowledge the maximum of the response's `watermark`,
`narrativeWatermark` and `itemsWatermark` only after every evidence group of that
response was rendered, so a newer visible group never acknowledges an older hidden one.
`itemsWatermark` uses live source deliveries, done/dismissed agent rows and
`resolved_by_mission_id <> mission_id`; person and own-mission closes are excluded.
The partial `idx_mission_items_cross_close_seen` index on
`(mission_id, workspace_id, resolved_at DESC)` uses that predicate in both editions (ADR 0080).
A capped closed list (`itemsTruncated`) cannot acknowledge a partial snapshot.

### `artifacts`

Structured review artifacts, usually attached to a delivery.

| Column                         | Type         | Required | Notes                                                                 |
| ------------------------------ | ------------ | -------- | --------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                       |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                   |
| `project_id`                   | Id           | yes      | FK to `projects`.                                                     |
| `mission_id`                   | Id           | yes      | FK to `missions`.                                                     |
| `objective_id`                 | Id           | no       | FK to `objectives`.                                                   |
| `session_id`                   | Id           | no       | FK to `agent_sessions`.                                               |
| `delivery_id`                  | Id           | no       | FK to `deliveries`.                                                   |
| `type`                         | text         | yes      | `test_results`, `next_steps`, `note`, `url`, `decision`, `migration`. |
| `label`                        | text         | yes      |                                                                       |
| `content_text`                 | text         | no       | Human-readable content.                                               |
| `content_json`                 | Json         | no       | Structured content.                                                   |
| `external_url`                 | text         | no       | For URL artifacts or external systems.                                |
| `created_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                              |
| `created_at`                   | TimestampUTC | yes      |                                                                       |
| `updated_at`                   | TimestampUTC | yes      |                                                                       |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                            |
| `revision`                     | integer      | yes      |                                                                       |

Indexes:

- `(mission_id, created_at)`.
- `(delivery_id, type)`.

## Change Tracking

### `changed_files`

Objective-ledger file metadata, upserted by objective + resolved resource + path
through `sync-changes` and by explicit declarations. It persists only bounded
metadata, never file content, diffs, commands, transcripts, environment values,
fingerprints, absolute host paths, or per-file explanatory prose. The changed-file list is
not a Git diff, a delivery snapshot, proof of exclusive ownership, or proof that every edit
was captured.

| Column                   | Type         | Required | Notes                                                                                                                                                                                                                        |
| ------------------------ | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | Id           | yes      |                                                                                                                                                                                                                              |
| `workspace_id`           | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                          |
| `project_id`             | Id           | yes      | FK to `projects`.                                                                                                                                                                                                            |
| `mission_id`             | Id           | yes      | FK to `missions`.                                                                                                                                                                                                            |
| `objective_id`           | Id           | yes      | FK to `objectives`.                                                                                                                                                                                                          |
| `session_id`             | Id           | no       | FK to `agent_sessions`; last observing session. Null for sessionless `record-work` declarations.                                                                                                                              |
| `resource_id`            | Id           | no       | FK to `project_resources`, resolved from the authorized session — never from a caller-supplied claim. Null for sessionless declarations and unresolved sessions.                                                              |
| `file_path`              | Path         | yes      | Normalized repo-relative path.                                                                                                                                                                                               |
| `source`                 | text         | no       | `declared_edit` (at least one successful native observation) or `agent_declared`; null when historical provenance is unknown. Native evidence is never downgraded by a later declaration.                                     |
| `hook_health`            | text         | no       | Bounded health code of the latest observation (≤160 chars, `[a-z0-9_.:-]`).                                                                                                                                                   |
| `sync_keys_json`         | Json         | yes      | Last ≤32 idempotency keys applied to this row, so a retried batch is a no-op.                                                                                                                                                |
| `first_observed_at`      | TimestampUTC | yes      |                                                                                                                                                                                                                              |
| `last_observed_at`       | TimestampUTC | yes      | Projected as `observedAt`.                                                                                                                                                                                                   |
| `last_observed_event_id` | Id           | no       | FK to `mission_events`.                                                                                                                                                                                                      |
| `created_at`             | TimestampUTC | yes      |                                                                                                                                                                                                                              |
| `updated_at`             | TimestampUTC | yes      |                                                                                                                                                                                                                              |
| `deleted_at`             | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                   |
| `revision`               | integer      | yes      |                                                                                                                                                                                                                              |

Indexes:

- Unique active `(objective_id, COALESCE(resource_id, ''), file_path)`. A row is
  objective-owned across sessions; equal relative paths in different resources are
  distinct rows. A later observation refreshes session, last-observed time, health
  and (by precedence) source on the same row. Two objectives may each own the same
  physical path independently.
- `(mission_id, objective_id, file_path)`.
- `(project_id, updated_at)`.

Retired by the version-165 cutover: `vcs_status`, `current_diff_state`,
`observed_metadata_json` (window/quality/overlap/tool-window metadata) and the
`change_rationales` table. Rows whose historical provenance was not reliably
recorded keep their path with `source = NULL`. Migration
`20261024120000_changed_files_resource_provenance` maps provenance only where reliable:
the latest native observation → `declared_edit`; a single generator declaration or a
sessionless record-work → `agent_declared`; everything else, including window evidence,
→ `null`.

### `agent_sessions` capture diagnostics

Bounded capture metadata lives on the session so an empty path list still explains
itself. Objective warnings (`CaptureWarningCode`) are derived across all sessions of the
objective, so a newer healthy session never hides an earlier gap.

| Column                         | Type         | Required | Notes                                                                                                                                                                              |
| ------------------------------ | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capture_binding_state`        | text         | yes      | `bound`, `unbound`, or `unknown` (default). Configuration evidence only, never proof that a hook is installed or running.                                                          |
| `capture_callback_observed_at` | TimestampUTC | no       | First accepted scoped callback, including harmless reads. Distinct from a successful native edit.                                                                                  |
| `capture_health_json`          | Json         | yes      | `{ "health": { "<code>": { "firstAt", "lastAt" } } }`, at most 16 distinct codes. Aggregated per code (idempotent under retries) so evicting detail never erases a sticky gap; known gap codes are never displaced by other codes. No raw callbacks/output. |

## Runner, Jobs, And Protocol Idempotency

### `run_queues`

Project-scoped named execution sequences. At most one live row per project may have `is_default`; an explicit delete may leave the project with zero live queues. Nullable `mission_id` makes a queue mission-scoped and is unique among live rows; each queue owns its display `position`, `paused` state, name, revision, creation actor, and soft-delete lifecycle. Queues do not select targets or constrain project-wide concurrency.

### `run_queue_entries`

Authoritative Run Queue membership. Each live objective appears at most once across its project's queues. Rows carry queue/project/workspace/mission/objective identity, mutable `position`, closed state (`waiting`, `blocked`, `dispatched`, `running`), bounded retry count, visible blocked reason, enqueue actor/time, revision, and optional execution-request linkage. Dispatch runs through a project-deduped durable worker job, resolves target and configuration at run time, launches only the selected objective (no other objective changes state), and uses `run_queue:<entryId>:attempt:<n>` idempotency (one key per dispatch attempt). `blocked` means a human must act (`blocked_reason` is `no_instruction`, `no_agent`, `dispatch_failed`, or `request_failed`, optionally followed by `: <detail>`), while `waiting` means eligible or held on a condition that clears by itself (`waiting_reason` is `mission_busy`, `resource_disconnected`, or `retry_pending`, and `null` for simply next in line); `waiting_on_objective_id` names the sibling a `mission_busy` entry is queued behind. The dispatcher honours `missions.allow_parallel_objectives` using the same sibling-lock predicate as the direct-Run path. When two queues hold objectives of one serial mission, the lower-positioned queue dispatches and the other waits with `mission_busy`, proceeding on the tick after the first delivers. An entry whose objective is complete or deleted is dropped from any non-in-flight state, and a retry of an objective wedged in `launching` with no active execution request resets it to `draft` so the relaunch can proceed. `blocked` with `dispatch_failed` / `request_failed` is raised only once the attempt count reaches the dispatcher's ceiling (3). Dispatch is also triggered by the events that change a hold's cause: execution-request failure/expiry/clear, an objective leaving the queue, an objective PATCH that changes `assignedAgent`, `instructionText`, `state`, or `resourceKey` while it has a live entry, a mission PATCH that toggles `allowParallelObjectives`, and a runner reconnect. The 60-second sweep is a safety net rather than the primary release mechanism. Queue mutation transactionally writes the resulting queued-first order through to `objectives.position`; the deprecated `auto_advance`, `approval_reason`, and `auto_advanced_at` columns are retained for schema compatibility. Current execution and queue operations neither read nor write them. A cross-project mission move is refused while the mission has a live entry; a permitted move hard-deletes the mission's soft-deleted entries, the one path that removes entry rows, so no row keeps the mission tied to a queue of its former project (ADR 0183).

### `orchestrations`

One record per coordinator (ADRs 0173 and 0175). Required text primary key
`id`, foreign keys `workspace_id` and `mission_id`, `operation_id`, normalized
`input_digest`, `notifications_json`, positive integer `generation` and
`created_at`. Nullable timestamps are `first_used_at` for the current key,
`last_used_at`, `reissued_at`, `closed_at` and `revoked_at`.
Optional `origin_session_id` references the live originating session.
`owner_id` references the requesting workspace member, `profile_id` the
immutable principal. These and the unique SHA-256 `key_hash` are populated
at creation and cleared on account deletion along with the origin. Revoke
before removing membership. Preserve the surviving mission's record.

Unique on (workspace_id, owner_id, mission_id, operation_id). Index mission.
Operation IDs starting with `launch:` belong to coordinators opened by a keyless
agent launch (ADR 0186); `open-orchestration` cannot supply the colon. Such a row
is deleted when its launch linked no request and its key was never used.
Validate matching tenant and parents transactionally on both engines. Project
is resolved through the mission. Delete on mission or enclosing project
deletion. Clear the request foreign key on deletion. No credential or digest
is published in a feed, event, webhook, launch payload or general context.

ADR 0180 adds nullable `claude_cloud_conversation`, `claude_wake_target_id` and
`claude_wake_account` for the originating conversation, pinned execution target and
signed-in account digest. These private fields carry no mailbox content and are never
exposed to clients or change feeds.

### `orchestration_messages`

Private mailbox rows belong to a workspace, mission, orchestration and exact
execution request. These are foreign keys and service transactions verify
the matching parent chain. Project is resolved through the mission. Mission
and enclosing project deletion cascade through the orchestration. Account
deletion revokes credentials and clears the optional author session reference
for the deleted member. Surviving mission history is retained.

`orchestrations.mailbox_sequence` is a 64-bit counter starting at zero.
Hold the orchestration lock through allocation and insert. The nullable
`mailbox_cursor_secret` is generated on first mailbox use and stored only
on the private record. Account deletion clears it.

Each message has immutable `id`, `sequence`, `sender`, `recipient`,
`operation_id`, `payload_digest`, `kind_base64`, `body_base64`, `needs_reply`,
`blocking`, optional `in_reply_to` and `stored_at`. An endpoint is
`orchestrator` or the execution request ID. `sender_session_id` records the
authoring worker session where applicable. Text fields containing message
content preserve UTF-8 bytes across database engines. Sequence and sender
operation ID are unique per orchestration (operation IDs scoped to sender).
Indexes support recipient paging, thread paging and rate enforcement.

A completion (ADR 0187) is written only by Overlord, in the delivery
transaction and under the locks that seal the request. Its sender is the
delivered request, `sender_session_id` the delivering session, and its
`operation_id` is `delivery:<delivery ID>`. Agents cannot supply the colon.
`execution_requests.mailbox_completed_at` allows at most one per request.

Nullable `fetched_at`, `acknowledged_at`, `answered_at` and
`answer_message_id` record independent receipts. Undeliverable time is
derived from the durable request lifecycle for outstanding worker mail,
including an unswept delegation expiry. Message text and thread identity
stay out of generic events, webhooks, feeds, logs, prompts and search.

Nullable `escalated_at`, `escalation_event_id` and `escalation_request_id`
record a worker escalation of its blocking question through the ordinary ask
flow (ADR 0177). The event and request references are plain IDs without
foreign keys; mission deletion removes both sides. The human answer time is
read from the resolved `agent_requests` row, never copied from agent text.
Nullable `owner_notified_at` records the single content-free owner notice for
an idle worker. Escalation and notice never carry message text.
Nullable `escalation_number` (ADR 0184) is the per-mission escalation number
shown as reference `Q<n>`, assigned once with `escalated_at` and unique per
workspace and mission. An index on `escalation_request_id` serves the owner
lookup from a human request.

### `execution_requests`

Durable queue for manual run, Run Queue dispatch, and — under
`requested_source = 'local_target_mutation'` — local-target **capability calls**
carried to another device (`metadata_json.overlord.localTargetMutation`).

The observer's internal Latch inspection jobs are marked by a nullable
`background_probe_key` (a server-generated scope digest) and carry no
mission or objective foreign key. They are visible to the runner claim and
completion path. They are excluded from execution-request lists, and their
transport lifecycle generates no change-feed or timeline entries. Durable
provider mappings and meaningful terminal transitions use their existing
history contract. See ADR 0098 for reuse, retry and retention rules.

The private runner transport also marks web project resource reads with
`background_probe_key = 'project-resource-read'` (ADR 0111). Their source and
result live in queue metadata only while the caller waits. The waiter clears
metadata and the resolved directory on completion or cancellation. The private
queue retention sweep removes rows left behind by an interrupted waiter.
These jobs do not appear in execution-request lists or the change feed.

| Column                              | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                | Id           | yes      |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `workspace_id`                      | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                                                                    |
| `project_id`                        | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                                                                                                                      |
| `mission_id`                        | Id           | cond.    | FK to `missions`. Required unless `requested_source = 'local_target_mutation'`, enforced by CHECK; a capability call with no mission (Latch probe, repository read, `doctor`) is authorized by `project_id` + `execution_target_id` instead.                                                                                                                                                             |
| `objective_id`                      | Id           | cond.    | FK to `objectives`. Same rule as `mission_id`; both are null together or both set.                                                                                                                                                                                                                                                                                                                     |
| `execution_target_id`               | Id           | no       | FK to `execution_targets`.                                                                                                                                                                                                                                                                                                                                                                             |
| `requested_agent`                   | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `requested_model`                   | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `requested_reasoning_effort`        | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `launch_mode`                       | text         | yes      | `run`, `ask`, or adapter-defined.                                                                                                                                                                                                                                                                                                                                                                      |
| `launch_flags_json`                 | Json         | yes      |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `requested_source`                  | text         | yes      | Open vocabulary: `webapp` (web-app Run button), `agent` (any protocol/MCP launch by an agent, ADR 0170; never resumes a Run Queue), `run_queue`, `local_target_mutation`, and legacy `manual_run`, `auto_advance`, `api`, `cli`. Runner claim and recovery treat `agent` like `webapp`.                                                                                                                                                                                                                                                                                                                  |
| `idempotency_key`                   | text         | no       | Required for `run_queue` and historical `auto_advance` requests. A `local_target_mutation` may set it to a caller-supplied `operationId`, which makes a retried capability call resolve to the already-queued job.                                                                                                                                                                                                            |
| `status`                            | text         | yes      | `queued`, `claimed`, `launching`, `launched`, `failed`, `cleared`, `cancelled`, `expired`, `delegated` (inline reservation, ADR 0171; requires `delegation_expires_at`; never claimed).                                                                                                                                                                                                                                                                                                             |
| `requested_by_workspace_user_id`    | Id           | no       | FK to `workspace_users`.                                                                                                                                                                                                                                                                                                                                                                               |
| `claimed_by_device_id`              | Id           | no       | FK to `devices` for local compatibility/diagnostics.                                                                                                                                                                                                                                                                                                                                                   |
| `claimed_by_execution_target_id`    | Id           | no       | FK to `execution_targets`.                                                                                                                                                                                                                                                                                                                                                                             |
| `claimed_at`                        | TimestampUTC | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `claim_expires_at`                  | TimestampUTC | no       | Stale claims can be retried/failed.                                                                                                                                                                                                                                                                                                                                                                    |
| `delegation_expires_at`             | TimestampUTC | cond.    | Lease of a `delegated` request (ADR 0171): required by CHECK while `status = 'delegated'`, null for runner launches. Set to launch time plus the lease (default 15 minutes, 60 to 1800 seconds) and renewed by an operation-id re-send; stale recovery moves a lapsed delegation to `expired`. Never reuses `claim_expires_at`. |
| `launch_started_at`                 | TimestampUTC | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `launch_completed_at`               | TimestampUTC | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `orchestration_id` | Id | no | Indexed FK on coordinated agent launches, set at insert or once by adoption of an active request (ADR 0186). Never moved to another coordinator. |
| `mailbox_session_id` | Id | no | Current eligible worker FK, distinct from launch provenance. |
| `mailbox_generation` | integer | no | Starts at one on first binding and increases on succession. |
| `mailbox_completed_at` | timestamp | no | First delivery seals active coordination even if status stays launched. |
| `launched_session_id`               | Id           | no       | FK to `agent_sessions` when known.                                                                                                                                                                                                                                                                                                                                                                     |
| `resolved_resource_id`              | Id           | no       | FK to `project_resources`.                                                                                                                                                                                                                                                                                                                                                                             |
| `resolved_working_directory`        | Path         | no       | No repository contents. Never set for a `virtual` target.                                                                                                                                                                                                                                                                                                                                              |
| `launch_snapshot_id`                | Id           | no       | FK to `execution_request_snapshots`; set for virtual targets when the immutable virtual queue payload is built in the same transaction the request is queued. Null for local targets.                                                                                                                                                                                                  |
| `failure_code`                      | text         | no       | Typed virtual-target failure code (open vocabulary, e.g. `source_incompatible`); `last_error` remains the human-safe summary.                                                                                                                                                                                                                                                                          |
| `failure_phase`                     | text         | no       | Phase the typed failure occurred in (e.g. `claim`, `source`, `environment`, `launch`).                                                                                                                                                                                                                                                                                                                 |
| `claimed_by_gateway_instance_id`    | text         | no       | Gateway instance holding the current claim, for virtual claims; nullable for local claims.                                                                                                                                                                                                                                                                                                             |
| `claimed_by_runner_registration_id` | Id           | no       | FK to `execution_target_runner_registrations`; the runner instance that won a **local** claim. Null for virtual claims and for claims by a runner that published no instance identity.                                                                                                                                                                                                                 |
| `last_error`                        | text         | no       |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `attempt_count`                     | integer      | yes      | Increment on each claim/launch attempt.                                                                                                                                                                                                                                                                                                                                                                |
| `metadata_json`                     | Json         | yes      | Core keys include `launchSession` (claim-time provider/viewer snapshot) and `providerSession` (external terminal-session mapping after Latch create: `{ provider, providerSessionId, executionTargetId, agentSessionId, createdAt, lastObservedState }`). Never Latch credentials, socket tokens, or attachment grants. `providerSession.providerSessionId` is never written to `launched_session_id`. |
| `created_at`                        | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `updated_at`                        | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                                                        |
| `deleted_at`                        | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                                                                                                             |
| `revision`                          | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                                                                        |

Indexes:

- `(workspace_id, status, created_at)` for queue polling.
- `(project_id, status, created_at)`.
- `(objective_id, status)`.
- Unique `(workspace_id, idempotency_key)` where present.
- Partial `(background_probe_key, created_at)` and `(updated_at, id)` indexes
  bound observer job reuse and cleanup. PostgreSQL also indexes legacy
  observer jobs for cleanup after their replay entries are pruned.
- Partial `(delegation_expires_at)` where `status = 'delegated'` and not
  deleted, for lease expiry.

**Runner jobs are not launches (ADR 0172).** A `local_target_mutation` row may
carry an `objective_id`, but it is never a launch attempt of that objective.
Duplicate-launch checks, latest-request and current-attempt reads, attach
linking, Run Queue seeding and wedged-launch reset, the objective resource-edit
guard and the web app's Run button all ignore it.

**Inline delegation (ADR 0171).** An agent launch with the inline executor
creates the request as `delegated` instead of `queued`: `requested_source =
'agent'`, no `execution_target_id`, no resolved resource or working directory,
and `delegation_expires_at` set. The objective moves to `launching`, so it holds
the sibling lock and counts as active. Lifecycle: `delegated → launched` when a
session attaches with its id (the attach transaction sets `launched_session_id`,
`launch_started_at`, `launch_completed_at` and moves the objective to
`executing`), `→ expired` when stale recovery finds the lease lapsed, `→ cleared`
when the request is cleared. `failed` is reserved: no path produces it in this
version. A delegation that ends without an attach returns its objective from
`launching` to `draft` when no other active request holds it. Runner claim and
its long-poll wake hint select `queued` only, and stale recovery never requeues,
so no runner ever claims or launches a `delegated` row. `delegated` is an active
status wherever active requests are counted (duplicate-launch check, branch
actions, Run Queue seeding and wedged-launch reset, request lists).

When an objective carries a non-null `resource_key`, execution-request creation
or claim resolves that logical key to the concrete `project_resources.id` for the
selected execution target and stores it in `resolved_resource_id`. If the key is
not connected or is marked unusable for that target, services fail launch with
`objective_resource_not_connected`; null objective keys continue to resolve to
the target's primary project resource.

Explicit terminal end (ADR 0062) updates `metadata_json.providerSession.lastObservedState`
through the shared service. `exited` is confirmed termination and is monotonic;
`lost` is inability to confirm contact, not evidence that the process ended. The
mapping remains readable through `terminalSessions`. The unfinished current
attempt is parked `submitted` with queue paused before stop dispatch. No terminal
history retention policy or schema column changes are introduced by this operation.

Claiming must happen in one transaction:

1. Select the oldest compatible active request.
2. Verify the objective is launchable.
3. Update status to `claimed`, set `claimed_by_execution_target_id`, optional `claimed_by_device_id`, optional `claimed_by_runner_registration_id`, `claimed_at`, and `claim_expires_at`.
4. Append `mission_events` and `entity_changes`.

A **virtual** target claim (no REST surface serves one; ADR 0145) is target-authenticated, not device-authenticated:
`claimed_by_execution_target_id` is the universal claimant identity,
`claimed_by_device_id` stays null, and `claimed_by_gateway_instance_id` records
the claiming gateway instance. The claim returns the immutable
`execution_request_snapshots.payload_json` (never rebuilt from mutable
project/objective rows) and only request-scoped grant references. The local
`resolveWorkingDirectory` path never runs for a virtual claim. `status` stays
within the existing closed vocabulary; virtual preparation is recorded as
append-only `execution_request_observations`, **not** as new status values.

### `idempotency_keys`

Protects REST, protocol, hook, and worker requests from duplicate effects.

| Column                    | Type         | Required | Notes                                             |
| ------------------------- | ------------ | -------- | ------------------------------------------------- |
| `id`                      | Id           | yes      |                                                   |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                               |
| `scope`                   | text         | yes      | Example: `protocol.update`, `api.mission.create`. |
| `key`                     | text         | yes      | Caller-supplied key.                              |
| `request_hash`            | text         | yes      | Hash of normalized request.                       |
| `response_json`           | Json         | no       | Optional cached response.                         |
| `status`                  | text         | yes      | `in_progress`, `completed`, `failed`.             |
| `actor_workspace_user_id` | Id           | no       | FK to `workspace_users`.                          |
| `expires_at`              | TimestampUTC | yes      | Cleanup boundary.                                 |
| `created_at`              | TimestampUTC | yes      |                                                   |
| `updated_at`              | TimestampUTC | yes      |                                                   |

Indexes:

- Unique `(workspace_id, scope, key)`.
- `(expires_at)`.

### `worker_jobs`

General background job queue for non-agent side effects. Agent execution should use `execution_requests`.

Core-documented job type `overlord.delivery.compose.v1` is used for asynchronous
delivery-presentation composition. Its `payload_json` carries `{ "deliveryId": "<id>" }`
only. Protocol delivery (`deliverSession` / `recordWork`) enqueues one job in the same
transaction as the delivery insert; the backend composition worker claims, retries with
lock expiry, and updates only `deliveries.payload_json.deliveryReport.presentation`.
Delivery success never waits on the worker or Gemini. The former core type
`overlord.mission.summary.compose.v1` is retired (ADR 0076): nothing enqueues or claims it, and
the cutover migration cancelled remaining jobs while keeping their rows. Core type
`overlord.objective.brief.compose.v1` (ADR 0058) carries `{ "objectiveId": "<id>" }` only; it is
enqueued in the transaction of each write that leaves `objectives.title_status` or
`objectives.summary_status` pending, reused while queued (automatic requests push `run_after`
back by 5 s, never beyond 60 s after queueing; explicit requests pull it to now), and completed
under the objective row lock, which queues a successor while brief work is still pending, so the
intent on the row is never lost. The core
`overlord.execution_target.lease_cleanup.v1` type carries only `{ executionTargetId,
expectedRevision }`; its handler rechecks the leased target transactionally before cleanup and is
safe to replay after a worker restart.

| Column          | Type         | Required | Notes                                                    |
| --------------- | ------------ | -------- | -------------------------------------------------------- |
| `id`            | Id           | yes      |                                                          |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                      |
| `type`          | text         | yes      | Job kind.                                                |
| `status`        | text         | yes      | `queued`, `running`, `succeeded`, `failed`, `cancelled`. |
| `priority`      | integer      | yes      | Lower number means higher priority.                      |
| `run_after`     | TimestampUTC | yes      | Scheduling.                                              |
| `attempt_count` | integer      | yes      |                                                          |
| `max_attempts`  | integer      | yes      |                                                          |
| `locked_by`     | text         | no       | Worker identity.                                         |
| `locked_until`  | TimestampUTC | no       | Stale lock expiry.                                       |
| `payload_json`  | Json         | yes      |                                                          |
| `last_error`    | text         | no       |                                                          |
| `created_at`    | TimestampUTC | yes      |                                                          |
| `updated_at`    | TimestampUTC | yes      |                                                          |
| `deleted_at`    | TimestampUTC | no       | Tombstone.                                               |
| `revision`      | integer      | yes      |                                                          |

Indexes:

- `(workspace_id, status, run_after, priority)`.
- `(locked_until)`.

## Virtual Execution Targets

The following tables support **provider-neutral virtual execution targets** — a
selectable target realized by an external gateway. The REST surface and DTOs
for such a gateway were retired (ADR 0145): no route claims a virtual request,
and these tables stay in the schema with no served writer. They are **core** tables (not
`ext_` extension tables) because they drive queue status, audit, authorization,
and UI. The decisive rule is separation of **desired launch state** (Overlord's
immutable snapshot) from **observed realization state** (gateway reports): paths
and raw credentials never cross that boundary.

### `execution_target_registrations`

Gateway-owned registration and health for one `virtual` execution target. A
matching stable gateway identity **replaces** rather than creates a target.

| Column                          | Type         | Required | Notes                                                                                                                 |
| ------------------------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `id`                            | Id           | yes      |                                                                                                                       |
| `workspace_id`                  | Id           | yes      | FK to `workspaces`.                                                                                                   |
| `execution_target_id`           | Id           | yes      | FK to `execution_targets` (type `virtual`).                                                                           |
| `gateway_key`                   | text         | yes      | Namespaced adapter key (open vocabulary, e.g. `racecar`). Identifies the gateway implementation, not the target type. |
| `gateway_instance_id`           | text         | yes      | Stable per-installation gateway identity used to replace (not duplicate) a registration.                              |
| `gateway_version`               | text         | no       | Adapter/gateway version string.                                                                                       |
| `capabilities_json`             | Json         | yes      | Advertised capability booleans/hints (e.g. `localCheckoutSource`, browser terminal). Non-secret.                      |
| `supported_agents_json`         | Json         | yes      | Agent identifiers this gateway can launch.                                                                            |
| `supported_queue_versions_json` | Json         | yes      | Queue schema versions the gateway understands (e.g. `["v1"]`).                                                        |
| `connection_json`               | Json         | yes      | Non-secret gateway configuration. Secrets remain in credential storage, never here.                                   |
| `health`                        | text         | yes      | Open vocabulary: `healthy`, `degraded`, `unreachable`, `unknown`.                                                     |
| `last_heartbeat_at`             | TimestampUTC | no       | Selection requires health within the operator-configured heartbeat TTL.                                               |
| `last_error_code`               | text         | no       | Redacted, bounded latest error code.                                                                                  |
| `created_at`                    | TimestampUTC | yes      |                                                                                                                       |
| `updated_at`                    | TimestampUTC | yes      |                                                                                                                       |
| `deleted_at`                    | TimestampUTC | no       | Tombstone.                                                                                                            |
| `revision`                      | integer      | yes      |                                                                                                                       |

Indexes:

- Unique active `(execution_target_id)`.
- Unique active `(gateway_key, gateway_instance_id)`.
- `(workspace_id, health, last_heartbeat_at)`.

### `project_environment_definitions`

Provider-neutral, immutable desired environment for a project. An execution
request references the exact definition it was queued against.

| Column            | Type         | Required | Notes                                                      |
| ----------------- | ------------ | -------- | ---------------------------------------------------------- |
| `id`              | Id           | yes      |                                                            |
| `workspace_id`    | Id           | yes      | FK to `workspaces`.                                        |
| `project_id`      | Id           | yes      | FK to `projects`.                                          |
| `version`         | integer      | yes      | Immutable; a new authoring pass creates a new version.     |
| `definition_json` | Json         | yes      | Canonical provider-neutral environment definition.         |
| `digest`          | text         | yes      | SHA-256 over canonical `definition_json`.                  |
| `fingerprint`     | text         | yes      | Stable environment fingerprint across lockfiles/resources. |
| `archived_at`     | TimestampUTC | no       | Set when a newer active definition supersedes this one.    |
| `created_at`      | TimestampUTC | yes      |                                                            |
| `updated_at`      | TimestampUTC | yes      |                                                            |
| `revision`        | integer      | yes      |                                                            |

Indexes:

- Unique active `(project_id, fingerprint)` (one active definition per fingerprint).
- Unique `(project_id, version)`.

### `project_resource_sources`

Typed source descriptor for a project resource: how a gateway materializes the
resource without Overlord persisting remote paths or secrets. A resource may
have target-specific descriptors.

| Column                    | Type         | Required | Notes                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                                                                                                                                                                                                                                                                                                                             |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                                                                                                                                                                                                                                                                                         |
| `project_id`              | Id           | yes      | FK to `projects`.                                                                                                                                                                                                                                                                                                                                                           |
| `resource_id`             | Id           | yes      | FK to `project_resources`.                                                                                                                                                                                                                                                                                                                                                  |
| `execution_target_id`     | Id           | no       | FK to `execution_targets` when the descriptor is target-specific; null is a project-global descriptor.                                                                                                                                                                                                                                                                      |
| `source_kind`             | text         | yes      | Open vocabulary: `git`, `local_checkout`, `source_bundle`, or namespaced kinds.                                                                                                                                                                                                                                                                                             |
| `descriptor_json`         | Json         | yes      | Canonical source descriptor (e.g. git URL + credential-reference ID; opaque `targetRelativeRef`) plus optional `launchDefaults`, an object keyed by agent identifier whose values contain `preCommand` and normalized `flags`. No raw secrets; local-checkout paths remain local-target descriptors and virtual descriptors never contain server-readable filesystem paths. |
| `latch_host_binding_json` | text (JSON) | no | Account-scoped Latch association per ADRs 0109 and 0110. Stores a public host key, workspace member ID, source revision and optional shared root selector. |
| `observed_revision`       | text         | no       | Gateway-observed commit/revision.                                                                                                                                                                                                                                                                                                                                           |
| `observed_content_digest` | text         | no       | Gateway-observed content digest.                                                                                                                                                                                                                                                                                                                                            |
| `created_at`              | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                             |
| `updated_at`              | TimestampUTC | yes      |                                                                                                                                                                                                                                                                                                                                                                             |
| `deleted_at`              | TimestampUTC | no       | Tombstone.                                                                                                                                                                                                                                                                                                                                                                  |
| `revision`                | integer      | yes      |                                                                                                                                                                                                                                                                                                                                                                             |

Indexes:

- Unique active `(resource_id, execution_target_id, source_kind)` when target-scoped, and unique active `(resource_id, source_kind)` when global.
- `(project_id, source_kind)`.

Only the resource Latch host mutation writes the association. It compares
the source revision and stores the new revision alongside the public key
and any root selector.
A subsequent revision, source or resource tombstone, or unavailable target
grant invalidates its projection. Raw Latch status, pairing credentials and
scoped worktree references stay outside persistence. The transient runner
request records only a bounded public-key digest, optional confirmation of the
requested root selector, or a fixed failure result. Latch CLI root paths,
device records, credentials and file contents never travel in this operation.

### `execution_request_snapshots`

Immutable virtual queue payload for one queued request. Created
in the **same transaction** as the queued request; never updated. Retrying only
increments `execution_requests.attempt_count` and reuses this row.

| Column                 | Type         | Required | Notes                                                                                                                  |
| ---------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`                   | Id           | yes      |                                                                                                                        |
| `workspace_id`         | Id           | yes      | FK to `workspaces`.                                                                                                    |
| `execution_request_id` | Id           | yes      | FK to `execution_requests`; unique.                                                                                    |
| `schema_version`       | text         | yes      | Queue payload schema version (e.g. `v1`).                                                                              |
| `payload_json`         | Json         | yes      | Canonical virtual queue payload. Contains only opaque handles and grant references — no paths, no raw secrets. |
| `payload_digest`       | text         | yes      | SHA-256 over canonical `payload_json`; verified at `launched`.                                                         |
| `created_at`           | TimestampUTC | yes      |                                                                                                                        |

Indexes:

- Unique `(execution_request_id)`.
- `(workspace_id, created_at)`.

### `execution_request_grants`

Opaque, request-scoped grant records (launch/attachment/download/credential
reference). Stores hashes or opaque IDs, **never** bearer values.

| Column                 | Type         | Required | Notes                                                                                             |
| ---------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------- |
| `id`                   | Id           | yes      |                                                                                                   |
| `workspace_id`         | Id           | yes      | FK to `workspaces`.                                                                               |
| `execution_request_id` | Id           | yes      | FK to `execution_requests`.                                                                       |
| `kind`                 | text         | yes      | Open vocabulary: `launch`, `attachment`, `download`, `credential_reference`, or namespaced kinds. |
| `scope_json`           | Json         | yes      | Narrow scope the grant authorizes (request/target/gateway-instance bound).                        |
| `grant_hash`           | text         | yes      | Hash or opaque ID of the grant; the raw value is never persisted.                                 |
| `expires_at`           | TimestampUTC | yes      | Short-lived; single-purpose.                                                                      |
| `consumed_at`          | TimestampUTC | no       | Set on exchange.                                                                                  |
| `revoked_at`           | TimestampUTC | no       | Cancellation/retry revokes unconsumed grants.                                                     |
| `created_at`           | TimestampUTC | yes      |                                                                                                   |
| `updated_at`           | TimestampUTC | yes      |                                                                                                   |

Indexes:

- `(execution_request_id, kind)`.
- `(workspace_id, expires_at)`.

### `execution_request_observations`

Append-only gateway observations for one request: progress, launch observation,
typed failure, and lifecycle-resource observations. A monotonic per-request
`sequence` rejects duplicate/out-of-order writes and makes progress idempotent.

| Column                 | Type         | Required | Notes                                                                                        |
| ---------------------- | ------------ | -------- | -------------------------------------------------------------------------------------------- |
| `id`                   | Id           | yes      |                                                                                              |
| `workspace_id`         | Id           | yes      | FK to `workspaces`.                                                                          |
| `execution_request_id` | Id           | yes      | FK to `execution_requests`.                                                                  |
| `sequence`             | integer      | yes      | Monotonic per request; unique `(execution_request_id, sequence)`.                            |
| `kind`                 | text         | yes      | Open vocabulary: `progress`, `launch`, `failure`, `lifecycle_resource`, or namespaced kinds. |
| `observation_json`     | Json         | yes      | Bounded, redacted observation payload. Never changes `execution_requests.status` by itself.  |
| `observed_at`          | TimestampUTC | yes      | When the gateway made the observation.                                                       |
| `created_at`           | TimestampUTC | yes      | Server receipt time.                                                                         |

Indexes:

- Unique `(execution_request_id, sequence)`.
- `(workspace_id, created_at)`.

### `mission_target_resources`

Durable, summarized external lifecycle-resource state (car/environment/run/…)
for mission views and delegated actions. References opaque external IDs only.

| Column                    | Type         | Required | Notes                                                                                                            |
| ------------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`                      | Id           | yes      |                                                                                                                  |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                              |
| `mission_id`              | Id           | yes      | FK to `missions`.                                                                                                |
| `execution_target_id`     | Id           | yes      | FK to `execution_targets` (type `virtual`).                                                                      |
| `kind`                    | text         | yes      | Open vocabulary adapter resource kind (e.g. `car`, `environment`, `run`), namespaced for adapter-specific kinds. |
| `external_id`             | text         | yes      | Opaque external identifier; never a server-readable path or secret.                                              |
| `state`                   | text         | yes      | Summarized adapter state (bounded, redacted).                                                                    |
| `latest_observation_json` | Json         | yes      | Latest summarized observation for mission views.                                                                 |
| `created_at`              | TimestampUTC | yes      |                                                                                                                  |
| `updated_at`              | TimestampUTC | yes      |                                                                                                                  |
| `deleted_at`              | TimestampUTC | no       | Tombstone.                                                                                                       |
| `revision`                | integer      | yes      |                                                                                                                  |

Indexes:

- Unique active `(mission_id, execution_target_id, kind, external_id)`.
- `(workspace_id, execution_target_id, kind)`.

**Service-level pre-queue checks (virtual targets).** Before a request enters
`queued` for a virtual target, services must verify — in the same transaction
that builds the snapshot — that the selected target is active, healthy within
its heartbeat TTL, authorized for the project, supports the requested agent and
every declared source kind, has exactly one active resource, and supports the
queue schema version. All resource IDs are validated against the project before
snapshot creation, and target registration/authorization ownership is enforced
transactionally. A required source the target cannot satisfy blocks launch with
a typed `source_incompatible` failure (not an agent failure); an explicit,
attributed, request-snapshotted override may proceed and is shown in UI/audit
history. The first increment supports Git-only sources; `local_checkout` and
`source_bundle` follow once grant and storage paths are verified.

## Connector And Hook Records

### `user_harness_extensions`

Stores user-authored custom harness extension definitions. These are personal draft/private
definitions and are not automatically available to every workspace member.

| Column                  | Type         | Required | Notes                                                                              |
| ----------------------- | ------------ | -------- | ---------------------------------------------------------------------------------- |
| `id`                    | Id           | yes      |                                                                                    |
| `owner_profile_id`      | Id           | yes      | FK to `profiles`.                                                                  |
| `extension_key`         | text         | yes      | Stable user-owned key, for example `my-local-review-agent`.                        |
| `version`               | text         | yes      | User-managed extension version.                                                    |
| `visibility`            | text         | yes      | `private`, `workspace_candidate`, or future adapter-defined value.                 |
| `display_name`          | text         | yes      | Human label.                                                                       |
| `description`           | text         | no       |                                                                                    |
| `bundle_uri`            | text         | no       | Local path or hosted blob URI for extension files. No credentials.                 |
| `manifest_json`         | Json         | yes      | Entrypoint, file checksums, managed files, and package metadata.                   |
| `connector_config_json` | Json         | yes      | Command templates, capabilities, hook support, and model flag mapping. No secrets. |
| `created_at`            | TimestampUTC | yes      |                                                                                    |
| `updated_at`            | TimestampUTC | yes      |                                                                                    |
| `deleted_at`            | TimestampUTC | no       | Tombstone.                                                                         |
| `revision`              | integer      | yes      |                                                                                    |

Indexes:

- Unique active `(owner_profile_id, extension_key, version)`.
- `(owner_profile_id, extension_key, updated_at)`.

Personal extension records are the source for authoring and iteration. Promoting one into a
workspace should snapshot a specific version into `workspace_harness_extensions`; workspace behavior
must not depend on mutable personal draft state.

### `workspace_harness_extensions`

Stores custom harness extensions installed into a workspace catalog.

| Column                             | Type         | Required | Notes                                                                 |
| ---------------------------------- | ------------ | -------- | --------------------------------------------------------------------- |
| `id`                               | Id           | yes      |                                                                       |
| `workspace_id`                     | Id           | yes      | FK to `workspaces`.                                                   |
| `source_user_harness_extension_id` | Id           | no       | FK to `user_harness_extensions`; null for imported bundles.           |
| `installed_by_workspace_user_id`   | Id           | no       | FK to `workspace_users`.                                              |
| `extension_key`                    | text         | yes      | Workspace catalog key.                                                |
| `version`                          | text         | yes      | Installed extension version.                                          |
| `status`                           | text         | yes      | `enabled`, `disabled`, `stale`, `error`.                              |
| `display_name`                     | text         | yes      | Human label.                                                          |
| `bundle_uri`                       | text         | no       | Local path or hosted blob URI for installed bundle. No credentials.   |
| `manifest_json`                    | Json         | yes      | Snapshot of the installed version's manifest and checksums.           |
| `connector_config_json`            | Json         | yes      | Snapshot of command templates and connector capabilities. No secrets. |
| `policy_json`                      | Json         | yes      | Availability defaults and optional workspace-user restrictions.       |
| `installed_at`                     | TimestampUTC | yes      |                                                                       |
| `created_at`                       | TimestampUTC | yes      |                                                                       |
| `updated_at`                       | TimestampUTC | yes      |                                                                       |
| `deleted_at`                       | TimestampUTC | no       | Tombstone.                                                            |
| `revision`                         | integer      | yes      |                                                                       |

Indexes:

- Unique active `(workspace_id, extension_key)`.
- `(workspace_id, status)`.
- `(source_user_harness_extension_id)` where present.

Workspace extension rows are catalog entries. They answer "what custom harnesses are available to
this workspace?" and should be resolved alongside built-in packaged harnesses when constructing the
agent/model selector.

### `connector_installations`

Tracks setup/doctor state for agent connectors.

| Column              | Type         | Required | Notes                                                |
| ------------------- | ------------ | -------- | ---------------------------------------------------- |
| `id`                | Id           | yes      |                                                      |
| `workspace_id`      | Id           | yes      | FK to `workspaces`.                                  |
| `agent_identifier`  | text         | yes      | `codex`, `claude`, `cursor`, etc.                    |
| `installed_version` | text         | no       | Managed connector version.                           |
| `status`            | text         | yes      | `installed`, `missing`, `stale`, `error`.            |
| `install_path`      | Path         | no       |                                                      |
| `capabilities_json` | Json         | yes      | Follow-up hook, permission hook, native resume, etc. |
| `manifest_json`     | Json         | yes      | Managed files summary.                               |
| `last_checked_at`   | TimestampUTC | no       | Doctor/setup check time.                             |
| `last_error`        | text         | no       |                                                      |
| `created_at`        | TimestampUTC | yes      |                                                      |
| `updated_at`        | TimestampUTC | yes      |                                                      |
| `deleted_at`        | TimestampUTC | no       | Tombstone.                                           |
| `revision`          | integer      | yes      |                                                      |

Indexes:

- Unique `(workspace_id, agent_identifier)`.

### `hook_events`

> **Superseded, never migrated (contract 45).** This design predates the Agent Session Exchange
> and no adapter ever wrote it. Its role is subsumed by `agent_session_events` below: sanitized
> hook payloads become normalized, harness-agnostic session events on a channel. It is retained
> here only until the Exchange tables land, and no component may begin writing it.

Raw-ish but sanitized connector lifecycle events. Important hook events should also create `mission_events`.

| Column              | Type         | Required | Notes                                                 |
| ------------------- | ------------ | -------- | ----------------------------------------------------- |
| `id`                | Id           | yes      |                                                       |
| `workspace_id`      | Id           | yes      | FK to `workspaces`.                                   |
| `project_id`        | Id           | no       | FK to `projects`.                                     |
| `mission_id`        | Id           | no       | FK to `missions`.                                     |
| `objective_id`      | Id           | no       | FK to `objectives`.                                   |
| `session_id`        | Id           | no       | FK to `agent_sessions`.                               |
| `agent_identifier`  | text         | no       |                                                       |
| `hook_type`         | text         | yes      | `UserPromptSubmit`, `PermissionRequest`, `Stop`, etc. |
| `native_session_id` | text         | no       |                                                       |
| `payload_json`      | Json         | yes      | Sanitized payload.                                    |
| `handled_at`        | TimestampUTC | no       |                                                       |
| `created_at`        | TimestampUTC | yes      |                                                       |

Indexes:

- `(mission_id, created_at)`.
- `(session_id, created_at)`.
- `(workspace_id, hook_type, created_at)`.

### `permission_requests`

> **Superseded, never migrated (contract 45).** A permission becomes one kind of `agent_requests`
> below, alongside blocking questions and structured choices; a table per prompt kind cannot
> describe a harness whose approvals arrive over an event bus. The closed
> `permission_requests.status` vocabulary and the `mission_events.type = permission_request`
> value remain valid — only the dedicated table is retired. No component may begin writing it.

Structured record for permission prompts, linked to events.

| Column                          | Type         | Required | Notes                                                         |
| ------------------------------- | ------------ | -------- | ------------------------------------------------------------- |
| `id`                            | Id           | yes      |                                                               |
| `workspace_id`                  | Id           | yes      | FK to `workspaces`.                                           |
| `mission_id`                    | Id           | yes      | FK to `missions`.                                             |
| `objective_id`                  | Id           | no       | FK to `objectives`.                                           |
| `session_id`                    | Id           | no       | FK to `agent_sessions`.                                       |
| `event_id`                      | Id           | no       | FK to `mission_events`.                                       |
| `tool_name`                     | text         | no       |                                                               |
| `request_summary`               | text         | yes      | Secret-redacted.                                              |
| `payload_json`                  | Json         | yes      | Secret-redacted.                                              |
| `status`                        | text         | yes      | `requested`, `approved`, `denied`, `expired`, `not_required`. |
| `resolved_by_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                      |
| `resolved_at`                   | TimestampUTC | no       |                                                               |
| `created_at`                    | TimestampUTC | yes      |                                                               |
| `updated_at`                    | TimestampUTC | yes      |                                                               |
| `deleted_at`                    | TimestampUTC | no       | Tombstone.                                                    |
| `revision`                      | integer      | yes      |                                                               |

Indexes:

- `(mission_id, created_at)`.
- `(status, created_at)`.

## Agent Session Exchange

The Agent Session Exchange persists session observation and answerable requests in core tables.
`agent_request_dismissals` stores a per-member notification preference (ADR 0063).

| Table                    | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent_session_channels` | One active root channel per Overlord agent session. Carries resource-derived authorization ids, a nullable `session_id` that becomes unique at protocol attach, launch/target/runner provenance, `agent_identifier`/`adapter_key`/`adapter_version`, the harness-alias `native_session_id`, the effective runtime `capabilities_json` snapshot, `state` (`preparing`, `online`, `degraded`, `ended`, `lost`), heartbeat/end diagnostics, and the normal timestamps, soft delete, and `revision`. |
| `agent_session_events`   | Append-only normalized session events, idempotent by producer id, with a monotonic per-channel sequence. Stores reduced, redacted content only.                                                                                                                                                                                                                                                                                                                                                  |
| `agent_requests`         | Answerable requests — permissions, blocking questions, structured choices — with their decision window, waiter lease, resolution attribution, and revision CAS. A permission is one kind of request, not its own table.                                                                                                                                                                                                                                                                          |
| `agent_request_dismissals` | Per-member dismissal of a request's notification (ADR 0063): primary key `(agent_request_id, workspace_user_id)`, both cascading, with `dismissed_revision` and `dismissed_at`. A view preference only — it never changes the request, its delivery or who may answer it — and it applies only while the request still has `dismissed_revision`. A change appends an `agent_request` entity change with `changedFields: ["dismissal"]`. |

Rules that are contract, not implementation detail:

- **A control-plane launch channel carries a credential (ADR 0092).** A Codex objective launched
  in app-server mode creates its channel through `POST /api/objectives/{id}/session-channels` with
  `launch_kind = 'control_plane'`, `adapter_key = 'codex-app-server'`, `agent_identifier =
  'codex'`, state `preparing` and a scoped credential, so the supervisor can post before attach;
  attach binds it by objective. No other launch creates a channel. Binding never replaces a known
  `agent_identifier` with attach's `unknown` placeholder.
- **A protocol channel is correlation only (ADR 0065).** `ovld protocol ask` opens a channel with
  `launch_kind = 'protocol'`, state `online`, and null credential and lease columns when its
  session has none, so the question has a request row. Nothing can authenticate as it and the
  lease sweep never ends it. It grants and proves nothing about the session.
- **`agent_requests.details_json.delivery` is the answer's delivery record (ADR 0065)**:
  `{ attempt, failureCode, failureMessage }`. `attempt` starts at 1 and is the compare-and-set
  token of a redelivery; absent means attempt 1. `application_state` keeps the closed part
  (`pending`, `emitted`, `applied`, `not_applied`, `unknown`); a delivery outcome is written only
  for the current attempt while the state is `emitted`, and does not change `revision`. Starting
  a redelivery increments `revision`.
- **The scoped channel credential is stored hash-only**, scoped to exactly one channel. It may
  create events/requests, await resolutions, and heartbeat. It may
  not read other mission data, resolve a human decision, or perform normal mission mutations.
- **`native_session_id` is a correlation alias**, also copied to
  `agent_sessions.external_session_id`. It is never an authorization key, and the working
  directory is never a binding authority.
- **Raw native payloads are never persisted** — no transcripts or transcript paths, no raw tool
  input or output, no file contents, no environment variables. Stored summaries are bounded,
  redacted, and carry a `formatter_version` so a request stays interpretable after the formatter
  changes.
- **No derived capability tier is persisted.** A connector's static tier is derived from
  fixtures at build time; a session's effective capabilities live in `capabilities_json` on its
  channel.
- **Every channel/request mutation appends `entity_changes` in the same transaction**, and
  notable events additionally project a bounded `mission_events` row.
- `online` means a lease is being renewed, not that the model is generating; `lost` means the
  lease expired without a clean end and revokes the channel credential.
- **A channel is created before its session exists.** `session_id` is nullable and becomes
  unique only once protocol attach binds it; binding backfills the session id onto every
  pre-attach event and request in the same transaction. Events are idempotent by
  `(channel_id, adapter_key, producer_event_id)`, because delivery is at least once by design.
- **Ending or losing a channel revokes the credential and releases every open request** in
  the same transaction so a card cannot stay answerable after its session is gone.
- **Retirement (ADR 0146).** Migration `20261211170000_drop_agent_session_inputs` drops
  the retired session-input queue in both editions. Historical change-feed rows may still exist
  until ordinary retention prunes them.

## Realtime, REST, And Sync

### `entity_changes`

Canonical change feed for web realtime, REST polling, workers, and optional local client database sync.

Every service-layer mutation should append one or more `entity_changes` rows in the same transaction as the domain change. This table is the portable source of "what changed after cursor X".

| Column                    | Type         | Required | Notes                                                                                                                                                                        |
| ------------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seq`                     | ChangeSeq    | yes      | Monotonic per database. Primary cursor.                                                                                                                                      |
| `id`                      | Id           | yes      | Stable change ID for export/import.                                                                                                                                          |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                                                                                                                                                          |
| `project_id`              | Id           | no       | Denormalized filter.                                                                                                                                                         |
| `mission_id`              | Id           | no       | Denormalized filter.                                                                                                                                                         |
| `objective_id`            | Id           | no       | Denormalized filter.                                                                                                                                                         |
| `entity_type`             | text         | yes      | Domain type, not necessarily physical table.                                                                                                                                 |
| `entity_id`               | Id           | yes      | Changed entity ID.                                                                                                                                                           |
| `operation`               | text         | yes      | `insert`, `update`, `delete`, `restore`.                                                                                                                                     |
| `entity_revision`         | integer      | no       | New revision where applicable.                                                                                                                                               |
| `changed_fields_json`     | Json         | yes      | Field names or compact summary. No secrets. REST realtime projections expose array values as `EntityChangeDto.changedFields`; malformed or non-array values project as `[]`. |
| `actor_workspace_user_id` | Id           | no       | FK to `workspace_users`.                                                                                                                                                     |
| `actor_token_id`          | Id           | no       | FK to `user_tokens`.                                                                                                                                                         |
| `source`                  | text         | yes      | `cli`, `api`, `runner`, `worker`, `hook`, `migration`.                                                                                                                       |
| `occurred_at`             | TimestampUTC | yes      |                                                                                                                                                                              |

Indexes:

- Primary/unique `seq`.
- Unique `id`.
- `(workspace_id, seq)`.
- Partial `(project_id, seq)` where `project_id IS NOT NULL`, for project-filtered catch-up and project foreign-key maintenance.
- Partial `(mission_id)` where `mission_id IS NOT NULL`, for mission foreign-key maintenance.
- `(entity_type, entity_id, seq)`.

Usage:

- REST list/detail endpoints return records plus current revisions.
- REST sync endpoint can return visible committed changes after the client cursor, ordered by `seq`, up to the adapter's safe high-water mark.
- Web UI can receive changes over SSE/WebSocket backed by this table.
- SQLite adapter can poll by `seq`.
- Postgres adapter can additionally `NOTIFY` listeners after commit, but notifications are only wakeups; consumers still read through the commit-safe change-feed contract.
- Local client DB sync can store the last applied `seq` and request deltas.

The change feed should not contain raw token hashes, session key hashes, file contents, raw diffs, or attachment bytes.

Retention:

- Keep a `minimum_retained_seq` value available through the sync endpoint or database metadata.
- A client asking for `after < minimum_retained_seq` must receive a full-resync-required response.
- Pruning append-only tables such as `entity_changes`, `mission_events`, `hook_events`, and `audit_log` should be explicit maintenance, not silent normal writes.

### `sync_clients`

Optional registry for persistent local client databases or long-lived realtime consumers.

| Column              | Type         | Required | Notes                                             |
| ------------------- | ------------ | -------- | ------------------------------------------------- |
| `id`                | Id           | yes      |                                                   |
| `workspace_id`      | Id           | yes      | FK to `workspaces`.                               |
| `workspace_user_id` | Id           | no       | FK to `workspace_users`.                          |
| `label`             | text         | yes      |                                                   |
| `client_kind`       | text         | yes      | `web`, `desktop`, `mobile`, `local_db`, `worker`. |
| `last_seen_at`      | TimestampUTC | no       |                                                   |
| `metadata_json`     | Json         | yes      | No secrets.                                       |
| `created_at`        | TimestampUTC | yes      |                                                   |
| `updated_at`        | TimestampUTC | yes      |                                                   |
| `deleted_at`        | TimestampUTC | no       | Tombstone.                                        |
| `revision`          | integer      | yes      |                                                   |

### `sync_cursors`

Tracks delivered/applied cursors per client and stream.

| Column           | Type         | Required | Notes                                             |
| ---------------- | ------------ | -------- | ------------------------------------------------- |
| `id`             | Id           | yes      |                                                   |
| `workspace_id`   | Id           | yes      | FK to `workspaces`.                               |
| `sync_client_id` | Id           | yes      | FK to `sync_clients`.                             |
| `stream_key`     | text         | yes      | `workspace`, `project:<id>`, `mission:<id>`, etc. |
| `last_seq`       | ChangeSeq    | yes      | Last delivered/applied `entity_changes.seq`.      |
| `updated_at`     | TimestampUTC | yes      |                                                   |

Indexes:

- Unique `(sync_client_id, stream_key)`.

### `outbox_messages`

Durable side-effect queue for notifications, webhooks, index updates, or future hosted integrations. This is separate from `entity_changes`; the change feed is for state sync, while outbox messages are for effects.

| Column          | Type         | Required | Notes                                                   |
| --------------- | ------------ | -------- | ------------------------------------------------------- |
| `id`            | Id           | yes      |                                                         |
| `workspace_id`  | Id           | yes      | FK to `workspaces`.                                     |
| `topic`         | text         | yes      |                                                         |
| `payload_json`  | Json         | yes      | Secret-redacted.                                        |
| `status`        | text         | yes      | `pending`, `processing`, `sent`, `failed`, `cancelled`. |
| `available_at`  | TimestampUTC | yes      |                                                         |
| `attempt_count` | integer      | yes      |                                                         |
| `last_error`    | text         | no       |                                                         |
| `created_at`    | TimestampUTC | yes      |                                                         |
| `updated_at`    | TimestampUTC | yes      |                                                         |

Indexes:

- `(workspace_id, status, available_at)`.
- `(topic, created_at)`.

`topic = 'webhook.deliver.v1'` is the first consumer: one row per `(event × matching webhook_subscription)`, `payload_json = { subscriptionId, eventType, envelope }`.

The private `overlord.coordination.claude-wake.v1` topic (ADR 0180) keeps one wake per
eligible question, completion or execution failure. Its row ID is the stable wake ID.
The payload contains the orchestration ID, the request ID for completion or failure,
and the runner job ID and operation during processing. A server-set optional
`delivered: true` distinguishes accepted Delivery from failure for the fixed
alert text (ADR 0188). A retry retains the previous job ID. Processing and queue admission commit together. Owners see only a wake
status, with an uncertain result represented by a fixed error code on a failed row.

ADR 0181 stores the acting device target hint in agent session metadata
(`wakeTarget`). Pending and processing live intents add a route and grouping
digest to the private wake payload. The route pins the recipient session,
generation, optional worker request, owned target, connector and launch address
or local registration digest. Settlement removes this route. A sent row may
carry the fixed detail `held`, a failed row `polling`. Neither changes message
receipts. No message content is copied to the outbox or runner.

### `live_activity_push_tokens`

Private ActivityKit registration for one account-level Live Activity. This is an
operational table, not a user-facing notification history: neither activity IDs nor
APNs tokens appear in REST reads, change feeds, audit payloads, or logs.

| Column              | Type         | Required | Notes                                                                        |
| ------------------- | ------------ | -------- | ---------------------------------------------------------------------------- |
| `id`                | Id           | yes      |                                                                              |
| `profile_id`        | Id           | yes      | FK to `profiles`; the authenticated account that owns this activity.         |
| `activity_id`       | text         | yes      | Opaque ActivityKit activity identifier. Unique with `profile_id`.            |
| `push_token`        | text         | yes      | Opaque APNs ActivityKit token; private at rest.                              |
| `environment`       | text         | yes      | Closed set: `sandbox`, `production`. Selects the APNs host per registration. |
| `bundle_id`         | text         | yes      | App target that owns the token; forms the `…push-type.liveactivity` topic.   |
| `last_content_hash` | text         | no       | SHA-256 of the last visible snapshot sent to this activity.                  |
| `last_sent_at`      | TimestampUTC | no       | Supports five-minute coalescing of unchanged visible progress.               |
| `origin`            | text         | yes      | Closed set: `local`, `push_to_start`. Defaults to `local`.                   |
| `created_at`        | TimestampUTC | yes      |                                                                              |
| `updated_at`        | TimestampUTC | yes      |                                                                              |

Indexes:

- Unique `(profile_id, activity_id)`.
- `(profile_id)` for lifecycle fan-out.

Delivery is driven by durable `worker_jobs.type = 'overlord.live_activity.dispatch.v1'`.
Jobs carry only the target profile ID and are idempotently coalesced; the dispatcher
recomputes presentation state at delivery time and sends on the registration's own
`<bundle_id>.push-type.liveactivity` topic and `environment` host — the same
per-registration routing used by `live_activity_start_tokens` and `device_push_tokens`.
APNs signing credentials remain process configuration; host and topic are not. Invalid-token
APNs responses delete the matching registration. `origin = 'push_to_start'` records that
the row is the per-activity **update** token handed over after APNs remotely started the
activity; the presence of any row at all is what suppresses a second remote start for that
account.

### `live_activity_start_tokens`

Private ActivityKit **push-to-start** registration for one app install. A third
credential family, distinct from both tables around it: a push-to-start token is
scoped to the `(install, activity type)` pair, outlives every individual activity,
and is the only credential that may carry an `event: "start"` payload. Holding a row
here is the account's consent to desktop-initiated Live Activities; deleting it
withdraws that consent. Neither the tokens nor this table appear in REST reads,
change feeds, audit payloads, or logs.

| Column               | Type         | Required | Notes                                                                                             |
| -------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------- |
| `id`                 | Id           | yes      |                                                                                                   |
| `profile_id`         | Id           | yes      | FK to `profiles`; the single account this token currently belongs to.                             |
| `start_token`        | text         | yes      | Opaque ActivityKit push-to-start token; globally unique so re-registration reassigns the install. |
| `platform`           | text         | yes      | Closed set: `ios`.                                                                                |
| `environment`        | text         | yes      | Closed set: `sandbox`, `production`. Selects the APNs host per registration.                      |
| `bundle_id`          | text         | yes      | App target that owns the token; forms the `…push-type.liveactivity` topic.                        |
| `activity_type`      | text         | yes      | ActivityKit attributes type name sent as `attributes-type`.                                       |
| `app_version`        | text         | no       | Diagnostics only.                                                                                 |
| `last_registered_at` | TimestampUTC | yes      | Refreshed on every re-registration.                                                               |
| `last_started_at`    | TimestampUTC | no       | Supports the five-minute in-flight cooldown between remote starts.                                |
| `created_at`         | TimestampUTC | yes      |                                                                                                   |
| `updated_at`         | TimestampUTC | yes      |                                                                                                   |

Indexes:

- Unique `(start_token)`.
- `(profile_id)` for lifecycle fan-out.

Delivery is driven by durable `worker_jobs.type = 'overlord.live_activity.start.v1'`,
enqueued when an assigned mission enters execution and coalesced per profile. Jobs
carry only the target profile and triggering mission IDs. A start is skipped when the
account already holds any `live_activity_push_tokens` row, when no mission is running,
or while a previous start is still inside the cooldown. Invalid-token APNs responses
delete the matching registration.

### `device_push_tokens`

Private standard APNs device-token registration for one app install. Distinct from
`live_activity_push_tokens`: an ActivityKit token dies with its activity and is sent
on the `…push-type.liveactivity` topic, while a device token lives with the install
and is sent on the plain bundle-id topic as an `alert` or `background` push. The two
are never interchangeable. Neither device tokens nor this table appear in REST reads,
change feeds, audit payloads, or logs.

| Column               | Type         | Required | Notes                                                                              |
| -------------------- | ------------ | -------- | ---------------------------------------------------------------------------------- |
| `id`                 | Id           | yes      |                                                                                    |
| `profile_id`         | Id           | yes      | FK to `profiles`; the single account this token currently belongs to.              |
| `device_token`       | text         | yes      | Opaque APNs device token; globally unique so re-registration reassigns the device. |
| `platform`           | text         | yes      | Closed set: `ios`.                                                                 |
| `environment`        | text         | yes      | Closed set: `sandbox`, `production`. Selects the APNs host per registration.       |
| `bundle_id`          | text         | yes      | App target that owns the token; prevents cross-target delivery.                    |
| `app_version`        | text         | no       | Diagnostics only.                                                                  |
| `last_registered_at` | TimestampUTC | yes      | Refreshed on every re-registration.                                                |
| `last_sent_at`       | TimestampUTC | no       |                                                                                    |
| `created_at`         | TimestampUTC | yes      |                                                                                    |
| `updated_at`         | TimestampUTC | yes      |                                                                                    |

Indexes:

- Unique `(device_token)`.
- `(profile_id)` for lifecycle fan-out.

### `notification_preferences`

Per-account notification preferences. One row per `(profile_id, type, transport)`;
a missing row means that catalog descriptor's `defaultMode`. The reserved `(all, all)`
row is the master switch and suppresses notification transports only — Live Activity
delivery is unaffected. Migrations fan an existing category row out to every
catalog-eligible transport, preserving the user's chosen mode rather than narrowing it.

| Column       | Type         | Required | Notes                                                                                             |
| ------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------- |
| `id`         | Id           | yes      |                                                                                                   |
| `profile_id` | Id           | yes      | FK to `profiles`.                                                                                 |
| `type`       | text         | yes      | `all`, or a shared mission notification-catalog id. Retired conversation rows (`chat_needs_answer`, `chat_finished`) are retained for existing databases and excluded from the API. |
| `transport`  | text         | yes      | `all` for the master row, otherwise a catalog-eligible `apns`, `realtime`, or `in_app` transport. |
| `mode`       | text         | yes      | Closed set: `alert`, `silent`, `off`. The `(all, all)` row uses only `alert`/`off`.               |
| `created_at` | TimestampUTC | yes      |                                                                                                   |
| `updated_at` | TimestampUTC | yes      |                                                                                                   |

Indexes:

- Unique `(profile_id, type, transport)`.

Delivery is driven by the durable `notifications` rows below: each one is fanned out by a
`worker_jobs.type = 'overlord.notification.dispatch.v1'` job. The former
`overlord.push_notification.dispatch.v1` job type is retired (ADR 0157): nothing enqueues or
claims it, and the cutover migration cancelled any queued or running row while keeping it as
audit history. Jobs carry only ids; the
dispatcher recomputes the bounded alert presentation at delivery time and never stores
or transmits objective instructions, prompts, summaries, or event payloads. Invalid-token
APNs responses (`410 Unregistered`, `400 BadDeviceToken`) delete the matching registration.

### `notifications`

Durable, profile-addressed mission-notification history. `emitNotification()` writes one
row only when the mission currently has an active assigned owner; it uses that assignment
as the addressing rule, so unassigned missions never create notification rows. The row is
safe to expose to its recipient through the authenticated notification-history REST
surface and realtime change feed, but it contains no APNs token, instruction, prompt,
summary, question text, or raw mission-event payload. Soft dismissal preserves audit and
revision semantics while hiding the row from ordinary history reads.

| Column                 | Type         | Required | Notes                                                                                                                                          |
| ---------------------- | ------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | Id           | yes      |                                                                                                                                                |
| `workspace_id`         | Id           | yes      | FK to `workspaces`; provides change-feed tenancy.                                                                                              |
| `recipient_profile_id` | Id           | yes      | FK to `profiles`; exactly one recipient.                                                                                                       |
| `type`                 | text         | yes      | Core catalog id: `mission_awaiting_review`, `agent_question`, `mission_complete`, `mission_failed`, `agent_started`, or `returned_to_execute`. |
| `mission_id`           | Id           | yes      | FK to `missions`; delivery-time presentation is recomputed from this id.                                                                       |
| `objective_id`         | Id           | no       | FK to `objectives` when the lifecycle event is objective-specific.                                                                             |
| `created_at`           | TimestampUTC | yes      |                                                                                                                                                |
| `read_at`              | TimestampUTC | no       | Set by the recipient's revision-CAS read action.                                                                                               |
| `revision`             | integer      | yes      | Incremented for read and dismissal changes.                                                                                                    |
| `deleted_at`           | TimestampUTC | no       | Soft dismissal timestamp.                                                                                                                      |

Indexes:

- `(recipient_profile_id, deleted_at, created_at)` for history reads.
- `(workspace_id, mission_id)` for lifecycle inspection.

Dispatch is driven by durable `worker_jobs.type = 'overlord.notification.dispatch.v1'`.
Its payload carries only the notification id. The dispatcher rechecks the row and its
recipient at delivery, applies existing per-category APNs preference only to eligible
standard-push types, and appends `entity_changes.entity_type = 'notification'` for
realtime consumers. Standard device tokens remain separate from both ActivityKit token
families; Live Activities remain on their own job types and dispatcher.

### `webhook_subscriptions`

Workspace-scoped webhook subscription: which events an external endpoint receives, with what payload mode, signed with a per-subscription secret. Management is REST-only (`/api/webhooks*`); the enqueue helper reads active subscriptions when a matching event fires (see `Realtime Strategy` and `packages/core/service/webhook-events.ts`).

| Column                         | Type         | Required | Notes                                                                                                                                                                      |
| ------------------------------ | ------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Id           | yes      |                                                                                                                                                                            |
| `workspace_id`                 | Id           | yes      | FK to `workspaces`.                                                                                                                                                        |
| `project_id`                   | Id           | no       | FK to `projects`. `NULL` = all projects in the workspace.                                                                                                                  |
| `name`                         | text         | yes      |                                                                                                                                                                            |
| `endpoint_url`                 | text         | yes      | `https://` required unless the host matches the operator's internal-host allowlist (`OVERLORD_WEBHOOK_INTERNAL_HOSTS`; `localhost`/`127.0.0.1` implicit in Local edition). |
| `secret`                       | text         | yes      | `whsec_…`, stored raw (HMAC signing needs it back); revealed to the caller only at creation and on rotation.                                                               |
| `event_types_json`             | Json         | yes      | Array of webhook event-type strings (open vocabulary, see below).                                                                                                          |
| `payload_mode`                 | text         | yes      | `thin`, `full`.                                                                                                                                                            |
| `created_by_workspace_user_id` | Id           | yes      | FK to `workspace_users`. Payloads are hydrated through this actor's permissions — a subscription can never out-read its creator.                                           |
| `enabled`                      | boolean      | yes      |                                                                                                                                                                            |
| `disabled_reason`              | text         | no       | `manual`, `failures`, `owner_revoked`.                                                                                                                                     |
| `consecutive_failures`         | integer      | yes      |                                                                                                                                                                            |
| `last_success_at`              | TimestampUTC | no       |                                                                                                                                                                            |
| `last_failure_at`              | TimestampUTC | no       |                                                                                                                                                                            |
| `created_at`                   | TimestampUTC | yes      |                                                                                                                                                                            |
| `updated_at`                   | TimestampUTC | yes      |                                                                                                                                                                            |
| `deleted_at`                   | TimestampUTC | no       | Tombstone.                                                                                                                                                                 |
| `revision`                     | integer      | yes      |                                                                                                                                                                            |

Indexes:

- `(workspace_id, enabled)`.
- `(workspace_id, project_id)`.

### `webhook_delivery_attempts`

Per-attempt delivery log consumed by the management UI's delivery-log drawer. Append-only; not soft-deleted.

| Column              | Type         | Required | Notes                                             |
| ------------------- | ------------ | -------- | ------------------------------------------------- |
| `id`                | Id           | yes      |                                                   |
| `workspace_id`      | Id           | yes      | FK to `workspaces`.                               |
| `subscription_id`   | Id           | yes      | FK to `webhook_subscriptions`.                    |
| `outbox_message_id` | Id           | yes      | FK to `outbox_messages`.                          |
| `event_type`        | text         | yes      |                                                   |
| `attempt_number`    | integer      | yes      |                                                   |
| `response_status`   | integer      | no       |                                                   |
| `response_snippet`  | text         | no       | First ~1KB of the response body, secret-redacted. |
| `error`             | text         | no       |                                                   |
| `duration_ms`       | integer      | no       |                                                   |
| `attempted_at`      | TimestampUTC | yes      |                                                   |

Indexes:

- `(subscription_id, attempted_at)`.
- `(outbox_message_id)`.

## Account Connections

### `account_connections`

One external account connection. The connections module is the only writer and
the only reader of credentials. A connection is **organization-scoped**
(`knowledgebase`: owned by a profile inside one organization) or **profile-scoped**
(`everhour`, `github`: owned by the profile across organizations, `organization_id`
NULL); `CHECK ((provider = 'knowledgebase') = (organization_id IS NOT NULL))`.

| Column                       | Type         | Required | Notes                                                                                                   |
| ---------------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------- |
| `id`                         | Id           | yes      |                                                                                                         |
| `owner_profile_id`           | Id           | yes      | FK `profiles`, cascade.                                                                                 |
| `organization_id`            | Id           | no       | FK `organizations`, cascade. Null exactly for profile-scoped providers.                                 |
| `provider`                   | text         | yes      | Closed: `knowledgebase`, `everhour`, `github`.                                                          |
| `server_url`                 | text         | yes      | `https://` only; the configured MCP resource URL, `https://api.everhour.com`, or `https://github.com`.  |
| `credential_kind`            | text         | yes      | Closed: `oauth`, `api_key`. Default `oauth`.                                                            |
| `credential_format`          | text         | yes      | Closed: `connection-v1`. Default `connection-v1`. |
| `external_account_id`        | text         | no       | Upstream account identifier (Everhour user id, GitHub user id).                                         |
| `external_account_label`     | text         | no       | Upstream display name or login.                                                                         |
| `external_account_avatar_url`| text         | no       | Upstream avatar URL.                                                                                    |
| `granted_scopes_json`        | Json         | yes      | Granted OAuth scopes. Default `[]`.                                                                     |
| `last_validated_at`          | TimestampUTC | no       | Last successful upstream validation of the credential.                                                  |
| `state`                      | text         | yes      | Closed: `pending`, `connected`, `reauthorization_required`, `disconnected`.                             |
| `authorized_workspaces_json` | Json         | yes      | Provider workspace identifiers the grant can read. Default `[]`.                                        |
| `tool_policy_version`        | integer      | yes      | Retained assistant tool-policy version. Existing values stay stored.                                     |
| `assistant_write_scope`      | text         | yes      | Retained assistant setting. Closed: `per_request` (default), `all_workspaces`. |
| `credential_ciphertext`      | text         | no       | AES-256-GCM envelope; AAD and plaintext per `credential_format`. Required when `connected`; null when `disconnected`. |
| `credential_key_id`          | text         | no       | Key-ring id (current explicit key or the reserved `platform-<fingerprint>` id for the key derived from `BETTER_AUTH_SECRET`); null exactly when the ciphertext is null. |
| `credential_revision`        | integer      | yes      | Increments on every stored rotation.                                                                    |
| `access_expires_at`          | TimestampUTC | no       |                                                                                                         |
| `refresh_expires_at`         | TimestampUTC | no       |                                                                                                         |
| `refresh_lock_owner`         | text         | no       | Serialized refresh lease holder.                                                                        |
| `refresh_lock_until`         | TimestampUTC | no       | Lease expiry; a rotated token is persisted before the lease is released.                                |
| `last_refreshed_at`          | TimestampUTC | no       |                                                                                                         |
| `last_error_code`            | text         | no       | Sanitized code only.                                                                                    |
| `connected_at`               | TimestampUTC | no       |                                                                                                         |
| `disconnected_at`            | TimestampUTC | no       | Required when `disconnected`.                                                                           |
| `created_at` / `updated_at`  | TimestampUTC | yes      |                                                                                                         |
| `revision`                   | integer      | yes      |                                                                                                         |

Indexes: unique `(owner_profile_id, organization_id, provider, server_url) WHERE state <> 'disconnected'`; unique `(owner_profile_id, provider, server_url) WHERE state <> 'disconnected' AND organization_id IS NULL` (NULLs are distinct in the first index); unique `(provider, external_account_id) WHERE provider = 'github' AND state <> 'disconnected' AND external_account_id IS NOT NULL`; `(refresh_lock_until) WHERE refresh_lock_owner IS NOT NULL`.

The AES-256-GCM `v1` envelope uses the binding
`overlord:account-connection:v1:<owner>:<organization or ->:<provider>:<id>`
over `{accessToken, refreshToken}` for OAuth or `{apiKey}` for an API key.
Migration `20261211200000_retire_legacy_credentials` authenticates and re-seals
remaining personal credentials, then removes their legacy stores and the
plaintext Everhour workspace-key column in the same transaction. The schema
rejects retired format and key identifiers. See ADR 0152.

### `account_connection_authorizations`

Pending OAuth authorization-code attempts. `state_hash` is unique and single-use
(`consumed_at`); `pkce_verifier_ciphertext` is encrypted; `return_to` is closed
(`mobile`, `web`); `expires_at` bounds the attempt. FK `connection_id` →
`account_connections`, cascade. Expired rows may be purged. Nullable `return_url` holds a
return target validated when the attempt started: an absolute URL set only by a legacy compatibility alias (GitHub: an allowed browser origin or `overlord://github/callback`), or a relative web `returnPath` (starts with `/`, not `//`). Profile-scoped attempts (GitHub) seal the PKCE verifier under the provider's write key with AAD `overlord:account-connection-authorization:v1:<owner>:-:<connection>:<attempt>`.

## Retained Assistant Conversation Storage

The legacy assistant was retired in ADR 0164. The SQLite and Postgres schemas and
applied migrations are retained. The application no longer reads or writes these
tables or projects their content through an API. Existing owner and organization
deletion cascades remain in force. Drafts created through the former assistant
remain ordinary missions and may carry a historical `created_from_chat_thread_id`.

The following table definitions describe the retained storage and its constraints.

### `chat_threads`

| Column                      | Type         | Required | Notes                                                                                               |
| --------------------------- | ------------ | -------- | --------------------------------------------------------------------------------------------------- |
| `id`                        | Id           | yes      |                                                                                                     |
| `owner_profile_id`          | Id           | yes      | FK `profiles`, cascade.                                                                             |
| `organization_id`           | Id           | yes      | FK `organizations`, cascade.                                                                        |
| `title`                     | text         | yes      | ≤ 200 characters; default empty until generated.                                                    |
| `title_source`              | text         | yes      | Closed: `pending`, `generated`, `user`.                                                             |
| `archived_at`               | TimestampUTC | no       | Archive state; there is no thread deletion in milestone one.                                        |
| `last_activity_at`          | TimestampUTC | yes      | List ordering.                                                                                      |
| `last_event_seq`            | ChangeSeq    | yes      | Event sequence allocator; `chat_events.seq` must equal it on insert.                                |
| `retained_from_seq`         | ChangeSeq    | yes      | Oldest replayable sequence; `≤ last_event_seq + 1`. Advanced by retention.                          |
| `authorization_revision`    | integer      | yes      | Incremented on any source-access invalidation; Create validates it inside its transaction.          |
| `created_at` / `updated_at` | TimestampUTC | yes      |                                                                                                     |
| `revision`                  | integer      | yes      | Rename/archive CAS.                                                                                 |

Index: `(owner_profile_id, organization_id, archived_at, last_activity_at DESC)`.

### `chat_messages`

`thread_id` (cascade), closed `role` (`user`, `assistant`), closed `state`
(`streaming`, `complete`, `interrupted`; user messages are always `complete`),
`blocks_json` (rendered blocks, each with a text fallback), `run_id` (FK `chat_runs`,
set null), `answers_question_id` (FK `chat_questions`, set null), `client_request_id`
(user messages only), `dependency_set_id`, `invalidated_at`, timestamps, `revision`.
Unique `(thread_id, client_request_id)` makes submission idempotent per owner and
thread. Index `(thread_id, created_at, id)`.

### `chat_diagnostics`

`thread_id` (text, required, FK chat_threads cascade), `seq` (positive
integer), composite primary key `(thread_id, seq)`; nullable soft `run_id` and
`attempt_id`; required `kind` (open text), `payload_json` (JSON; SQLite text,
Postgres jsonb), `created_at` (TimestampUTC). Index `(run_id, seq)`.
Append-only observations allocated under the thread row lock; full SDK messages,
chunks, responses, errors and raw event/run/attempt/tool transitions. No payload
redaction/truncation or event-retention deletion. Owner-only diagnostic reads are
an explicit exception to ordinary source projection; history cascades on thread
or profile deletion and is never indexed or sent to shared channels.

Open payloads also admit numeric `performance.attempt` observations and SDK timing/
size metadata. These use the same ordering/privacy/cascade rules, add no columns,
and do not replace or suppress any raw observation. Timing collection is bounded
per attempt and independent of the browser display setting.

### `chat_runs`

| Column                   | Type         | Required | Notes                                                                                                        |
| ------------------------ | ------------ | -------- | ------------------------------------------------------------------------------------------------------------ |
| `id`                     | Id           | yes      |                                                                                                              |
| `thread_id`              | Id           | yes      | FK `chat_threads`, cascade.                                                                                  |
| `trigger_message_id`     | Id           | no       | FK `chat_messages`, cascade. Null only for a Continue run.                                                   |
| `continued_from_run_id`  | Id           | no       | FK `chat_runs`, set null. Unique when present: a run is continued at most once.                              |
| `state`                  | text         | yes      | Closed: `queued`, `running`, `waiting_user`, `completed`, `failed`, `cancelled`.                             |
| `outcome`                | text         | no       | Closed `answered`, `allowance_exhausted`; present exactly when `completed`.                                  |
| `failure_code`           | text         | no       | Closed run failure codes; present exactly when `failed`.                                                     |
| `current_fence`          | integer      | yes      | Monotonic; incremented by every claim.                                                                       |
| `active_attempt_id`      | Id           | no       | Soft pointer to the leased attempt; null unless `running`.                                                   |
| `tool_call_count`, `active_processing_ms`, `gathered_content_bytes` | integer | yes | Usage against the run allowance (`active_processing_ms` excludes `waiting_user`).        |
| `limits_json`            | Json         | yes      | Effective limits snapshot.                                                                                   |
| `knowledgebase_write_json` | Json       | no       | `{connectionId, workspace}` the user authorized this run to write to; null for a research-only run. Copied to a Continue run. |
| `cancel_requested_at`    | TimestampUTC | no       |                                                                                                              |
| `completed_at`           | TimestampUTC | no       | Present exactly for `completed`, `failed`, `cancelled`.                                                      |
| `created_at` / `updated_at` | TimestampUTC | yes   |                                                                                                              |
| `revision`               | integer      | yes      |                                                                                                              |

Indexes: unique `(thread_id) WHERE state IN ('queued','running','waiting_user')` (one
unfinished run per thread); unique `(continued_from_run_id)` where present;
`(thread_id, created_at)`; `(state, updated_at) WHERE state IN ('queued','running')`.

### `chat_run_attempts`

`run_id` (cascade), `attempt_number` and `fence` (each unique per run), closed `state`
(`leased`, `released`, `succeeded`, `failed`, `fenced`, `cancelled`), closed
`recovery_mode` (`initial`, `checkpoint`, `fresh_generation`), `provider`, `model`,
`config_digest`, `lease_owner` and `lease_expires_at` (required while `leased`),
`failure_code`, `started_at`, `ended_at` (required unless `leased`). Unique
`(run_id) WHERE state = 'leased'` allows one active attempt per run; index
`(lease_expires_at) WHERE state = 'leased'` drives lease recovery.

### `chat_provider_checkpoints`

One private provider checkpoint per run (`run_id` primary key, cascade): `attempt_id`,
`fence`, `schema_version`, `provider`, `model`, `config_digest`, closed `phase`
(`tool_requested`, `tool_results_joined`), `payload_json` (provider response parts
verbatim with signatures, pending calls in order; Gemini schema 2 also holds selected
relevance families and the exact ordered declaration manifest/digest for historical call
validation, never authorization), `dependency_set_id`,
`invalidated_at`, timestamps, `revision`. Reuse requires matching version, model, and
digest plus reauthorized dependencies. Deleted once the run completes.

### `chat_tool_calls`

`run_id` and `attempt_id` (cascade), globally unique `operation_id` (the runner-queue
idempotency key, reused on re-execution), `turn_index` and `call_order` (unique per
run), `provider_call_id`, `tool_id`, `policy_version`, sanitized `arguments_json`,
closed `state` (`requested`, `executing`, `completed`, `failed`, `cancelled`),
`executions`, bounded private `result_json` with `result_bytes`/`result_truncated`,
`error_code`, `requested_fence`, `writer_fence` (≥ requested; the fence of the last
writer), `dependency_set_id`, timestamps, `completed_at` (exactly for terminal states).

### `chat_source_refs`, `chat_dependency_sets`, `chat_dependency_set_members`

`chat_source_refs` holds one row per distinct source a thread used: closed
`source_kind` (`knowledgebase`, `overlord`, `repository`), `scope_key` (unique per
thread; e.g. `kb:<connection>:<workspace>:<node>`, `overlord:mission:<id>`,
`repo:<target>:<project>:<resource>:<path>`), optional soft scope ids, `connection_id`
(FK, set null), `locator_json`, `source_revision`, closed `access_state`
(`authorized`, `revoked`, `unknown`), and `access_checked_at`.

`chat_dependency_sets` are immutable, per-thread, content-addressed (`digest` unique
per thread) sets of source refs; members live in `chat_dependency_set_members`
(primary key `(dependency_set_id, source_ref_id)`, index `(source_ref_id,
dependency_set_id)` for revocation fan-out). A derived row (message, summary,
question, tool call, checkpoint, event, proposal revision) points at the conservative
union of every source supplied to its generation, including inherited ones.
`invalidated_at` marks a set whose sources are no longer authorized.

### `chat_evidence`, `chat_thread_summaries`

`chat_evidence` records bounded excerpts with `source_ref_id` (cascade), optional
`run_id`/`tool_call_id`, `label`, `excerpt`/`excerpt_truncated`, `source_revision`, and
`observed_at`. `chat_thread_summaries` holds revisioned compact summaries
(`summary_revision` unique per thread) with `covers_through_message_id`,
`dependency_set_id`, and `invalidated_at`. `covers_through_message_id` is the last
message (by `(created_at, id)` order) the summary generation read; it never moves
backwards across revisions (coo:1127.158y).

### `chat_questions`

`thread_id`, `run_id` (cascade), `ordinal` (unique per run; notifications dedupe on
it), closed `state` (`open`, `answered`, `superseded`, `cancelled`), `prompt`,
`options_json`, `allow_free_text`, `answer_message_id`, `dependency_set_id`,
`answered_at` (exactly when answered), timestamps, `revision`. Unique
`(run_id) WHERE state = 'open'`.

### `chat_events`

Append-only private event log. `thread_id` (cascade), `seq` (unique per thread; must
equal `chat_threads.last_event_seq` at insert, so storage is gap-free), closed `kind`
(the `ChatEventKind` set), `run_id` (set null), soft `attempt_id` and `fence`
(both present or both null; a fenced insert must carry the current fence),
`payload_json` (the DTO projection at write time), `dependency_set_id`, `created_at`.
Updates are rejected. Retention deletes rows below `chat_threads.retained_from_seq`.

### `chat_work_proposals`, `chat_work_proposal_revisions`

A proposal (`thread_id` cascade, closed `state` `open`/`created`/`cancelled`,
`current_revision`, `created_by_run_id`) has frozen revisions keyed
`(proposal_id, proposal_revision)`: `spec_json` (mission groups with explicit project
ids, titles, ordered objectives, resource keys, acceptance criteria, evidence ids,
dependencies, and frozen agent/model/reasoning selections with their source),
`responsible_profile_id`, `run_id`, `dependency_set_id`, `invalidated_at`,
`created_at`. Updating `spec_json`, `responsible_profile_id`, or `proposal_revision`
is rejected; only `invalidated_at` may change.

### `chat_work_receipts`, `chat_work_receipt_missions`

`chat_work_receipts` is the durable Create receipt: unique `proposal_id` (one creation
per proposal), FK `(proposal_id, proposal_revision)` to the frozen revision, unique
`(owner_profile_id, client_request_id)`, `request_digest`, the validated
`authorization_revision`, `created_at`. `chat_work_receipt_missions` lists created
missions in order (`(receipt_id, position)` primary key, globally unique `mission_id`,
soft `project_id`/`workspace_id`, `objective_ids_json`). Written in the same
transaction as the missions; replays return them unchanged.

### `chat_presence`, `chat_event_acks`

`chat_presence` (primary key `(thread_id, client_id)`): closed `platform` (`ios`,
`web`, `desktop`), `expires_at` (renewed; default TTL 30 s), `released_at`. A client is
foreground on a thread only while `released_at IS NULL AND expires_at > now`.
`chat_event_acks` (primary key `(thread_id, client_id)`): `acked_seq` is monotonic
(decreases are rejected), `acked_at`. Acknowledgements are rendered-event receipts, not
replay cursors.

### `chat_notifications`

One row per qualifying run transition, serving as durable candidate, dispatch job,
and history entry.

| Column                      | Type         | Required | Notes                                                                                           |
| --------------------------- | ------------ | -------- | ----------------------------------------------------------------------------------------------- |
| `id`                        | Id           | yes      |                                                                                                 |
| `owner_profile_id`          | Id           | yes      | FK `profiles`, cascade; must equal the thread owner (trigger).                                  |
| `organization_id`           | Id           | yes      | FK `organizations`, cascade; must equal the thread organization.                                |
| `thread_id`, `run_id`       | Id           | yes      | FKs, cascade; the run must belong to the thread.                                                |
| `question_id`               | Id           | no       | FK `chat_questions`, cascade; present exactly for `chat_needs_answer` and on the same run.      |
| `type`                      | text         | yes      | Closed: `chat_needs_answer`, `chat_finished`.                                                   |
| `transition_key`            | text         | yes      | `question:<ordinal>` or `terminal:<state>`.                                                     |
| `event_seq`                 | ChangeSeq    | yes      | The transition's event; a foreground acknowledgement at or after it suppresses.                 |
| `state`                     | text         | yes      | Closed: `pending`, `suppressed`, `dispatching`, `dispatched`, `cancelled`, `failed`.            |
| `due_at`                    | TimestampUTC | yes      | Transition time plus the grace period (default 5 s).                                            |
| `attempt_count`, `max_attempts` | integer  | yes      | Dispatcher retries.                                                                             |
| `locked_by`, `locked_until` | text / TimestampUTC | no | Required while `dispatching`.                                                                  |
| `suppressed_by_client_id`, `suppressed_at` | text / TimestampUTC | no | `suppressed_at` exactly when `suppressed`.                                         |
| `dispatched_at`             | TimestampUTC | no       | Exactly when `dispatched`.                                                                      |
| `thread_title`              | text         | no       | Bounded (≤ 80) sanitized title captured at dispatch; never transcript content.                  |
| `read_at`                   | TimestampUTC | no       | Only on dispatched rows.                                                                        |
| `last_error`                | text         | no       | Sanitized.                                                                                      |
| `created_at` / `updated_at` | TimestampUTC | yes      |                                                                                                 |
| `deleted_at`                | TimestampUTC | no       | Soft dismissal from history.                                                                    |
| `revision`                  | integer      | yes      | Read/dismiss CAS.                                                                               |

Indexes: unique `(owner_profile_id, thread_id, run_id, type, transition_key)`;
`(state, due_at) WHERE state IN ('pending','dispatching')`;
`(owner_profile_id, organization_id, deleted_at, dispatched_at DESC) WHERE state = 'dispatched'`;
`(thread_id, state, event_seq)`. Unread count is dispatched, non-deleted rows with
`read_at IS NULL`. This table does not use `worker_jobs` (whose rows require a
workspace) and is independent of the mission `notifications` table.

## Search

### `search_documents`

Portable search indexing table. Adapters can replace or augment this with SQLite FTS5 or Postgres `tsvector`. Every searchable document maps back to a mission via `mission_id`, so mission search always returns missions while ranking aggregates content across all source entity types. Delivery documents retain their source `entity_id`; grouped v3 retrieval joins that identity so an objective or delivery can be returned beneath its mission anchor.

| Column            | Type         | Required | Notes                                                                                                                                                                          |
| ----------------- | ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`              | Id           | yes      |                                                                                                                                                                                |
| `workspace_id`    | Id           | yes      | FK to `workspaces`.                                                                                                                                                            |
| `project_id`      | Id           | no       | FK to `projects`.                                                                                                                                                              |
| `mission_id`      | Id           | yes      | Owning mission. For `entity_type = 'mission'` this equals `entity_id`; for objectives, events, and deliveries it is the parent mission so all documents aggregate per mission. |
| `entity_type`     | text         | yes      | Closed core vocabulary: `mission`, `objective`, `event`, `delivery`.                                                                                                           |
| `entity_id`       | Id           | yes      |                                                                                                                                                                                |
| `title`           | text         | no       |                                                                                                                                                                                |
| `body_text`       | text         | yes      | Redacted searchable text.                                                                                                                                                      |
| `content_hash`    | text         | no       | Hash of indexed title/body/source metadata for incremental reindex.                                                                                                            |
| `source_revision` | integer      | no       | Source entity revision indexed.                                                                                                                                                |
| `metadata_json`   | Json         | yes      | Filter fields.                                                                                                                                                                 |
| `indexed_at`      | TimestampUTC | yes      | Time the stored search projection was last inserted or changed, including a scope or source revision change. |

Indexes:

- Unique `(workspace_id, entity_type, entity_id)`.
- `(workspace_id, project_id, entity_type)`.
- `(mission_id)` for per-mission aggregation and cascade cleanup.
- Adapter full-text index on `title` and `body_text`.

Mission search should support:

- Exact lookup by `display_id`.
- Ranked text search over title, display ID, objective text, and mission-event summaries. Delivery text is indexed and returnable on the v3 grouped surface. V1 searches the mission, objective, and event corpus.
- V3 filters for stable project UUIDs, resource-key names, status types, and an
  explicit date field (`createdAt`, `updatedAt`, or `dueDatetime`) with inclusive `from` and
  exclusive `to`. `updatedAt` is the default field only when either range bound
  is supplied; there is no implicit date eligibility window.
- A bounded result limit suitable for protocol `search`.

V3 search fans out only inside one selected organization over the request's
pre-resolved `authorizedWorkspaces`. It performs per-workspace RBAC, derives
`resourceKeys` through an `EXISTS` join to live objectives, and joins workspaces
and projects for labels rather than denormalizing mutable names or multi-valued
resource keys. Per-workspace quota is `floor(globalCap / workspaceCount)` with
the remainder assigned by ascending workspace UUID; unused quota is never
redistributed. The versioned response reports `appliedFilters`,
`totalMatchedBeforeLimit`, and per-workspace matched/returned counts.

Ranking aggregates per-document relevance into one score per mission with `max(documentScore)` plus a bounded corroboration bonus, never an unbounded sum. The reference implementation weights the title column above the body and weights source kinds by importance (mission title > objective > delivery > event), fuses text rank with recency, and sorts exact display-id and exact-title matches ahead of the fused ranking, so a query that hits a mission's title outranks chatter in its events.

V3 retrieval selects `entity_id` so matching objectives and deliveries are identifiable. SQLite joins `search_documents` from `search_documents_fts.rowid` rather than adding `entity_id` to the FTS virtual table. Each workspace fetch is `ORDER BY doc_score DESC LIMIT 500`; when that cap is hit, `truncatedCandidates` is true and envelope counts are lower bounds. Entity weights are mission 3.0, objective 2.0, delivery 1.5, event 1.0. Child matches inside a group are ranked `docScore + 0.15 * missionScore` and capped by `matchesPerResult`. Events remain corroboration-only.

The index is maintained by adapter triggers, not application writes: insert/update/delete on `missions`, `objectives`, `mission_events`, and `deliveries` keep `search_documents` (and the adapter full-text index) in sync, and a soft delete of a mission removes every document for that mission so deleted missions never surface. Workspace moves first remove the old workspace's document and then upsert the new one. Delivery rows are omitted once soft-deleted. `content_hash` and `source_revision` allow incremental reindexing instead of blind rebuilds.

An update that leaves the stored title, body, scope, and source revision identical
leaves `indexed_at` intact. A live document still records the current source
revision when only that revision changes. Adapters may reuse the existing
full-text projection when indexed text is identical.

Mission document bodies concatenate the title/display ID with `constraints_text`, `output_format_text`, and `notes_text`. `notes_text` remains excluded from attach/load context and prompt assembly, but is searchable by every authorized caller, including agents. Delivery document bodies concatenate `summary`, `verification_summary`, `follow_up_notes`, and only `deliveryReport.agentReport.humanActions`, `knownRisks`, `deferredWork` (each item's `title`, `change`, `location`, and `doneWhen`; the `20261024140100_deferred_work_structured_cutover` migration recreated the delivery triggers and cleared historical string items), `assumptions`, and each `tradeoffsMade[].decision`; adapters cap that resulting body at 20,000 characters. Text beyond that cap is not searchable. Artifacts are not indexed.

- **SQLite** implements the full-text index as an external-content FTS5 virtual table (`search_documents_fts`) over `search_documents`, with `mission_id`/`entity_type` carried as `UNINDEXED` columns so a single `bm25()`-ranked query can return and weight missions. V3 child identity comes from joining `search_documents` on `rowid`, not from adding `entity_id` to the virtual table.
- **Postgres** implements it as a generated `tsvector` column with a GIN index and `plpgsql` sync triggers; trigram indexes and a stable search RPC may be added as adapter details.

## Audit And Migrations

### `audit_log`

Security and administration audit log. Mission workflow history remains in `mission_events`.

| Column                    | Type         | Required | Notes                                   |
| ------------------------- | ------------ | -------- | --------------------------------------- |
| `id`                      | Id           | yes      |                                         |
| `workspace_id`            | Id           | yes      | FK to `workspaces`.                     |
| `actor_workspace_user_id` | Id           | no       | FK to `workspace_users`.                |
| `actor_token_id`          | Id           | no       | FK to `user_tokens`.                    |
| `action`                  | text         | yes      | Permission/action name.                 |
| `resource_type`           | text         | no       |                                         |
| `resource_id`             | Id           | no       |                                         |
| `result`                  | text         | yes      | `allowed`, `denied`, `failed`.          |
| `reason`                  | text         | no       | Machine-readable denial/failure reason. |
| `metadata_json`           | Json         | yes      | Secret-redacted.                        |
| `created_at`              | TimestampUTC | yes      |                                         |

Indexes:

- `(workspace_id, created_at)`.
- `(actor_workspace_user_id, created_at)`.
- `(resource_type, resource_id, created_at)`.
- `(workspace_id, action, created_at)`.
- `(workspace_id, result, created_at)`.

### `schema_migrations`

Adapter migration history.

| Column             | Type         | Required | Notes                                |
| ------------------ | ------------ | -------- | ------------------------------------ |
| `version`          | text         | yes      | Migration ID.                        |
| `adapter`          | text         | yes      | `sqlite`, `postgres`, etc.           |
| `component`        | text         | yes      | `core` or `ext:<extension-name>`.    |
| `contract_version` | text         | yes      | Schema contract version implemented. |
| `checksum`         | text         | yes      | Migration checksum.                  |
| `applied_at`       | TimestampUTC | yes      |                                      |

Indexes:

- Primary key `(adapter, component, version)`.

Migration rules:

- Core migration versions should be zero-padded or timestamped strings with a total lexical order.
- Extension migrations use `component = 'ext:<extension-name>'` and must not write to core tables except through documented extension points.
- The runner looks up an applied migration by adapter, component and version,
  and checks its recorded checksum. Extension migrations are recorded directly
  under their filename-derived component. The runner does not reassign rows
  from the core ledger.
- Every SQLite runner holds a cross-process lock while it reads the ledger and
  applies migrations. A second process waits, then finds the versions recorded
  and skips them. The lock is an exclusive transaction on the empty SQLite file
  `<database file>.migrate-lock`. It ends when its holder exits or crashes. The
  file stays in place and must not be deleted while a process may be migrating.
  In-memory databases take no lock.
  See [ADR 0195](../decisions/0195-serialize-sqlite-migrations.md).
- Extension-owned tables must use a reserved prefix such as `ext_<extension_name>_`.
- Migrations are forward-only by default. Recovery should use backup/restore or a new corrective migration.

Both adapters dispatch runtime finalizers through the same registry after the
associated SQL succeeds and before inserting the ledger row. Migration
`20260819090000` relies on its runtime step to create project statuses and
rewire dependent records on both adapters. SQLite also relies on the runtime
step for `20260819100000` to establish the `next` status type. The mission
items backfill remains part of `20261115120000`.
See [ADR 0154](../decisions/0154-retire-legacy-migration-helpers.md).

## Controlled Vocabularies

The schema stores controlled vocabularies as text for portability, but allowed values and transitions are part of this contract. Extensions may add values only where marked open.

Closed values:

- `project_statuses.type`: `draft`, `next`, `execute`, `review`, `complete`, `blocked`, `cancelled`.
- Default status mapping: `draft -> draft`, `next-up -> next`, `execute -> execute`, `review -> review`, `complete -> complete`, `blocked -> blocked`, `cancelled -> cancelled`.
- `objectives.state`: `draft`, `submitted`, `launching`, `executing`, `pending_delivery`, `complete`.
- `user_tokens.scope`: `full`, `mission_lifecycle`, `project_automation`. A token-created mission keeps `created_by_kind` as the creating actor's class; the token itself is recorded on `missions.created_by_token_id` / `created_by_token_label`.
- `objectives.title_source`, `objectives.summary_source`: `generated`, `agent`, `user` (null: provenance not known / no description). `objectives.title_status`, `objectives.summary_status`: `pending`, `failed`. `objectives.summary_request_kind`: `automatic`, `explicit`. `objectives.instruction_author_kind`: `human`, `agent`, `automation`. `objectives.summary_failure_code`: `provider_unavailable`, `provider_error`, `invalid_output`, `unfaithful_output` (ADR 0057).
- `mission_items.kind`: `risk`, `human_action`, `suggestion`. `mission_items.status`: `open`, `done`, `dismissed`, `superseded`. `mission_items.resolved_by_kind`: `person`, `agent`. `mission_items.outcome`: `mission_created`, `objective_added` (ADR 0060).
- `mission_summaries.status`: `pending`, `composed`, `fallback`. `mission_summaries.generated_by`: `deterministic`, `gemini`, `agent` (`agent` added in v173, ADR 0060).
- `missions.created_by_kind`, `objectives.created_by_kind`: `human`, `agent`, `automation`. `human` is the default and covers every pre-provenance row; `agent` is the protocol surface (CLI-forwarded agent commands, connector harness, MCP); `automation` is Overlord itself creating a row with no actor in the loop, such as scheduled-mission regeneration. The companion `created_by_agent` identifier stays **open** (see connector identifiers below).
- `execution_requests.status`: `queued`, `claimed`, `launching`, `launched`, `failed`, `cleared`, `cancelled`, `expired`, `delegated` (ADR 0171).
- `run_queue_entries.state`: `waiting`, `blocked`, `dispatched`, `running`.
- `agent_sessions.delivery_state`: `not_delivered`, `delivered`, `pending_redelivery`.
- `mission_events.type`: `update`, `user_follow_up`, `alert`, `discussion_summary`, `decision`, `ask`, `answer`, `permission_request`, `delivery`, `execution_requested`, `awaiting_approval`, `status_change`.
- `permission_requests.status`: `requested`, `approved`, `denied`, `expired`, `not_required`.
- `idempotency_keys.status`: `in_progress`, `completed`, `failed`.
- `audit_log.result`: `allowed`, `denied`, `failed`.
- `workspace_invitations.status`: `pending`, `accepted`, `revoked`, `expired`.
- Announcement board (ADRs 0134, 0135): `announcements.state`: `active`, `closed`. `announcement_claims.kind`, `announcement_claim_retirements.kind`: `version`, `adr`. `announcement_claims.status`: `active`, `withdrawn`, `fulfilled`, `released`, `retired`. `announcement_claim_retirements.reason`: `stale`, `number_occupied`; `announcement_claim_retirements.convention`: `semver_per_change`, `repository_rule`.
- Retained assistant conversation storage vocabularies: `chat_runs.state`, `chat_runs.outcome`, `chat_runs.failure_code`, `chat_run_attempts.state`, `chat_run_attempts.recovery_mode`, `chat_messages.role`, `chat_messages.state`, `chat_questions.state`, `chat_tool_calls.state`, `chat_events.kind`, `chat_work_proposals.state`, `chat_source_refs.source_kind`, `chat_source_refs.access_state`, `chat_presence.platform`, `chat_notifications.type`, `chat_notifications.state`, `account_connections.provider`, `account_connections.state`, `account_connections.credential_kind` and `account_connections.credential_format`, with the values in the "Assistant Conversations" section and [conformance.md](../conformance.md) "Controlled Vocabularies".
- `role_assignments.role_key` (core, non-extension values; see `auth/src/rbac/types.ts` `Role` enum and `overlord.rbac.toml`): `ADMIN`, `MANAGER`, `MEMBER`, `PUBLIC`. `MANAGER` grants everything `MEMBER` does plus `workspace:update` and project management, and may invite/remove/promote other members up to (but not including) `ADMIN`; only `ADMIN` may grant or revoke `ADMIN` itself.

Open extension values:

- `workspaces.kind`, `profiles.kind`, `execution_targets.type`, `project_resources.type`, `storage_buckets.storage_backend`, `artifacts.type`, `mission_events.source`, `entity_changes.entity_type`, `entity_changes.source`, `outbox_messages.topic`, `worker_jobs.type` (including core-documented `overlord.coordination.question.due.v1` (payload `{ messageId }` only, ADR 0177), `overlord.delivery.compose.v1`, `overlord.mission.summary.compose.v1` and `overlord.objective.brief.compose.v1`), RBAC permission names, connector identifiers, and `webhook_subscriptions.event_types_json` values (the webhook event catalog).
- `execution_targets.type` documents `local` and `virtual` as core values. No surface realizes a `virtual` target (ADR 0145).
- Virtual execution target open vocabularies: `execution_target_registrations.gateway_key` (namespaced adapter key, e.g. `racecar` — **not** an `execution_targets.type`), `execution_target_registrations.health` (`healthy`, `degraded`, `unreachable`, `unknown`), `project_resource_sources.source_kind` (`git`, `local_checkout`, `source_bundle`, …), `execution_request_observations.kind` (`progress`, `launch`, `failure`, `lifecycle_resource`, …), `execution_request_grants.kind` (`launch`, `attachment`, `download`, `credential_reference`, …), `execution_requests.failure_code` (typed, e.g. `source_incompatible`), `execution_requests.failure_phase` (`claim`, `source`, `environment`, `launch`, …), and `mission_target_resources.kind` (`car`, `environment`, `run`, …).
- Private mailbox kinds (decoded `orchestration_messages.kind_base64`, ADR 0176): `note`, `question`, `answer`, `guidance` and `intervention_request`, and `completion` for rows Overlord writes (ADR 0187). Reads preserve other values and clients treat them as notes.
- Extension values must be namespaced unless they are accepted into core documentation.
- `execution_requests.status` remains the **closed** vocabulary above and is **not** extended by virtual targets: preparation and realization are recorded as append-only `execution_request_observations`, not as new statuses.

### Webhook event catalog

`webhook_subscriptions.event_types_json` draws from a namespaced, versioned event vocabulary that is deliberately **separate** from the closed `mission_events.type` enum, so new webhook event types never require a contract version bump for the _value_ itself (only for the table/endpoint machinery, which already shipped in version `1`). Core-documented values as of version `1`:

| Event type               | Fires when                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `mission.delivered`      | `deliverSession()` commits (also `record-work`).                                             |
| `mission.status_changed` | A mission moves between its project's `project_statuses`, including REST-driven board moves. |
| `objective.completed`    | An objective reaches `complete`, including manual completion.                                |
| `mission.blocked`        | An agent posts an `ask`.                                                                     |
| `mission.unblocked`      | A deliverable blocking question is resolved.                                                 |

Namespaced extension values (e.g. `acme:custom.event`) may be added without a contract change. New **core** event types should be documented here.

State transition rules:

- Objectives normally move `draft -> submitted -> launching -> executing -> complete`.
- A mission may hold any number of `draft` objectives. `draft` and `submitted` objectives form the mission's draft queue, ordered by `position`, then `created_at`, then `id`; positions within the queue move only through the complete-set reorder (which recycles the queued rows' own slots), a reopen (which moves the reopened objective to the queue head over the queued rows' slots), and Run Queue write-through. `launching`, active and complete rows never move for a queue reorder. Creating, launching, reordering or reopening one objective never changes another objective's state (ADR 0056).
- `pending_delivery` is allowed only after a delivered objective starts explicit follow-up execution.
- `complete` objectives can be reopened only through an explicit follow-up or administrative transition that records a `mission_events` decision/status change.
- Execution requests move `queued -> claimed -> launching -> launched`; failures can move to `failed`, user cleanup to `cleared`, cancellation to `cancelled`, and stale unlaunchable requests to `expired`.

## Contracted JSON Columns

JSON columns are either extension space or contracted structures:

- `execution_target_intent_json`: object with optional `targetKind`, `targetId`, `deviceFingerprint`, `resourceId`, and `workingDirectory`.
- `agent_flags_json`: legacy/objective/request object keyed by agent identifier; values contain launch flags, optional pre-command, and connector-specific settings.
- `agent_configs_json`: user execution-target preference object keyed by agent identifier; values contain launch flags, optional pre-command, and connector-specific settings.
- `launch_config_json`: object with resolved per-objective overrides for agent flags, model, reasoning effort, execution target, and terminal profile.
- `connection_json`: target-specific connection metadata; must not contain raw credentials.
- `terminal_profile_json`: terminal application/profile/command template metadata for local launches; reusable user defaults live in `user_execution_target_preferences`.
- `capabilities_json`: object of connector or target capability booleans and version hints.
- `manifest_json`: connector-managed file manifest and checksums.
- `connector_config_json`: custom harness command templates, launch argument mapping, hook support, and connector capabilities. Must not contain secrets.
- `policy_json`: workspace extension availability policy, such as default availability and optional workspace-user restrictions.
- `metadata_json` and `settings_json`: namespaced extension/core metadata unless a table note defines a stricter structure.

Adapters may validate contracted JSON with CHECK constraints or generated schema tests. Services must validate it before persistence.

## Default Seed

Every fresh local database should seed the same logical minimum:

- One local `workspaces` row from `overlord.toml` defaults.
- One implicit Better Auth `user`, matching human `profiles` row, and active `workspace_users` membership.
- One `ADMIN` role assignment for the implicit user when RBAC tables are present.
- Default project statuses for each project: `draft`, `next-up`, `execute`, `review`, `complete`, `blocked`, `cancelled`, with the `next-up` status mapped to `type = 'next'`.
- One workspace-scoped `mission_sequences` row for `counter_name = 'mission'`.
- One local `devices` row and one local `execution_targets` row when runner features are initialized.

Seed values should be deterministic enough for tests but should still use stable generated IDs in real installs.

## Everhour Database Extension

Everhour time-tracking data is owned by the `everhour` database extension, not
core workspace/project/mission columns. Its migrations use
`schema_migrations.component = 'ext:everhour'` and all tables use the
`ext_everhour_` prefix.

The current migration chain creates mission links in
`ext_everhour_mission_links` and does not create `missions.everhour_task_id`.
The runtime backfill from that historical column has been retired.

### `ext_everhour_workspace_connections`

Historical workspace connection metadata. Migration
`20261211200000_retire_legacy_credentials` removed the secret column.
Active Everhour credentials live in profile-scoped `account_connections`.

| Column           | Type         | Required | Notes                                                  |
| ---------------- | ------------ | -------- | ------------------------------------------------------ |
| `id`             | Id           | yes      | Stable extension row ID.                               |
| `workspace_id`   | Id           | yes      | FK to `workspaces`.                                    |
| `account_id`     | text         | no       | Upstream Everhour user/account identifier, when known. |
| `account_name`   | text         | no       | Display name for connection state.                     |
| `created_at`     | TimestampUTC | yes      |                                                        |
| `updated_at`     | TimestampUTC | yes      |                                                        |
| `deleted_at`     | TimestampUTC | no       | Tombstone.                                             |
| `revision`       | integer      | yes      |                                                        |

Indexes:

- Unique active `(workspace_id)`.
- `(workspace_id, deleted_at)`.

### `ext_everhour_project_links`

Project-scoped binding from an Overlord project to an Everhour project/section.

| Column                     | Type         | Required | Notes                                                                 |
| -------------------------- | ------------ | -------- | --------------------------------------------------------------------- |
| `id`                       | Id           | yes      | Stable extension row ID.                                              |
| `workspace_id`             | Id           | yes      | FK to `workspaces`.                                                   |
| `project_id`               | Id           | yes      | FK to `projects`.                                                     |
| `everhour_project_id`      | text         | yes      | Upstream Everhour project ID.                                         |
| `everhour_project_name`    | text         | yes      | Display name captured at link time.                                   |
| `everhour_section_id`      | text         | no       | Upstream section used when creating mission tasks.                    |
| `everhour_general_task_id` | text         | no       | Upstream Everhour task ID for the project-level `general` timer task. |
| `created_at`               | TimestampUTC | yes      |                                                                       |
| `updated_at`               | TimestampUTC | yes      |                                                                       |
| `deleted_at`               | TimestampUTC | no       | Tombstone.                                                            |
| `revision`                 | integer      | yes      |                                                                       |

Indexes:

- Unique active `(workspace_id, project_id)`.
- `(workspace_id, everhour_project_id)`.
- `(project_id, deleted_at)`.

### `ext_everhour_mission_links`

Mission-scoped binding from an Overlord mission to an Everhour task.

| Column             | Type         | Required | Notes                      |
| ------------------ | ------------ | -------- | -------------------------- |
| `id`               | Id           | yes      | Stable extension row ID.   |
| `workspace_id`     | Id           | yes      | FK to `workspaces`.        |
| `project_id`       | Id           | yes      | FK to `projects`.          |
| `mission_id`       | Id           | yes      | FK to `missions`.          |
| `everhour_task_id` | text         | yes      | Upstream Everhour task ID. |
| `created_at`       | TimestampUTC | yes      |                            |
| `updated_at`       | TimestampUTC | yes      |                            |
| `deleted_at`       | TimestampUTC | no       | Tombstone.                 |
| `revision`         | integer      | yes      |                            |

Indexes:

- Unique active `(workspace_id, mission_id)`.
- `(workspace_id, everhour_task_id)`.
- `(project_id, deleted_at)`.
- `(mission_id, deleted_at)`.

## GitHub Database Extension

GitHub repository integration is extension-owned. The `github` extension stores
the GitHub App installation identifier and non-secret display metadata, plus a
separate profile-scoped repository-creation OAuth connection. GitHub App
installation access tokens are minted from `GITHUB_APP_PRIVATE_KEY` on demand.
Repository OAuth access and refresh credentials are encrypted in
`account_connections` and excluded from DTOs, logs, browser/mobile storage,
realtime, entity changes, and error text. Its migrations use
`schema_migrations.component = 'ext:github'` and all tables use the
`ext_github_` prefix.

### `ext_github_installations`

One active GitHub App installation per workspace.

| Column                                               | Type     | Required | Notes                                                        |
| ---------------------------------------------------- | -------- | -------- | ------------------------------------------------------------ |
| `id`                                                 | Id       | yes      | Stable extension row ID.                                     |
| `workspace_id`                                       | Id       | yes      | FK to `workspaces`.                                          |
| `github_installation_id`                             | text     | yes      | GitHub App installation identifier; not a bearer credential. |
| `github_account_login`                               | text     | yes      | Installed user or organization login.                        |
| `github_account_type`                                | text     | no       | GitHub account type captured at install time.                |
| `permissions_json`                                   | JSON     | yes      | Non-secret GitHub App permission snapshot.                   |
| `created_at`, `updated_at`, `deleted_at`, `revision` | standard | yes/no   | Standard soft-delete and optimistic-concurrency fields.      |

Index: unique active `(workspace_id)`.

### `ext_github_project_links`

One active GitHub repository link per project.

| Column                                               | Type     | Required | Notes                                       |
| ---------------------------------------------------- | -------- | -------- | ------------------------------------------- |
| `id`, `workspace_id`, `project_id`                   | Id       | yes      | Extension row and tenant/project FKs.       |
| `github_repo_id`                                     | text     | yes      | Stable GitHub repository ID.                |
| `full_name`                                          | text     | yes      | `owner/name` used for GitHub API calls.     |
| `default_branch`                                     | text     | yes      | Base branch used for mission pull requests. |
| `metadata_json`                                      | JSON     | yes      | Non-secret repo metadata.                   |
| `created_at`, `updated_at`, `deleted_at`, `revision` | standard | yes/no   | Standard lifecycle fields.                  |

Index: unique active `(workspace_id, project_id)`.

### `ext_github_mission_pull_requests`

Idempotency record for a mission pull request created through the GitHub App.

| Column                                               | Type     | Required | Notes                                     |
| ---------------------------------------------------- | -------- | -------- | ----------------------------------------- |
| `id`, `workspace_id`, `project_id`, `mission_id`     | Id       | yes      | Extension row and core references.        |
| `github_pull_number`                                 | integer  | yes      | GitHub pull request number.               |
| `html_url`                                           | text     | yes      | External GitHub pull request URL.         |
| `state`                                              | text     | yes      | Extension-local `open` or `closed` state. |
| `head_branch`, `base_branch`                         | text     | yes      | Branches used to create the pull request. |
| `created_at`, `updated_at`, `deleted_at`, `revision` | standard | yes/no   | Standard lifecycle fields.                |

Index: unique active `(workspace_id, mission_id)`.

### `ext_github_project_initializations`

Idempotency and retry record for composite project initialization. It owns only
non-secret request, ownership, state, and repository metadata; OAuth credentials
remain exclusively in `account_connections` (provider `github`).

| Column                                                         | Type     | Required | Notes                                                                 |
| -------------------------------------------------------------- | -------- | -------- | --------------------------------------------------------------------- |
| `id`, `profile_id`, `workspace_id`, `project_id`, `mission_id` | Id       | yes      | Extension record, caller, tenant, and internally created records.     |
| `idempotency_key`                                              | text     | yes      | Caller key, unique active per profile.                                |
| `github_owner_login`                                           | text     | no       | Selected owner when repository provisioning is requested.             |
| `provisioning_status`                                          | text     | yes      | Extension-local `not_requested`, `pending`, `failed`, or `succeeded`. |
| `github_repo_id`, `full_name`, `default_branch`, `clone_url`   | text     | no       | Non-secret GitHub repository metadata after success.                  |
| `failure_message`                                              | text     | no       | Bounded retryable provider failure text; never credentials.           |
| `created_at`, `updated_at`, `deleted_at`, `revision`           | standard | yes/no   | Standard lifecycle and optimistic-concurrency fields.                 |

Indexes: unique active `(profile_id, idempotency_key)` and `(workspace_id, project_id)`.

## Extension Points

Overlord should be extensible without making core upgrades fragile.

- Extension-owned database objects use the `ext_<extension_name>_` prefix.
- Extension migrations are tracked by `schema_migrations.component`.
- Extension metadata inside core rows uses namespaced JSON keys.
- Extension event, artifact, outbox, permission, resource, and entity-type names must be namespaced unless promoted to core.
- Extensions should react through service APIs, `entity_changes`, and `outbox_messages`, not direct writes to core tables.
- Custom authentication and authorization providers should integrate through the auth/RBAC service boundaries while preserving core audit and attribution records.

## Adapter Conformance Suite

The project should ship shared tests that every database adapter must pass. Required coverage:

- DDL contains every required table, column, FK, index, CHECK, and partial unique constraint.
- `TimestampUTC` round-trips and orders correctly.
- `revision` compare-and-set rejects stale writes.
- `entity_changes` is appended in the same transaction as mutations and exposes only commit-safe cursors.
- Active uniqueness rules reject duplicate active statuses, role assignments, mission positions, tags, and idempotency keys.
- Queue claiming is atomic under concurrent runner attempts.
- Soft deletes produce tombstones and change-feed rows.
- `record-work` can create a delivery and declared changed-file rows without an agent session.
- Extension migrations can run without colliding with core migration versions or table names.

## ER Diagram

The implementation docs should include a generated Mermaid ER diagram and an FK dependency order. Until generation exists, maintain at least this dependency shape:

```mermaid
erDiagram
  workspaces ||--o{ workspace_users : has
  profiles ||--o{ workspace_users : joins
  workspaces ||--o{ projects : owns
  projects ||--o{ project_statuses : configures
  projects ||--o{ missions : contains
  missions ||--o{ objectives : contains
  objectives ||--o{ agent_sessions : runs
  missions ||--o{ mission_events : records
  objectives ||--o{ deliveries : completes
  missions ||--o{ entity_changes : emits
```

## REST API Boundary

The REST API is the primary remote access path. It exposes domain resources and protocol
commands, not raw tables. Every route, with its parameters and DTO shapes, is described in
[../api/openapi.yaml](../api/openapi.yaml); DTO member names are this schema's camelCase column
names. Route rules the description cannot express are in [../architecture.md](../architecture.md)
"REST API Layer" and "REST API → Database (HTTP Surface)". The rules below bind the data those
routes read and write.

REST handlers should:

- Authenticate to a user, token or session identity.
- Resolve authorization from an explicit workspace path or body, the named resource's workspace,
  or each membership in an account-wide operation. They must not read a workspace header or
  cookie as request scope.
- Run service-layer state transitions in transactions.
- Append `mission_events` and `entity_changes`.
- Use `idempotency_keys` for retried writes.
- Return entity revisions and the latest change `seq` when useful.

Data rules of individual routes:

- `/protocol/*` operations mirror `ovld protocol` (`postProtocolBySubcommand`); the runner queue
  operations live under `/api/runner/*`.
- `getObjectiveTranscript` projects full-text objective history across active-organization
  memberships with both `mission:read` and `objective:read`, restricted by token project scope
  before paging. It pages over immutable `(created_at, id)` cursors, or revalidates named
  objective UUIDs. One statement limits each workspace's indexed walk before merging the
  candidates, then projects at most one execution request per active objective. The
  latest-attempt selection excludes deleted and local mutation requests and precedes provider
  interpretation. The page and mappings use the same statement snapshot on both adapters.
  There is no count or per-objective hydration. The cursor and refresh rules, the
  owner-only Inbox boundary and compatibility guidance are in
  [../architecture.md](../architecture.md) "Mobile → REST (Objective Transcript Surface)". It
  changes no mutation, instruction text or ownership.
- `getMissionsById` projects `terminalSessions` from bounded
  `execution_requests.metadata_json.providerSession` mappings across all objective states.
  The existing running/stopping/lost/exited states distinguish unconfirmed lost contact from
  confirmed terminal exit. Mission detail includes at most five recent ended mappings; the
  mission-scoped terminal-sessions/history read pages the rest (ADR 0064). The projection never includes launch environment, terminal output, credentials, socket
  tokens or attachment grants.
- The Inbox (`/api/inbox*`) is the account-owned unassigned-capture surface: it reads and writes
  only items the caller owns, and its changes do not enter workspace `entity_changes`.
  Promotion creates an ordinary mission from the item fields and consumes the item in the same
  transaction.
- Artifact edits (`patchMissionsByIdArtifactsByArtifactId`) keep delivery, session and objective
  provenance and the structured `contentJson` immutable, and the artifact must retain at least
  one text, JSON or URL content field. Artifact creation without a delivery
  (`postMissionsByIdArtifacts`) leaves `delivery_id` null. Artifact deletion
  (`deleteMissionsByIdArtifactsByArtifactId`, `mission:update`) only sets `deleted_at` and records
  an `artifact` delete change; every artifact read excludes tombstoned rows (ADR 0086).
- Uploads (`postUploadsByBucketKey`) persist bytes to the `storage_buckets` backend and record the
  matching object table row (for example `user_images`); `organization-images` has no metadata
  table. Serving (`getStorageByBucketKeyByStorageKey`) first authorizes by the logical storage
  location (`user_image:read`, `workspace_image:read`, `organization_image:read` or
  `attachment:read`); for buckets with a metadata table it serves bytes only after an exact active
  metadata lookup for `(storage_bucket_id, storage_key)`, while `organization-images` reads the
  key from the selected organization's bucket.
- `putProfileDefaultProject` clears the marker from all of the profile's memberships and marks
  the selected row atomically; the preference never scopes a request or grants access.
- `getSyncChanges` returns changes in ascending `entity_changes.seq` order. The server scans the
  global sequence in bounded windows, filters to the caller's current readable workspace
  memberships before projection, and advances `cursor` to the last scanned sequence even if no
  rows were visible. An expired cursor returns 409 with `snapshot_required` and a safe cursor.
- `getSyncBaseline` checks the same authorization gate and returns a safe cursor without state;
  it is captured before a full authorized refresh and replay.
- `getRealtime` is a Server-Sent Events stream backed by
  `entity_changes`; compact change DTOs carry `changedFields` parsed from
  `entity_changes.changed_fields_json` and `workspaceId`. Connection admission requires at
  least one readable membership; navigation state is not transport scope.
- Project resource create and update bodies and objective DTOs carry `resourceKey`; branch
  actions take `resourceKey`, defaulting to the project's primary resource.

## Realtime Strategy

Realtime should be service-layer portable:

1. A write transaction mutates domain tables.
2. The same transaction appends `mission_events` where applicable.
3. The same transaction appends `entity_changes`.
4. After commit, the API server wakes subscribers.
5. Subscribers fetch or receive compact changes and then load resource details through REST.

SQLite implementation:

- Enable WAL mode.
- Use a short polling loop or in-process notification after writes.
- Read `entity_changes.seq` for catch-up.

Postgres implementation:

- Use the same `entity_changes` table.
- Inserts into `entity_changes` send a payload-free `overlord_entity_changes`
  wake hint delivered on commit. The backend listens on a dedicated PostgreSQL
  session while periodically reconciling active streams from the durable feed.
  After startup or listener reconnect, the backend reads the feed once LISTEN
  is armed. Listener failure falls back to short polling for active streams.
  A hint carries neither a cursor nor tenant data. Only the commit-safe read
  advances the cursor and supplies rows for authorization and projection.
- Use `FOR UPDATE SKIP LOCKED` where available for worker and runner queues.

## Local Client DB Sync

A future local client database should treat the server/API database as authoritative unless a separate offline editing strategy is designed.

Required support from this schema:

- Stable IDs for all entities.
- Per-entity `revision`.
- Soft-delete tombstones via `deleted_at`.
- Monotonic `entity_changes.seq`.
- Sync client cursors.
- Idempotency keys for client-originated mutations.

Conflict handling can start simple:

- Most client DBs should be read-through caches.
- Writes go through REST and return authoritative revisions.
- If offline write support is later added, mutations need client mutation IDs, base revisions, and explicit conflict responses.

## Security Boundaries

- Raw `USER_TOKEN` secrets are displayed once and never persisted.
- Raw session keys should not be persisted. Store hashes and prefixes.
- Attachment bytes live in storage backends, not inline database rows.
- Repository files and full diffs are not persisted unless explicitly uploaded as attachments.
- Change tracking stores paths and bounded provenance/capture metadata, never file contents, diffs, commands, or raw callbacks.
- Hook payloads, audit metadata, and outbox payloads must be secret-redacted before persistence.
- Authorization grants use domain capabilities, not table names.
- **Virtual execution targets.** Provider tokens, Git tokens, user tokens, and agent secrets never appear in `execution_request_snapshots.payload_json`, observations, grants, events, logs, or UI DTOs. `execution_request_grants` stores only hashes/opaque IDs and short-lived, single-purpose, request/target/gateway-bound scopes; grant exchange is audited and never returns the user's Overlord token. `project_resource_sources.descriptor_json` carries credential-reference IDs and opaque `targetRelativeRef`/`workspaceRef` handles, never server-readable filesystem paths. Free-text gateway error details are bounded and redacted before persistence, with safe `failure_code`s returned to the UI. Registrations, claims, grant exchanges, source-compatibility overrides, and delegated lifecycle actions are all audited.
- **Retention (virtual targets).** `execution_request_observations` retention is bounded by operator policy; cancellation/retry revokes unconsumed `execution_request_grants`; uploaded source bundles are expiration-deleted by a worker/outbox effect and are secret-scanned before a gateway may fetch them.

## First Migration Slice

The first implementable migration does not need every table above. A practical MVP slice:

1. Better Auth `user`, `workspaces`, `profiles`, `workspace_users`; the placeholder workspace is seeded, but the first human user/profile/membership is created by the Auth Layer account creation flow.
2. `projects`, `project_statuses`, `devices`, `execution_targets`, `workspace_user_execution_targets`, `user_execution_target_preferences`, `workspace_resources`, `project_resources`, `project_user_preferences`.
3. `mission_sequences`, `missions`, `objectives`, `agent_sessions`.
4. `mission_events`, `shared_context_entries`, `objective_attachments`.
5. `deliveries`, `artifacts`, `changed_files`.
6. `execution_requests`, `idempotency_keys`.
7. `entity_changes`, `schema_migrations`.
8. Default seed rows for the local workspace/statuses/mission sequence.

Auth/RBAC expansion can then add:

- `role_assignments`
- `user_tokens`
- `user_token_workspaces`
- `user_token_projects`
- `user_token_scopes`
- `audit_log`

Operational expansion can then add:

- `worker_jobs`
- `connector_installations`
- `hook_events`
- `permission_requests`
- `project_tag_definitions`
- `mission_tag_assignments`
- `sync_clients`
- `sync_cursors`
- `outbox_messages`
- `search_documents`

## Open Design Questions

- Human `display_id` should remain workspace-scoped as `1:1204` for MVP. Per-project IDs require an explicit migration.
- Session keys should be treated like tokens from day one: one-time display, hash-only storage, and non-secret prefix lookup.
- `project_statuses` should be stored as rows, seeded from defaults at project creation. ANSWER: keep it by workspace.
- A central machine-readable schema source should emit SQLite/Postgres DDL, REST DTO field names, documentation tables, and adapter conformance tests.
- Hosted deployments should start with database-backed queue claiming. If an external queue is added later, drive it from `outbox_messages` instead of coupling domain tables to a broker.

## Contract Maintenance

To keep this contract up to date:

- Each schema migration should reference the contract section it implements or changes.
- Any service/API change that adds persisted fields should update this document in the same PR.
- Adapter migrations should include contract tests that verify required tables, columns, indexes, and constraints.
- REST response schemas should derive from or be reviewed against the same logical field names.
- The implementation should define the schema once in a typed/declarative source and generate adapter DDL, documentation tables, and conformance fixtures from it.
- Extension authors should treat `metadata_json` fields as namespaced extension space, not a reason to skip first-class columns for core behavior.

## Changelog

- Inbox item attachments (coo:1197, contract `168`): additive nullable `attachments.inbox_item_id` (FK to `inbox_items`, `ON DELETE SET NULL`) and partial index `idx_attachments_inbox_item_created`; promotion re-points the rows onto the created mission's first objective.
- Account-owned inbox items (coo:574, contract `54`): adds profile-owned `inbox_items` with private capture fields only, an ordered owner index, and atomic promotion into an ordinary destination-project mission. The table is intentionally outside workspace realtime and is hard-deleted on promotion, item deletion, or profile deletion.
- Virtual execution targets (coo:258, contract `3`): new core tables `execution_target_registrations`, `project_environment_definitions`, `project_resource_sources`, `execution_request_snapshots`, `execution_request_grants`, `execution_request_observations`, and `mission_target_resources`; additive `execution_requests` columns `launch_snapshot_id`, `failure_code`, `failure_phase`, and `claimed_by_gateway_instance_id`; new open vocabularies for gateway adapter keys, source kinds, observation kinds, grant kinds, and typed failure codes/phases; virtual-target redaction/retention rules; the `/api/virtual-targets/v1/*` REST boundary. `execution_requests.status` and all other closed vocabularies are unchanged.
- Leased independent execution targets (coo:528, contract `43`): additive `execution_targets.lifecycle_kind`, `lease_seconds`, `lease_grace_seconds`, and `lease_expires_at`; existing rows backfill as persistent. The durable `overlord.execution_target.lease_cleanup.v1` worker rechecks a target's policy/revision and active requests before it may use the ordinary target-deletion cascade. Lease expiry itself is offline-only and never deletes target-owned links, preferences, or access.
- Execution-target type vocabulary cleanup (coo:528, contract `44`): removes the unused core `ssh` value from `execution_targets.type` (legacy rows rewrite to `virtual`) and drops the dead `execution_requests.target_kind` column.
- `0`: Initial public release baseline (portable SQLite/Postgres schema, extensions, vocabularies, and conformance requirements).

### Terminal lifecycle metadata (ADR 0064)

execution_requests.metadata_json.providerSession additionally stores optional endedAt,
endReason, endRequestedAt and lastObservedAt. Confirmed exited mappings are monotonic;
lost contact and objective delivery alone cannot establish terminal exit. Open endReason
core values are ended_by_person, exited, objective_delivered, machine_went_away and unknown.
No new execution request or objective status is introduced. Forget archives an ended mapping
as metadata_json.endedTerminalSession so the history read retains it until mission deletion
under the existing deletion policy; no recordings or credentials are retained.


### Cross-mission item provenance (ADR 0079)

Both editions add these nullable `mission_items` columns:

| Column | Type | Meaning |
| --- | --- | --- |
| `resolved_by_mission_id` | Id, missions FK ON DELETE SET NULL | Resolving agent's mission, set for own and foreign closes; existing agent decisions backfill from `resolved_by_objective_id`. |
| `resolved_by_session_id` | Id, agent_sessions FK ON DELETE SET NULL | Attached resolving session; null for sessionless record-work. |
| `restored_at` | TimestampUTC | Last person restore of an agent decision. Never cleared. |

A CHECK requires resolver mission/session ids to be null unless
`resolved_by_kind = 'agent'`. Resolver-session/unlinked-delivery and resolver-delivery
indexes support first-acceptance linkage and live projection. Restoring clears current
resolver fields while retaining `restored_at`. Foreign agents cannot reclose a
person-restored row; same-mission agents retain their current open-only rights.

Before storing the first delivery acceptance receipt, link every still-closed,
agent-resolved, unlinked row of that session and resolving mission in authorized
workspace/project/live-source scope. Increment each item revision and append its
entity change. Receipt replay never repeats linking. Sessionless record-work writes
its new delivery id directly and links no session history. The complete affected
mission lock set and retry rule are specified in architecture.md.

Resolver reads expose nullable missionId, missionDisplayId, objectiveDisplayId and
sessionId plus crossMission. Display joins use live missions/objectives in the item's
workspace/project. Delivery reads add `closedElsewhere`, at most 50 rows ordered by
target mission id then item id, carrying itemId, kind, text, missionDisplayId, status
and reason. This is a live provenance projection: restore, deleted sources or a source
moving outside project scope may remove rows. Accepted source reports and finalization
receipts remain immutable. Every target summary/publication field, including evidence
basis and freshness, remains byte-identical through close, link and restore actions.


### `mission_runs`

One durable coordinator preview per UUID, scoped to workspace, project, mission and
creating operator. Immutable plan JSON captures the ordered objectives, worker and
target constraints, parallelism, review stops and queue effects. Mutable progress
records accepted request IDs, review releases and the current hold. State advances
from preview to running to complete. Run progress and execution requests commit
atomically under the mission lock. Runners consume ordinary execution requests.
