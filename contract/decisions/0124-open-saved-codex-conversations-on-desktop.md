# ADR 0124: Open saved Codex conversations on desktop

- Date: 2026-12-04
- Status: accepted

## Context

The owner-only mission detail can hold local Codex links captured by an
authorized Mac supervisor. The receiving machine and the specific saved
thread both matter when opening a local route.

## Decision

Use an optional macOS-only IPC method callable by the main shell document.
The renderer passes mission, objective, and saved reference UUIDs. Electron
main looks up the reference under the active signed-in profile and resolves the
native execution target in the mission workspace using the existing launch
settings read. It validates the exact stored route and dispatches it only when
the targets match. Generic external IPC and window navigation cannot dispatch
the Codex scheme. The IPC response reports OS acceptance, unavailability, or
OS rejection without returning the destination or a native error.

Passing the renderer's URL and target would remove the extra round trip and
would also leave the final provenance and target check under renderer control.
Reusing authenticated reads keeps ownership enforcement with the REST layer.

## Consequences

Contract impact: minor. The SPA feature-detects the bridge and consumes the
existing optional projection. Electron adds two authenticated reads for an
eligible open. REST wire shapes, database, CLI, MCP, and mobile interfaces
require no changes.
