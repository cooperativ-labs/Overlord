# ADR 0120: Project Git merge conflicts and mission attribution

- Date: 2026-12-01
- Status: accepted
- Contract version: 182.19.0
- Supersedes: none (extends [ADR 0117](0117-project-resource-writes.md),
  [ADR 0118](0118-project-git-sync.md) and [ADR 0119](0119-project-git-branches-and-worktrees.md))

## Context

The desktop Git workspace (mission coo:1374) can pull with merge or rebase (ADR 0118),
which can stop with conflicts, but it offered no way to see the in-progress operation,
mark files resolved, abort or continue. Users also want to know which Overlord mission
touched each changed file and commit. Branch names are not proof: any branch can be
named like a mission branch, and a checkout can hold work from several missions or
none.

## Decision

`POST /api/projects/{id}/resource-writes` gains three operations on the same exact-source
binding, authorization (`project:update`, read-write resource, checked on the request and
at claim), caller-scoped `operationId` idempotency, per-checkout lock and receipt
recovery:

- `conflict_resolve`: stages reviewed unmerged files exactly as they are (`git add -A`
  with literal pathspecs). Each entry carries the unmerged status columns the user
  reviewed; the write is refused with `precondition_failed` when HEAD moved or an entry
  is no longer conflicted that way, and with `rejected` when a file still has a line
  starting with `<<<<<<<` or `>>>>>>>` unless `allowMarkers`. It never chooses a side.
- `conflict_abort`: runs `git merge|rebase|cherry-pick|revert --abort` for the reviewed
  `expectedOperation` at the reviewed HEAD.
- `conflict_continue`: refused while any file is unmerged; commits a merge with Git's
  prepared message (`commit --no-edit`) or runs `rebase|cherry-pick|revert --continue`.
  A rebase that stops at a later conflict answers `ok` with a message saying so.

Abort and continue rewrite files under the checkout, so the backend attaches
`agentWorktrees` as for a branch switch (ADR 0119) and the runner refuses either while an
active agent session uses this worktree, naming the session's objective.

Only the owner's native runner that advertises `projectResourceConflicts` (with the ADR
0117 flags) claims these operations; the claim query filters on the queued operation. The
catalog reports `supportsConflicts` per source. Clients hide the actions for read-only
resources and members without write access and show an update hint for older runners.

Reads on `POST /api/projects/{id}/resource-reads`:

- `conflict_state` reports the in-progress operation (`merge`, `rebase`, `cherry_pick`,
  `revert` or null), the branch (for a rebase, the branch being rebased), HEAD, the
  incoming commit and the branch name Git recorded for it, the rebase `onto` commit and
  step, the first line of Git's prepared message, up to 500 unmerged files with their
  columns and whether each still has markers, and the staged count.
- `change_attribution` takes up to 500 changed paths and up to 100 commit IDs and returns
  only verified attributions, each naming the mission, the objective and the evidence:
  - `change_ledger`: the backend attaches the objective change ledger (`changed_files`)
    rows for those paths on this resource, with the working directory of the session
    when Overlord launched it on the owning target. Rows from sessions Overlord launched
    only on other targets are dropped. The runner keeps a row only when the path is
    changed now, the row was observed no earlier than the HEAD commit, and the session's
    directory lies in this checkout (most specific worktree). A session with no known
    directory counts only when the repository has a single worktree.
  - `mission_branch`: the backend attaches the branches Overlord recorded as prepared for
    objectives on this resource (`objectives.branch`) with when each objective started
    (its first claimed execution request, else its creation). The runner attributes a
    commit only when it is reachable from the branch tip and not from the commit the
    branch's own reflog records as its creation (`branch: Created from …`), and was
    committed after that objective started; of several objectives on one branch, the
    latest to start before the commit owns it. A branch without a creation reflog entry
    attributes nothing.
  Everything else is omitted. Older runners answer `unavailable` and clients show no
  chips.

The workspace shows the conflict panel above Changes (the canvas's "Merge conflict"
state), opens files in the user's editor only for a checkout whose source runner is this
desktop app's own target, and offers "Hand to an agent", which creates an objective (in a
new mission, or in a mission the attribution ties to a conflicted file) whose brief lists
the operation, the conflicted files and the rule not to commit, continue or abort. Mission
chips link to the mission.

## Consequences

- Contract impact: minor. New operations, reads, schemas, optional catalog field,
  capability flag. Existing operations and clients are unchanged.
- Overlord records no commit SHAs at delivery, so a commit made outside a prepared
  mission branch (for example a user's commit of an agent's changes on `main`) carries no
  mission chip. A mission branch deleted after merging, or one whose reflog expired,
  stops attributing its commits.
- A ledger row for a file the user edited after the agent, without committing, still
  attributes the file to the agent's objective.
- Sessions attached by hand have no recorded directory; with several worktrees their
  files are not attributed. Abort and continue count such a session against the checkout
  (ADR 0119), which can refuse a change that would have been safe.
- Conflict markers are detected only in regular files up to 2 MiB.
