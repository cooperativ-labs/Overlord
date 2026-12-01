# ADR 0118: Project Git sync: fetch, pull and reviewed push with receipt recovery

- Date: 2026-12-01
- Status: accepted
- Contract version: 182.17.0
- Supersedes: none (extends [ADR 0117](0117-project-resource-writes.md))

## Context

The desktop Git workspace (mission coo:1374) stages and commits through runner writes
(ADR 0117). It now needs fetch, pull and push. These operations reach a network
remote, can move or publish many commits at once, and can rewrite files an agent is
editing. A push that is repeated, or that sends commits nobody reviewed, cannot be taken
back. A lost response must never lead the client to submit the write a second time.

## Decision

`POST /api/projects/{id}/resource-writes` gains three operations on the same
exact-source binding, authorization (`project:update`, read-write resource, checked on
the request and at claim) and caller-scoped `operationId` idempotency:

- `fetch`: fetches the current branch's upstream remote (else `origin`, else the only
  remote).
- `pull` (`mode: merge | rebase`): carries the reviewed branch, HEAD and
  remote-tracking commit (`expectedUpstreamHead`). The runner integrates exactly that
  commit and never fetches again. A merge keeps uncommitted changes and is refused when
  an incoming change touches an uncommitted file. A rebase with uncommitted changes uses
  Git's autostash. Before Git runs, the backend attaches the paths that active agent
  sessions on this resource have recorded in `changed_files` (session not ended,
  heartbeat or update within two hours). The runner answers `rejected` without changing
  anything when the pull would touch one of them. A conflict is reported as `failed` and
  leaves the merge or rebase in progress for the user.
- `push`: carries the reviewed branch, the exact local commit (`expectedHead`), the
  remote, the exact remote ref (`refs/heads/…`) and the remote-tracking commit the user
  saw (`expectedRemoteHead`). The runner requires the branch's configured upstream to be
  that remote and ref, the tracking ref to still equal `expectedRemoteHead`, and that
  commit to be an ancestor of HEAD. It then runs
  `git push --force-with-lease=<ref>:<expectedRemoteHead> <remote> <expectedHead>:<ref>`.
  The lease makes the push conditional on the remote still holding the reviewed commit,
  and the ancestry check keeps it a fast-forward. It therefore never overwrites remote
  work and never sends unreviewed commits.

Only the owner's native runner that advertises `projectResourceSync`, in addition to
the ADR 0117 flags, claims these operations. The claim query filters on the queued
input's operation, so an older write-capable runner never sees them. The catalog
reports `supportsSync` per source.

The read-only `sync_status` read reports the worktree name and whether it is the main
worktree, the branch, HEAD, its remote upstream (short name, remote, remote ref,
tracking ref and commit), remotes, ahead and behind counts, fast-forward state, outgoing
and incoming commits (at most 50 each), the last fetch time, the uncommitted-change count
and any merge, rebase, cherry-pick or revert in progress. The push review and the
behind-remote panel are built from it.

Network Git runs with the runner machine's own credential helpers, SSH agent and hooks,
with terminal and credential prompts disabled and a 110-second budget. The caller waits
up to 150 seconds. A write must still be claimed within the ADR 0117 60-second deadline.
No credential passes through Overlord.

**Recovery.** A new write on a checkout that already has one queued or running answers
`rejected`. `GET /api/projects/{id}/resource-writes/{operationId}` (`project:read`, the
caller's own operation IDs only) returns a receipt: `pending`, `completed` with the
stored result, `not_run` (cancelled, or past its claim deadline unclaimed, so it can
never run), `unknown` (claimed but ended without a stored result) or `not_found`.
Clients save the operation ID before submitting. After a lost response or a `timeout`
answer they keep the record, lock writes on that worktree (reads continue) and poll the
receipt instead of resubmitting. They release the lock only when the receipt proves the
outcome, when nothing has been recorded three minutes after submission, or when the user
acknowledges an `unknown` outcome.

## Consequences

- Contract impact: minor. New operations, read, route, schemas, capability flag and
  catalog field. Existing operations and clients are unchanged.
- Agent protection relies on the change ledger. An edit that a session has not yet
  reported, or a session in another worktree of the same resource, is not
  distinguished. The second case is conservative: it can refuse a pull that would have
  been safe.
- A rebase with uncommitted changes rewrites those files through the autostash, but
  only when none of them is agent-edited.
- Publishing a branch without an upstream, branch and worktree changes, and conflict
  resolution are separate decisions.
