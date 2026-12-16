# Agent-orchestrated objective launch

Mission coo:1528 · supersedes the original "shared launch path / drop synthetic queue" framing

Contract impact: minor

## 1. Goal

Let an external AI agent orchestrate a mission: read the objectives, launch any of them in
whatever order it judges best, run several in parallel, and review each delivery before deciding
what to launch next. Keep the human path intact: a user-ordered, linear Run Queue (and Mission Run
preview/start) for people who want sequential execution.

The user-selected order belongs to the human path only. An orchestrating agent is not bound by
`objectives.position`, and nothing in the new path may consult it.

## 2. Findings that shape the design

1. **Direct launch already carries what an agent needs.** `launchObjective`
   (`backend/execution/launch.ts`) checks `EXECUTION_REQUEST_CREATE`, resolves the execution
   target, snapshots agent/model/effort onto the objective, enforces the mission sibling lock,
   returns an existing active request instead of duplicating, and links a queued objective's entry
   to the new request. It does not look at objective position.
2. **Parallelism is a mission flag, not a count.** `missionAllowsParallelObjectives` reads
   `missions.allow_parallel_objectives`. When true, `findConflictingActiveSibling` returns null;
   there is no numeric cap and no resource-key conflict check (`resourceKey` is accepted but no
   longer read). Mission Run's `parallelism` is its own cap and does not exist at mission level.
   When false, any other objective in `PARALLEL_BLOCKING_OBJECTIVE_STATES` holds the lock.
3. **The sibling lock is enforced in two places.** `launch.ts` for direct launch, and
   `createExecutionRequest` only when `requestedSource === 'run_queue'`
   (`packages/core/service/execution-requests.ts`). A new source would get no database-level
   guard unless the shared primitive supplies one.
4. **Runner claim and stale recovery are source-agnostic except for `run_queue` and
   `local_target_mutation`.** The claim query accepts a request whose objective is in a launchable
   state; stale-launch recovery treats everything except `run_queue` by objective state. A new
   `agent` source therefore behaves like `webapp`, which is what we want.
5. **Auto-advance is queue membership.** `autoAdvance` is derived from a queue entry or
   `queue_member` (`backend/repository.ts` ~1942, ~7803). Objectives that are not in a queue never
   auto-advance, so an agent launching unqueued objectives cannot trigger a position-ordered
   cascade.
6. **Direct launch resumes the objective's queue** (`resumeRunQueueForObjective`) as an explicit
   human "start" gesture. An agent launching a queued objective out of order must not do that, or
   the dispatcher may start the following entries unprompted.
7. **Why agents drifted to Mission Run.** `overlord_launch_objective` says "Use this only when the
   user explicitly asks to start a particular objective", records `requested_source: 'webapp'`,
   and cannot launch several objectives in one call. Mission Run looked like the sanctioned
   orchestration path, and creates a paused synthetic one-entry queue per unqueued objective to
   reuse the dispatcher.

## 3. Decision

Agents orchestrate with direct launch plus mission status. Humans keep Run Queue and Mission Run.
Mission Run, its synthetic queues and the dispatcher are not changed by this plan.

## 4. Changes

### 4.1 Shared launch primitive (no behavior change)

- New `packages/core/service/launch-objective.ts` holding the body of the `launchObjective`
  transaction: launchable-state check, sibling lock, target and resource checks, assignment
  snapshot, `recordChange`, launch-config resolution, active-request return, request creation,
  queue-entry linkage.
- Inputs: objective id, actor ctx, agent/model/effort/target/override, `source`, `resumeQueue`,
  optional `idempotencyKey` and metadata.
- Lock order stays mission (`FOR NO KEY UPDATE`) then objective, matching queue dispatch.
- The primitive enforces the sibling lock for every source, under the mission lock, so it no
  longer depends on the `run_queue`-only check in `createExecutionRequest`.
- `backend/execution/launch.ts` becomes an adapter (stale-request preflight, REST/protocol
  mapping, permission). Existing single launch output and semantics are unchanged.

### 4.2 Request source `agent`

- New open-vocabulary value in `requested_source` (`contract/data/README.md`).
- The batch command records `agent`; metadata carries `launchedBy: 'agent'`, the actor, and the
  batch `operationId` when given.
- Single `launch-objective` keeps `webapp` for the REST path. Whether the protocol/MCP single launch
  also records `agent` is an open decision (section 7).
- Grep and update every consumer that branches on `webapp` or `run_queue` (UI labels, activity
  feed, audit, webhooks) before merging.

### 4.3 `agent` optional on launch

- When omitted, use the objective's `assigned_agent`; manual/human is rejected as today.
- `overlord_launch_objective` accepts the same relaxation.

### 4.4 New `launch-objectives` protocol command / `overlord_launch_objectives` MCP tool

- Flags: `--mission-id`, optional `--operation-id`, `--objectives-file` (JSON array, 1 to 20
  items). Item: `objectiveId`, optional `agent`, `model`, `reasoningEffort`, `executionTargetId`.
- Items are evaluated in the order supplied. Each runs through the primitive in its own
  transaction with `resumeQueue: false` and `source: 'agent'`.
- Per-item result: `launched` (request), `already_active` (existing request), or `rejected` with
  `reason` in `sibling_active | not_launchable | manual | no_instruction | permission |
  target_unavailable | not_found | wrong_mission`.
- Partial success is the default; no atomic mode in v1. On a serial mission (flag off) the first
  item launches and the rest return `sibling_active`.
- Idempotency: with `--operation-id`, request key `agent_launch:<operationId>:<objectiveId>`
  (createExecutionRequest returns the existing request). Without it, the active-request check
  prevents duplicates.
- Response: new `LaunchObjectivesResultDto { missionId, results[] }`. Protocol-only; no REST route
  in v1, so `api/openapi.yaml` is untouched unless a route is added later.

### 4.5 Capacity in mission status

Add an optional `capacity` object to `overlord_mission_status` (protocol and MCP):

```
capacity: {
  parallelAllowed: boolean,        // missions.allow_parallel_objectives
  activeObjectiveIds: string[],    // objectives in PARALLEL_BLOCKING_OBJECTIVE_STATES
  launchableNow: string[],         // would be accepted by launch-objectives right now
  held: [{ objectiveId, reason }]  // sibling_active | manual | no_instruction | not_launchable
}
```

- Computed from `findSiblingLockHolders`, `missionAllowsParallelObjectives` and objective state,
  so status and launch cannot disagree.
- Advisory: launch re-checks under the lock.
- Include it in the status `cursor` so `waitMs` wakes when capacity changes.
- Wording must say `launchableNow` is a snapshot, not a reservation.

### 4.6 Descriptions and guidance

- Reword `overlord_launch_objective` and describe `overlord_launch_objectives`: allowed when the
  user has asked the agent to orchestrate the mission; the agent chooses the order.
- Describe `overlord_mission_run` as the human preview-and-run path, not for orchestrating agents.
- Add an orchestration guide to the connector plugin docs: read status, pick from `launchableNow`,
  launch, wait on status, review the delivery, then launch more or add follow-up objectives.
- Run the connector-versions sync and the drift-review skill (API, CLI, MCP, plugins, docs/public,
  CLI README).

### 4.7 Contract and generated artifacts

- `contract/protocol-commands.yaml`: add `launch-objectives`, relax `launch-objective --agent`,
  describe `capacity`. `contract/protocol.md`, `contract/data/README.md` (new source value).
- `yarn version:contract minor`, CHANGELOG entry, `yarn connectors:mcp-tools`,
  `yarn connectors:capabilities`, protocol flag generation.
- Protocol.md and data README changes require a new ADR under `contract/decisions/` (release
  range check rule 4). Record: agents orchestrate via direct launch; Mission Run is the human path;
  agent launches do not resume queues.
- Conformance manifests are not restamped (minor).

## 5. Out of scope

Mission Run, synthetic per-objective queues, the Run Queue dispatcher and its `run_queue` source
are unchanged. Retiring or simplifying Mission Run can follow once agents no longer use it.

## 6. Tests

- Primitive: single launch output identical before and after extraction (existing
  `backend/launch.test.ts` and queue tests stay green).
- Batch on a parallel mission: N objectives launch in the supplied order, not position order.
- Batch on a serial mission: first launches, rest `sibling_active`.
- Re-sending a batch (same and different `operationId`): `already_active`, no duplicate requests.
- Agent launch of a queued objective in a paused queue leaves the queue paused and links the entry.
- Manual, non-launchable, no-instruction, cross-mission and unauthorized items get the right
  reason; one bad item does not stop the rest.
- Cross-entry concurrency: direct launch, batch launch and the dispatcher racing for one objective
  and for siblings of one serial mission produce exactly one active request and no deadlock, on
  SQLite and Postgres.
- `capacity` equals what launch would accept, including after launches, deliveries and mission
  flag changes; the status cursor changes with it.
- Runner claim and stale recovery treat `agent` requests like `webapp` requests.

## 7. Open decisions and verification

1. Should protocol/MCP single `launch-objective` record `agent` (consistent) or stay `webapp`
   (zero behavior change)? Default proposed: `agent` for protocol/MCP, `webapp` for REST.
2. Should single `launch-objective` also stop resuming queues? Default: no; unchanged.
3. Verify a paused queue stays paused when an agent-launched entry delivers (queue advance code on
   delivery, not read yet).
4. Verify the `agent` source in every consumer (UI, activity feed, webhooks, audit).
5. Confirm `capacity` fits the existing mission-status response and cursor without a REST schema
   change; if it does touch `api/openapi.yaml`, bump `info.version`.

## 8. Slices

1. Primitive extraction, no behavior change, with tests.
2. `agent` source, optional agent, `launch-objectives` command, contract files, generated artifacts.
3. `capacity` in mission status.
4. Descriptions, orchestration guide, connector sync, ADR, version bump and changelog.
