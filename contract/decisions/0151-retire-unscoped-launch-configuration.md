# ADR 0151: Retire unscoped agent catalog and launch settings routes

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.1.0
- Supersedes: none

## Context

The December 11 audit (coo:1482.ag7c) found fallback calls in the web app and
CLI. A repository-wide search found no other callers of the query-addressed
routes. OpenAPI identified their consumers as webapp, CLI or unverified.
Electron main and the Swift API client already use workspace-scoped URLs.
Authenticated HTTP callers lack an ambient workspace and had to supply an
explicit workspace even to the query-addressed operations.

## Decision

Remove all eight operations under `/api/agent-catalog` and
`/api/launch-settings`. Use the corresponding routes under
`/api/workspaces/{id}/`. The web app waits for a workspace before it fetches
either resource. The CLI uses the workspace of the mission or claim, or resolves
the active workspace or sole membership through `GET /api/workspaces`. When
workspace resolution fails, the CLI stops the settings request.

Keep loopback workspace resolution for consumers such as workspace listing,
metadata and the permission checks used by local Protocol and runner calls.
Workspace membership and launch permissions still govern the scoped routes.

## Consequences

Clients using query-addressed operations must switch to the workspace paths.
The web app in either desktop profile now uses those paths exclusively.
Electron main, iOS, hosted MCP, Protocol and connector interfaces need no
changes. This requires no data migration. The removal joins the existing
unreleased major contract change.

## Alternatives considered

Keeping query-addressed aliases would preserve a second URL for the same
workspace operation. Removing ambient workspace resolution altogether would
also affect workspace listing and loopback permission checks.
