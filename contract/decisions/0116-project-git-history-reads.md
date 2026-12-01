# ADR 0116: Project resource reads include Git history, commits, branches and worktrees

- Date: 2026-12-01
- Status: accepted
- Contract version: 182.15.0
- Supersedes: none (extends [ADR 0111](0111-project-registered-runner-reads.md))

## Context

The desktop and web Git view (mission coo:1374) moves from a status-and-diff dialog to
a per-project Git workspace with Changes, History, and Branches & worktrees views.
ADR 0111 limited project resource reads to status, one file diff, directory pages and
text previews. History and branch views need more information from the same checkout,
under the same authorization and transport.

## Decision

`POST /api/projects/{id}/resource-reads` gains four read-only operations on the same
exact-source binding, the same `project:read` authorization, the same private runner
queue and deadline, and the same exact-worktree-root requirement as `git_status`:

- `log`: one page of at most 50 commits for HEAD or a named branch (`ref`), with a
  continuation offset (`offset`, at most 9999).
- `commit`: one commit's metadata and message body, its changed files (at most 500)
  and its diff against the first parent (the empty tree for a root commit), bounded
  by the diff byte limit with sensitive sections withheld on the target.
- `branches`: local and remote branches (at most 500), upstream ahead and behind
  counts as of the last fetch, and whether another worktree has the branch checked out.
- `worktrees`: the repository's worktrees (at most 200) with branch, HEAD, locked and
  prunable state. A location is relative to the main worktree or the home folder,
  else just the folder name; the registered directory and other absolute paths stay
  on the target, as ADR 0111 requires of the catalog.

`ref` must be a plain branch name (letters, digits, `.`, `_`, `/`, `-`, starting with a
letter or digit, no `..`) and `commit` a 7–64 character lowercase hexadecimal ID. The
backend answers 400 otherwise, and the runner checks again and passes them after
`--end-of-options`, so neither can act as a Git option or revision expression.

The new operations are optional for runners: a runner from before them answers
`unavailable`, which the client presents as an update prompt. No capability flag is
added, because the catalog's `projectResourceReads` advertisement already selects the
runner and the operation set is additive.

## Consequences

- Contract impact: minor. New request variants and response data schemas; existing
  operations and clients are unchanged.
- Writes (stage, commit, fetch, pull, push, branch and worktree changes) are not part of
  this decision and need their own authorization and recovery design.
- Commit and branch reads expose commit subjects, bodies and author names of the
  project's checkout to project readers, the same audience that could already read the
  checkout's files and diffs.
