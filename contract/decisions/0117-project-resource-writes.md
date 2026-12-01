# ADR 0117: Project resource writes: whole-file stage, unstage, discard and commit

- Date: 2026-12-01
- Status: accepted
- Contract version: 182.16.0
- Supersedes: none (extends [ADR 0111](0111-project-registered-runner-reads.md) and
  [ADR 0116](0116-project-git-history-reads.md))

## Context

The per-project Git workspace (mission coo:1374) reads status, diffs and history through
the owning runner (ADR 0111, 0116). Its Changes view now needs to stage, unstage, discard
and commit. ADR 0116 excluded writes because they need separate authorization and a
recovery design: a write must never act on a state the user did not review, a retry
must never write twice, and read-only resources must stay unchanged.

## Decision

`POST /api/projects/{id}/resource-writes` accepts four operations on the same
exact-source binding (source ID, revision, resource key, execution target) as reads:

- `stage` / `unstage`: whole files, at most 100 entries.
- `discard`: restores unstaged changes of tracked files from the index (staged content
  is kept). Deleting an untracked file requires `confirmUntracked: true`; untracked
  folders are refused. Deletion removes the file or link itself and never follows a link.
- `commit`: commits the index with a one-line subject (at most 200 characters) and an
  optional description. `entries` must be the complete staged set the user reviewed.

Authorization: `project:update` and a resource whose access mode is `read_write`,
checked on the request and again when the runner claims the job (403 for a read-only
resource or missing permission; 404 for a missing or changed source). Only the target
owner's native runner that advertises `projectResourceWrites` (and
`projectResourceReads`) claims a write; the claim carries no path, and the runner works
in the claim-resolved directory. Write jobs are private like reads: the completed DTO
omits metadata and directory, and the resolved directory is cleared after completion.

Preconditions: each write carries `expectedHead` and, per path, the porcelain v2 index
and worktree columns (and rename source) the user saw. The runner re-reads HEAD and the
status of exactly those paths (the whole status for a commit) and answers
`precondition_failed` on any difference, `rejected` when the operation does not apply
(for example a conflict). A commit compares only the index, so later worktree edits stay
uncommitted. The client refreshes status after every write.

Idempotency: `operationId` (`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`) is scoped to the
caller. A retry with the same ID and body waits on or replays the first job's stored
result; the same ID with a different body answers 409. A write nobody claimed before
the 60-second deadline is cancelled, so it cannot run after the caller gave up.

Safety on the target: pathspecs are literal and follow `--`; paths are validated on the
backend and runner as exact repository-relative paths without `.git`. Writes run
ordinary Git, so filters and commit hooks apply. The steering environment is removed,
prompts are disabled, and each write has a timeout. Credentials and signing keys stay on
the runner. Git or hook output reaches the client only as a bounded excerpt, with the
checkout path replaced by `.`.

The read catalog additively reports `accessMode`, `canWrite` (read-write and the caller
holds `project:update`) and per-source `supportsWrites`. Clients hide write controls
rather than disabling them when writes are unavailable.

## Consequences

- Contract impact: minor. New route, request and result schemas, runner capability flag,
  and additive catalog fields; read behaviour is unchanged.
- Runners from before this version never claim writes; the client offers an update hint.
- Hunk staging, fetch/pull/push, branch and worktree changes and conflict resolution are
  not part of this decision.
- Preconditions compare status columns, not file content. A further edit to a file that
  is already modified, made between review and write, is not detected. A commit's index
  check and the commit are separate Git calls, so a concurrent `git add` in that window
  is committed.
