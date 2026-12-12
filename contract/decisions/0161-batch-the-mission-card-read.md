# ADR 0161: Batch the mission card read

Date: 2026-12-12
Status: accepted
Supersedes: ADR 0130's per-reference `mission-card` reads by `overlord_render_mission_cards`
Contract impact: minor

## Context

The hosted server and the local connector shim each resolved the render tool's
references with one `mission-card` read per mission, up to 25 reads for one call. Each
built its own `missing` list, so the two surfaces reported different reasons for the
same unreadable reference.

## Decision

- Add the read-only Protocol command `mission-cards`, which takes 1 to 25 mission
  references and returns cards and missing references in request order.
- Resolve and authorize every reference in its own owning workspace, with the same
  permissions as `mission-card`. An unreadable reference is reported, never fatal.
  Read the cards once per workspace.
- Both render implementations use this one read. `mission-card` is unchanged.

## Consequences

The MCP tool inputs and result shape do not change. A newer connector shim needs a
backend that has `mission-cards`, so the backend ships first.
