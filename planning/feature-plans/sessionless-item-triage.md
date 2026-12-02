# Session-less mission item triage (coo:1434)

Contract impact: minor (182.19.0 → 182.20.0, ADR 0121).

## Problem

Deliveries record risks, human actions and suggested objectives as `mission_items` rows.
Agents could only read and close them from inside an attached, undelivered session
(`mission-items`, `project-items`, `close-items`); people could only decide them one at a
time in the webapp. A periodic routine that sweeps for applied migrations, fixed risks and
obsolete suggestions has no objective to attach to, so stale items accumulated (1,748 open
in the Overlord project at the time of writing).

## Investigation

- Storage already exists: `mission_items` (ADR 0060) with `kind` risk|human_action|suggestion
  and `status` open|done|dismissed|superseded. "Live" = `open` with a live source delivery.
- A person-decision write path already exists (`PUT /api/mission-items/{id}/resolution`,
  `closeMissionItemAsPerson`), authorized by `mission:update` on the item's mission.
- Agent provenance requires a resolving objective (CHECK constraint), so a session-less caller
  cannot honestly record agent closes. Person provenance (the token's owner) is correct.
- "Removing" a suggestion is dismissing it: rows mirror immutable accepted reports and delivery
  cards show every item with its decision; deletion would lose history and be unrecoverable.

## Design

| Surface | Read | Decide |
| --- | --- | --- |
| Protocol / CLI | `ovld protocol list-items` | `ovld protocol resolve-items` |
| MCP (hosted + local shim) | `overlord_list_items` | `overlord_resolve_items` |

- `list-items --project-id <ref> | --mission-id <ref> [--kind] [--query] [--limit] [--offset]`:
  `mission:read`, full text and detail with source mission/objective, blocking actions first,
  default 50 / max 200, excludes deleted missions and objectives.
- `resolve-items --close-items-json '[{ id, status: done|dismissed, reason }]'`: 1..50 entries,
  validated before any write; each entry authorized (`mission:update`) and written on its own;
  only open items close (never overwrites an earlier decision); person provenance with
  entity-change source `protocol`; skipped entries report `not_found|forbidden|not_open|
  superseded|duplicate`.
- Both deny the `project_automation` preset, matching the session-bound item commands.

## Implementation

- `packages/core/service/open-items.ts` — `listOpenItems` (resolution, validation, source enrichment).
- `packages/core/service/mission-items.ts` — `listMissionItems` gains `query` (escaped LIKE over
  text and detail) and `liveSourcesOnly`; `closeMissionItem` gains `openOnly`.
- `backend/mission-item-resolutions.ts` — `parseResolveItemsEntries`, `resolveMissionItemsAsPerson`.
- `backend/protocol/items.ts` — the two subcommands, registered in `backend/protocol.ts`.
- MCP catalog (`packages/contract/src/mcp-tools.ts`), hosted handlers (`mcp/server.ts`), local
  shim handlers and regenerated catalog (`connectors/core/scripts/overlord-mcp.mjs`).
- CLI help, command reference, public docs, contract documents and ADR 0121.

## Example routine

1. `overlord_list_items { projectId, kinds: ["human_action"] }` — page until `nextOffset` is null.
2. For each item, check the evidence (migration applied? file/feature exists? risk fixed?).
3. `overlord_resolve_items { closeItems: [{ id, status: "done", reason: "Migration 2026… applied in prod (schema_migrations)" }] }`.
4. Repeat with `kinds: ["risk"]` and `["suggestion"]`, dismissing what no longer applies.
5. Restart at offset 0 after resolving, since offset paging is live.
