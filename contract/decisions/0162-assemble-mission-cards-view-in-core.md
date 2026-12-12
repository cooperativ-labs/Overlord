# ADR 0162: Assemble the mission cards view in core

Date: 2026-12-12
Status: accepted
Supersedes: none
Contract impact: minor

## Context

ADR 0161 introduced a batch read for known mission references. Hosted MCP still
made a separate ranked search call for queries and assembled the view itself.
The CLI and connector clients can benefit from the same view through Protocol.

## Decision

- Add `mission-cards --view cards` for explicit IDs or a ranked query. Without
  the view flag, the existing explicit-ID batch keeps its current response.
- Core assembles `MissionCardsView` using the existing authorized ranked search
  and card batch reads. Protocol owns flag parsing and workspace authorization.
- Hosted MCP calls the cards view once for either input. It supplies public URLs,
  text and the host-specific widget size budget.

## Consequences

The existing Protocol route serves both modes. The local connector can continue
to use the original batch mode. Hosted MCP keeps its widget schema and behavior.
