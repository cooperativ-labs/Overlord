# ADR 0160: Assign announcement board identities before reads

Date: 2026-12-12
Status: accepted
Supersedes: ADR 0133's lazy identity assignment and ADR 0139's board resource guidance
Contract impact: patch

## Context

Board guidance could promise automatic selection when a stale objective binding
would cause list or post to fail. Listing could also create an identity for a
project resource without one even though the Protocol command is read-only.

## Decision

- List, post and session guidance share one rule. An explicit key takes
  precedence over the objective's bound key. The only live resource is the
  default for an unbound objective. Preserve the existing 404 for stale keys
  so a renamed or deleted binding never silently changes the board.
- Assign the workspace resource identity in the project-resource insert.
  Preserve explicit sharing and verified provider matching. Backfill all
  missing links without editing the project resource's revision or timestamp,
  using tombstoned identities for tombstoned resources.
- Treat missing identities as invariant violations on board reads. Retain the
  existing physical column and REST response nullability to preserve schema
  compatibility during upgrades. The migration and current writers establish
  the invariant in both editions.

## Consequences

Neither the CLI nor MCP needs a new input or response field. The initial SQLite
and PostgreSQL migration history stays intact and existing board identities
continue to address the same posts.
