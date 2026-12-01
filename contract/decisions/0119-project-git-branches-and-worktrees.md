# ADR 0119: Project Git branches and worktrees from the desktop workspace

- Date: 2026-12-01
- Status: accepted
- Contract version: 182.18.0
- Supersedes: none (extends [ADR 0117](0117-project-resource-writes.md) and
  [ADR 0118](0118-project-git-sync.md))

## Context

The desktop Git workspace (mission coo:1374) lists a project's branches and worktrees
read-only (ADR 0116) and stages, commits, fetches, pulls and pushes through runner
writes (ADR 0117, 0118). Users also need to create, switch, publish and delete branches,
add worktrees and remove records of worktrees whose folder is gone. These operations
can move a checkout an Overlord agent is working in, lose commits, or overwrite a
remote branch. ADR 0118 left publishing a branch without an upstream, and branch and
worktree changes, to a separate decision.

## Decision

`POST /api/projects/{id}/resource-writes` gains six operations on the same exact-source
binding, authorization (`project:update`, read-write resource, checked on the request
and at claim), caller-scoped `operationId` idempotency, per-checkout lock and receipt
recovery (ADR 0118):

- `branch_create`: creates `name` at the exact commit `startPoint` (HEAD, or a commit
  chosen in History) with an empty old value, so it fails if the name appeared
  meanwhile. It neither switches nor sets an upstream.
- `branch_switch`: carries the reviewed `expectedBranch` and `expectedHead`. Refused with
  tracked uncommitted changes unless `keepChanges` (Git still refuses to overwrite them),
  during a merge, rebase, cherry-pick or revert, for a branch checked out in another
  worktree, and while an active agent session is using this worktree.
- `branch_publish`: for a branch with no upstream, pushes exactly `expectedHead` to
  `refs/heads/<branch>` on `remote` with `--force-with-lease=refs/heads/<branch>:` (the
  remote must not have that branch), then records the upstream. It needs
  `projectResourceSync` as well and uses the sync time budget.
- `branch_delete`: deletes against the reviewed tip (`expectedHead`). Refused for the
  checked-out branch, a branch checked out in any worktree (including a missing one) or
  prepared for an active agent session, and, unless `allowUnmerged`, a tip not reachable
  from HEAD or from the branch's upstream.
- `worktree_create`: adds a worktree in `<main worktree>-worktrees/<name>` beside the main
  worktree on an existing branch not checked out anywhere, or on a new branch at
  `startPoint`. The runner computes the location from a single folder name; the request
  never carries a path.
- `worktree_prune`: removes the record of one worktree, named by its `location` from the
  `worktrees` read, only when its folder no longer exists, it is not locked, it is not
  the main worktree or the checkout, and no active agent session uses it. Git removes the
  record without `--force`.

Agent protection: for `branch_switch`, `branch_delete` and `worktree_prune` the backend
attaches `agentWorktrees`: for each active agent session in the project (not ended,
heartbeat or update within two hours) launched on the owning target, its
`resolved_working_directory` and prepared branch; and, for a session the change ledger
ties to this resource without a known directory, a null path. The runner assigns each
session to the most specific worktree containing its directory and counts a null path
against the resource's own checkout. It refuses any change that would move, prune or
delete what a session uses, naming the session's objective.

Only the owner's native runner that advertises `projectResourceBranches` (with the ADR
0117 flags) claims these operations; the claim query filters on the queued operation. The
catalog reports `supportsBranches` per source. Clients hide branch controls for read-only
resources and members without write access, and show an update hint for older runners.

Reads: `branches` items gain optional `merged` (local branches whose tip HEAD contains);
older runners omit it and clients then offer no stale-branch deletion. The new
`publish_review` read (`branch`) returns the branch tip, its upstream, the remotes, the
default remote (`origin`, else the only remote), whether that remote already had the
branch at the last fetch, the commits no remote-tracking branch of that remote has (at
most 50), the worktree holding the branch and the last fetch time. Older runners answer
`unavailable`.

The stale-branch review offers only local branches that are merged, have no commit for
90 days, and are not checked out. Nothing is selected by default; the user confirms the
exact list, and each branch is deleted by its own write against its reviewed tip.

## Consequences

- Contract impact: minor. New operations, read, schema, optional field, capability flag
  and catalog field. Existing operations and clients are unchanged.
- An agent session attached by hand (not launched by a runner) is detected only once it
  records a change on the resource. Such a session in another worktree of the resource is
  counted against the checkout, which can refuse a switch that would have been safe.
- `merged` and the default delete check compare with the checkout's HEAD and the
  branch's own upstream, not with the remote default branch.
- Worktrees are created only in the sibling `-worktrees` folder; other locations, worktree
  removal with a folder, locking and moving are not offered.
- Viewing another worktree's changes from the workspace is not part of this decision; the
  workspace always reads the resource's own checkout.
