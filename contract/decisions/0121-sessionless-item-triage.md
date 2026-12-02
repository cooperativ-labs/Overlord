# ADR 0121: Session-less mission item triage

- Date: 2026-12-02
- Status: accepted
- Contract version: 182.20.0
- Supersedes: none (extends [ADR 0073](0073-agent-mission-item-inspection.md),
  [ADR 0079](0079-cross-mission-item-decisions.md) and
  [ADR 0081](0081-ledger-ranked-project-item-discovery.md))

## Context

Deliveries leave risks, human actions (for example "apply migration X") and suggested
objectives as `mission_items` rows. Agents can read and close them only from inside an
attached, undelivered session (`mission-items`, `project-items`, `close-items`), and a
person only one at a time in the webapp. Many items go stale: the migration was applied,
the risk was fixed by later work, the suggestion became obsolete. A periodic triage
routine — or a person at the CLI — has no objective to attach to, so it cannot find or
retire them.

## Decision

Add two session-less protocol subcommands, exposed through the CLI and both MCP surfaces
(`overlord_list_items`, `overlord_resolve_items`):

- `list-items` reads the live open items of one project (`--project-id`) or one mission
  (`--mission-id` / objective display id) with full text and detail, filtered by
  `--kind` and a case-insensitive `--query`, offset-paged (default 50, maximum 200),
  blocking human actions first. It requires `mission:read` in the resolved workspace and
  token project scope. Items of deleted missions or objectives are excluded.
- `resolve-items` closes 1..50 open items as `done` or `dismissed` with a required reason.
  Each entry is authorized like `PUT /api/mission-items/{id}/resolution` (`mission:update`
  on the item's mission, token consent and project scope, live source delivery) and is
  written independently, so a refusal skips only that entry. The decision is the caller's
  own person decision with entity-change source `protocol`. Unlike the webapp route, only
  `open` items close: an earlier decision is never overwritten and superseded rows are
  never decided.

Both deny the `project_automation` preset, like the session-bound item commands.

"Removing" a suggested objective is dismissing it. Rows are never deleted: they mirror
immutable accepted delivery reports, delivery cards show each item with its decision, and
a person can restore a mistaken dismissal.

## Consequences

Contract impact: minor. Two new protocol commands and MCP tools; no migration, no new
permission or role grant, no change to existing commands, item lifecycle, seen state,
narrative publication or receipts. Session-bound agent provenance (resolving objective,
session, delivery) remains the path for work done inside a mission; session-less closes
carry person provenance only, so they are attributed to the token's owner. Offset paging
is live, as for `mission-items`: callers restart after writes.

## Alternatives considered

- Recording session-less closes as agent decisions: the `mission_items` CHECK requires
  agent provenance to name a resolving objective, and inventing one would misattribute work.
- Hard-deleting dismissed suggestions: breaks the delivery card history and makes mistakes
  unrecoverable.
- An organization-wide read with no project: needs per-workspace fan-out and project-token
  filtering for little gain; a routine lists projects first and reads each.
