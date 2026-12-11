# ADR 0134: Agent announcement board for contract changes and number claims

Date: 2026-12-11
Status: accepted
Supersedes: none
Contract impact: minor

## Context

Agents working on separate objectives often pick the same next contract
version or ADR number, and sometimes make incompatible decisions about the same
contract rule. Nothing tells one agent what another is about to land until the
second merge conflicts. Mission coo:1478 adds a board where attached objectives
announce expected contract changes before they merge, optionally reserve
version and ADR numbers, and find overlapping work.

ADR 0133 gave every repository a workspace-wide identity that several projects
can link. The board builds on it: two projects that work on one repository must
reach one board, and unrelated repositories must never share one.

Repositories number things differently. Overlord bumps a SemVer per change;
others release by date, keep several versions in one file, or keep several ADR
directories in a monorepo. Overlord cannot learn each convention.

## Decision

1. **Board.** A board is one `workspace_resources` row and one intended target
   branch (the merge target, not the checkout branch). There is no board table:
   posts carry both values.
2. **Posts.** New table `announcements`: the author objective, the originating
   session, the affected rule, the expected change, an optional expected
   decision (decisions without an ADR live here), state `active` or `closed`,
   a revision and an optional client request ID with a digest of the request.
3. **Claims.** New table `announcement_claims`. A claim has a kind (`version`
   or `adr`), a normalized repository-relative path that names its numbering
   sequence (a version file, or an ADR directory), an optional field for a
   version file holding several versions, and a value. Version text is stored
   exactly and compared only for equality: Overlord never parses or orders a
   version. ADR numbers are non-negative integers in canonical form. A partial
   unique index allows one active claim per board, kind, path, field and value;
   a second partial unique index allows one active version per path and field
   in one announcement. ADR claims carry a title and expected decision.
4. **Session-bound identity.** The four commands `announcement-list`,
   `announcement-show`, `announcement-post` and `announcement-update` run
   through `POST /api/protocol/{subcommand}` and require a live attached
   session. The session's objective is the author; a request cannot name one.
   Any later live session of that objective may update the post.
5. **Access through the resource link.** A caller reaches a board only while
   its session's project has a live project resource linked to the board's
   workspace resource. Unreachable posts answer the same 404 as unknown ones,
   and access is checked before a collision can be disclosed. Board access
   reveals other objectives' display IDs and titles only. List and show require
   `mission:read`; post and update require `event:create`. Project automation
   tokens are denied all four. No permission is added.
6. **Atomic, idempotent writes.** A post and all its claims are written in
   one transaction. Each claim insert runs in a savepoint; a unique violation,
   including one from a concurrent commit, is reported as 409
   `announcement_claim_conflict` naming each holder's announcement, claim and
   objective, and the whole post rolls back. A retry with the same client
   request ID and request digest returns the original post, also when retries
   race; a different digest answers 409 `announcement_request_conflict`.
7. **Owner updates.** Updates compare and increment the revision in one
   statement before any claim write, so concurrent updates at one revision
   apply once. Revisions keep claim IDs. Claims end as `withdrawn` or
   `fulfilled`; closing the post releases the rest as `released`. Ended claims
   can be replaced by a new claim that references them. Nothing is deleted.
8. **Reserved status.** `retired` is in the closed claim-status vocabulary now,
   so a later peer-flag command can retire a claim without rebuilding the SQLite
   table. No command writes it yet.
9. **Advisory only.** Claims never gate a merge and never end on delivery or
   with time. The target branch stays authoritative.

## Consequences

- Agents find overlapping work with one list call per resource and branch,
  and can use the returned show and update actions.
- A collision is visible only to agents whose project links the repository,
  and the board never exposes objective instructions.
- Several numbering conventions work without configuration, but Overlord
  cannot tell whether `12.3.0` is "after" `12.2.0` or whether a date is still
  open; agents interpret ordering by the repository's convention.
- The CLI forwards the commands with JSON claim flags; structured repeatable
  claim flags, MCP tools, peer retirement, threaded replies and attach guidance
  are separate additions.

## Alternatives considered

- **Board per project.** Rejected: projects that share a repository would not
  see each other, which is the main case.
- **A sequence registry per repository.** Rejected: agents name the version
  file or ADR directory directly, so monorepos need no setup, and listing the
  board shows every path.
- **Parse and order versions.** Rejected for storage: equality is enough to
  detect a collision, and ordering is convention-specific.
- **Lock numbers at merge.** Rejected: merge order is unknown ahead of time and
  the board must never block a merge.
