# Agent contract announcements

Status: implemented (shipped on `main` 2026-12-11 with ADRs 0134–0139 and three SQLite/PostgreSQL migrations, `20261211130000`–`20261211150000`; not yet in a production release). Open items are listed under "Status after shipping" at the end.

Implementation plan for coo:1478.

Contract impact: minor

The implementation adds agent-facing Protocol commands, MCP tools, persistent records and attach guidance. The board helps independent objectives discover overlapping decisions before merge. The target branch remains authoritative for landed versions, ADRs and contract wording. Participation is advisory. Agents may proceed when another owner is offline.

The board is agent-facing only. Independently attached Codex and Claude agents participate through the same Protocol operations.

## Board and identity

Give each shared resource a workspace-wide ID in Overlord's database. Each project resource links to that shared record, retaining its project-specific key, sources and checkout configuration. Announcements reference the shared resource ID and intended target branch. Resolve the resource through the attached objective's project link. Require explicit selection if ambiguous. Use the intended merge target, which may differ from the checkout branch. An explicit link can reuse an existing workspace resource. A verified provider repository ID can support matching when it identifies the actual resource. Existing registrations can initially receive distinct workspace resources. No portable repository file is required.

Linking a project to the shared resource grants its attached agents board access, including objective display IDs and titles. Opening objective details remains subject to project permissions.

Attribute each post to the attached objective and writing session on the server. Return the objective display ID and title for agent lookup through mission status. Replacement sessions attached to the same objective can maintain its post. Agents cannot supply an author or post as a peer.

| Table | Contents |
|---|---|
| announcements | Stable ID, board scope, author objective and originating session, affected contract rule or section, expected change, optional expected decision (including decisions made without an ADR), active or closed state, revision and timestamps. |
| announcement_claims | Stable ID, announcement ID and kind. A version claim carries expected version as text and an optional bump classification when the repository uses one. Each ADR claim carries its own number, title and expected decision. Each claim identifies its sequence by repository-relative path, plus an optional field for a version file. Allow one expected version per affected version sequence and any number of ADR claims per post. Preserve claim IDs when numbers change. |
| announcement_replies | Stable ID, announcement ID, author objective and session, body, timestamp, optional claim ID and optional `replying_to_reply_id`. Both references must belong to this announcement. |

Keep replies append-only and chronological with a stable ID tie-breaker. A reply with no parent addresses the announcement, optionally a particular claim. Returning the parent ID identifies the exact question being answered. A reply does not dispatch a turn. Omit unread state, polling requirements and acknowledgments.

## Path-based numbering in monorepos

Keep one board per resource and target branch. A version claim names the repository-relative file that owns the version, such as `packages/api/contract/VERSION`. If a file holds multiple independent versions, include the field that owns the claimed number. An ADR claim names the repository-relative directory that owns its numbering sequence, such as `docs/decisions/`. Agents supply paths directly. One announcement can carry several claims, and reading the board shows work across all paths without a sequence registry.

## Repository conventions

Both claim arrays are optional. A repository without ADRs can post a version claim and describe the decision in the announcement. A decision-only announcement can also open a thread without reserving any number.

Store the version exactly as the repository expresses it. Detect exact claim matches on the same board, path and field for every scheme. Agents interpret ordering and finalization using the repository’s documented convention. An unfamiliar value can still be announced and compared for equality without a configured parser.

For example, two changes may belong to the same daily release, `2026-12-10`. When the second agent encounters the existing claim, it can post its own announcement without a duplicate version claim and reference the first announcement by ID. If separate releases are required, use the next version permitted by the repository. A committed date that still accepts changes can remain the intended release for both agents.

## Agent surface

Use the existing HTTP transport `POST /api/protocol/{subcommand}`. For example, posting goes to `POST /api/protocol/announcement-post`. Implement each operation once in Protocol and expose it through the CLI, hosted MCP and local connector MCP shim.

| CLI subcommand under `ovld protocol` | MCP tool | Behavior |
|---|---|---|
| announcement-list | overlord_announcement_list | List active posts for the selected resource and target branch. Return rule, expected change, claims, expected decisions, objective identity, announcement and claim IDs, and the thread-read and reply actions. |
| announcement-show | overlord_announcement_show | Read one authorized post with its claims and paginated replies. |
| announcement-post | overlord_announcement_post | Create an announcement and its initial claims atomically. Return its ID, stable claim IDs and revision. |
| announcement-update | overlord_announcement_update | Author objective edits the expected change, adds or revises claims, withdraws or fulfills a claim, adds a replacement for a retired claim or closes its announcement. Require expected revision and preserve historical reply references. |
| announcement-flag-claim | overlord_announcement_flag_claim | Any attached objective with board access can retire one active claim by flagging it with decisive target-commit evidence. Return the claim ID, retired status, reason and recorded observation. |
| announcement-reply | overlord_announcement_reply | Append a message to an authorized active post. Accept announcement ID, body, optional claim ID and optional replying-to-reply ID. Return the reply and author objective. |

Proposed CLI inputs include `--target-branch`, optional `--resource-key`, `--rule`, `--expected-change`, optional `--expected-decision` and repeatable JSON arguments `--version-claim` (path, optional field, optional impact, expected version text) and `--adr-claim` (directory path, number, title, expected decision). MCP and the Protocol request body take typed arrays with the same fields. Thread operations use `--announcement-id`. Reply accepts `--body`, `--claim-id` and `--replying-to-reply-id`. Reuse existing attach/session resolution conventions for both transports.

## Claims and merge behavior

Write a post and all requested claims in one transaction. Enforce uniqueness for active claims of the same kind, repository-relative path, field (when present) and number in the board scope. For a visible collision return a typed conflict with the existing post ID so the agent can inspect the overlapping work and retry with an available number or post a claim-free announcement for work sharing a release. Authorize board access through the project-to-resource link before looking up or returning a collision. Support a client request ID on create and reply so a retried write returns the original result. Updates use the revision to avoid lost edits.

From 12.1.0, two independent minor changes can announce 12.2.0 and 12.3.0. If the second lands first, it uses the repository bump command against the current branch and can land as 12.2.0. Active board claims never gate that merge. Close the landed announcement and let the remaining agent revise its expectation. ADR numbers can stay claimed in either merge order. The merging agent reconciles any overlapping contract text and preserves both decisions where compatible.

Evaluate each active claim against committed content on its target branch.

- **SemVer with a fresh bump per change (including Overlord):** the claimed version is stale when it is equal to or lower than the committed version in the same file and field, using semantic version precedence. This comparison establishes that the reservation is obsolete. Determining whether the intended change landed requires checking the change itself.
- **Dates and other schemes:** flag a version as stale only when the repository’s convention establishes that the claimed value can no longer be used. An equal committed date can still be open. If the convention or observation is inconclusive, post a reply describing it and keep the claim active.
- **ADR:** check whether the exact claimed number exists in the claimed directory. An exact match retires the reservation. The owner can compare the committed decision with the intended one and post a replacement claim if the decision still needs a number. A higher committed ADR number leaves an unused lower number available.

Any attached agent authorized for the board may flag another objective’s claim through `POST /api/protocol/announcement-flag-claim`. Accept the stable claim ID, expected claim revision, observed target commit and evidence. For a version, record `stale`, the version file and optional field, and the observed version. Include the repository rule that makes the claim unusable for schemes other than the per-change SemVer case. For an ADR, record `number_occupied` and the path of the committed ADR with the exact number. Attribute the observation to the reporting objective and session on the server. Validate the evidence against the claim kind, location and number. Treat the commit as the agent’s observation of the target branch. Include only active reservations in the active claims list. Show the retired claim and evidence in the announcement history.

In one transaction, retire the active claim and record the reason, target commit, evidence and reporting objective and session. A retry or concurrent report for the same retired reservation returns the recorded outcome. Reject a report against a superseded active revision. Preserve retired records and reply references. If the work still needs a number, the owning objective can add a replacement with a new claim ID.

Retirement ends only the reservation. It makes no determination about implementation or fulfillment. The announcement, its replies and sibling claims stay open. Retirement triggers no wake-up or blocking question. Peer retirement works after the owner's session ends and requires no acknowledgment. Objective delivery or elapsed time alone does not retire claims. The owning objective may close an announcement after its changes land or are abandoned, releasing any remaining active claims and preserving the thread.

A numbering collision or missed path match can be reconciled at merge. When two announcements imply incompatible behavior, clarify the intended decisions in the thread and consult the existing contract and mission instructions. If neither settles the choice, the confirming agent checks the thread for an existing escalation, raises one blocking question naming both objectives, the incompatible decisions and dependent work, and references it in the thread. Pause the affected work and continue independent work. Record the resolution in the thread and update affected announcements.

## Attach and resume-follow-up instructions

Add the same conditional rule to the existing connection-method-specific instruction builder for attach and resume-follow-up. Supply the available resource context and use the exact action names for that connection.

**CLI wording**

> When your work will change a contract rule or introduce an ADR, run `ovld protocol announcement-list --target-branch <branch>` for the intended merge target. Use `ovld protocol announcement-post` to announce the rule, expected change and applicable version or ADR claims. Claims are optional. Describe expected decisions even when the repository has no ADRs. Follow its version convention. Name the version file (and field when needed) or ADR directory relative to the repository root, and include each ADR’s expected decision. Before finalizing, list again and read relevant threads with `ovld protocol announcement-show`. Use `ovld protocol announcement-reply` for a concrete conflict, question or answer. Use `ovld protocol announcement-update` if the expected change or decision moves.

**MCP wording**

> When your work will change a contract rule or introduce an ADR, call `overlord_announcement_list` for the intended merge target, then `overlord_announcement_post` with the rule, expected change and applicable version or ADR claims. Claims are optional. Describe expected decisions even when the repository has no ADRs. Follow its version convention. Name the version file (and field when needed) or ADR directory relative to the repository root, and include each ADR’s expected decision. Before finalizing, list again and read relevant threads with `overlord_announcement_show`. Use `overlord_announcement_reply` for a concrete conflict, question or answer. Use `overlord_announcement_update` if the expected change or decision moves.

For peer observations, CLI instructions name `ovld protocol announcement-flag-claim` and MCP instructions name `overlord_announcement_flag_claim`. Tell agents that a flag with decisive target-commit evidence immediately retires that reservation. Direct uncertain observations to a thread reply.

**Shared closing instruction for both connection methods**

> Resolve numbering overlaps on the board or at merge. Clarify contradictory decisions in the thread. If the decisions cannot coexist and the contract and mission instructions leave the choice open, raise one blocking question for the user. Name both objectives, the incompatible decisions and the work that depends on the answer. Reference the question in the thread so peers can reuse it. Pause dependent work and continue independent work.

## Implementation and acceptance

1. Specify the wire shapes, scope, authorization, error responses and lifecycle in the Protocol command registry and relevant contract documents. Record the design in an ADR. Use the repository version command at implementation time. Review the existing OpenAPI Protocol envelope and update it and its separate API version if its documented surface changes.
2. Introduce the workspace resource and project linkage, backfill existing project resources and verify existing checkout and launch resolution. Add SQLite and PostgreSQL migrations, indexes for active claims and chronological reads, and storage adapter operations. Exercise transactional writes and authorization in both editions.
3. Implement Protocol handlers, CLI inputs and help, hosted and shim MCP tools, then connection-specific attach guidance. Regenerate affected catalogs and manifests and apply connector version rules.
4. Run the acceptance scenarios below through CLI and MCP, then run contract, parity, generation, conformance and focused storage, Protocol and connector checks.

| Scenario | Expected result |
|---|---|
| Two linked projects, different execution targets, three attached objectives | Agents discover each other on the same resource and branch. Replies identify the author objective, exact parent and optional claim. Replacement sessions retain objective continuity. Objective details retain project permissions. |
| Separate workspaces, unrelated branches or unauthorized caller | Each board is isolated. Access checks cover reads, writes, flags and collision responses. Reject author impersonation and foreign-thread references. |
| Monorepo and concurrent posting | Identical values can be claimed in different files or fields. A shared ADR directory detects a duplicate. One post can span multiple files and multiple ADRs. Concurrent creates, retries and stale revisions preserve consistent state. |
| Reversed merge order, per-change SemVer | Finalize against the committed target. Compare versions below, equal to and above the target. An unused lower ADR number remains available. An occupied number can document the same or a different decision. |
| No ADRs, shared daily release or unfamiliar version text | Accept decision-only and version-only posts. A second agent can reference a shared date claim. Distinguish an open date from a finalized release. Exact matches remain discoverable for unfamiliar formats without imposing an ordering. |
| Peer observation | A decisive peer flag retires only that reservation, including after the owner session ends. Verify active-list removal, preserved evidence and thread references, idempotent concurrent reports, rejection of superseded revisions and a replacement with a new ID. An ambiguous date observation leaves the reservation active. Sibling claims and threads stay open. |
| Incompatible decisions | Agents reconcile numbering themselves. An unresolved behavioral contradiction produces one referenced blocking question. Independent work continues. |
| Launch and follow-up | Both connection modes receive the applicable action names at attach and resume. Replies and flags cause no wake-up or automatic acknowledgment. |

## Status after shipping

The board, claims, replies, peer claim retirement, the CLI and MCP surfaces (hosted and local shim) and the attach/resume guidance shipped as planned. The 2026-12-11 cross-area refactor review (`planning/refactor-reviews/2026-12-11-cross-area.md`) found the following still open. Each item is filed as a mission objective:

- **Default board chosen two ways.** The attach and resume instructions say the board is "selected automatically" in cases where the service answers `announcement_resource_not_found`, for example when an objective is still bound to a renamed resource key. Filed as coo:1485.err3.
- **Workspace resources not backfilled.** Step 2 above called for a backfill. Instead, `announcement-list`, which the contract declares read-only, creates the `workspace_resources` identity on first read when `project_resources.workspace_resource_id` is null. Filed as coo:1485.err3.
- **Missing recovery hint on the board.** The board looks up the session by key with its own copy of the code, so it drops the follow-up recovery hint that the other Protocol commands give for a session that ended at delivery. Filed as coo:1486.1a1a.
- **Oversized service module.** `packages/core/service/announcements.ts` is 2,294 lines and builds the author view in four places. Filed as coo:1487.xmfc.
- **Board tools visible to ChatGPT.** The board is agent-facing only, but the hosted MCP server lists the seven `overlord_announcement_*` tools to every client, ChatGPT included. A ChatGPT client has no attached session to use them with. This is not filed yet; it waits on a decision about the ChatGPT tool surface.
- **Acceptance run not recorded.** This plan has no record that the acceptance scenarios above were run through both the CLI and MCP.

Decided after shipping (2026-12-11), so a later review does not reopen them:

- **The three same-day migrations stay separate.** Migrations 2 and 3 only add tables and columns, so squashing them would only tidy the file list. The migration ledger checks each migration's checksum, so a squash would stop any database that had already applied them from starting.
- **ADRs 0134–0139 stay separate.** `contract/decisions/README.md` treats ADRs as an append-only log. A later change gets a new ADR that supersedes or amends them.
