# ADR 0153: Require a live runner registration for local target reachability

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.1.0
- Supersedes: none

## Context

The December 11 audit (coo:1482.dwft) found that OpenAPI listed only the CLI
as a consumer of the execution-target migration diagnostics endpoint. Searches
across the backend, core, CLI, web app, desktop, MCP, connectors, scripts,
database, contract, docs and native Swift app found just one runtime caller,
the migration check in `ovld doctor`.

The web app supplies device identity headers only from the desktop bridge.
The old browser pseudo-fingerprint lookup guard was for a retired web client.
The current desktop service starts the bundled CLI supervisor. Its first
claim carries a stable runner instance ID and writes a heartbeat before
looking for queued work, including with a co-located SQLite backend.

## Decision

Remove the migration diagnostics route and DTOs, the doctor check, and the
browser pseudo-fingerprint guard specific to acting target ID lookup. Local
reachability in project selection and workspace settings requires a recent
healthy or degraded runner registration. Device traffic remains available as
observation data. Virtual targets retain their existing reachability logic.

## Consequences

Clients see a local target as unreachable before its first runner heartbeat,
even if the acting machine has made recent CLI calls. Desktop and native
mobile keep the existing reachability response shapes. MCP, Protocol and
connectors keep their existing command surfaces. The removal joins the
existing unreleased major contract change.

The [read-only audit query](../../database/docs/scripts/audit-stale-backend-execution-targets.sql)
identifies candidate hosted targets and any active requests pinned to them.
A cleanup migration would need verified historical backend fingerprints and
workspace-specific decisions about resource links and queued work. A current
hostname or a missing heartbeat cannot establish those facts.
