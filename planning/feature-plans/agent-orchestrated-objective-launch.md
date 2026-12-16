# Agent-orchestrated objective launch

Mission coo:1528 · supersedes the original "shared launch path / drop synthetic queue" framing

Contract impact: Part A minor, Part B major (shipped as separate slices and releases)

Decisions are in section 3; remaining PM questions are in section 10 (all answered or assigned).

## 1. Goal

Let an external AI agent orchestrate a mission:

- read the objectives and launch any of them, in whatever order it judges best;
- launch several at once and run them in parallel;
- choose per objective where each one runs: a user-declared execution target (for example the
  user's Mac or a virtual target), the user's default, or inline in the orchestrator's own
  environment through a subagent;
- review each delivery before deciding what to launch next.

Keep the human path intact: the user-ordered, linear Run Queue for people who want sequential
execution. Mission Run is left unchanged; its future is decided separately in mission coo:1534. The user-selected order belongs to the human path only. An
orchestrating agent is not bound by `objectives.position`, and nothing in the new path may consult
it.

## 2. Findings that shape the design

1. **Direct launch already carries most of what an agent needs.** `launchObjective`
   (`backend/execution/launch.ts`) checks `EXECUTION_REQUEST_CREATE`, resolves the execution
   target, snapshots agent/model/effort, enforces the mission sibling lock, returns an existing
   active request instead of duplicating, and links a queued objective's entry to the new request.
   It does not look at objective position.
2. **Parallelism is a mission flag, not a count.** `missions.allow_parallel_objectives`
   (`missionAllowsParallelObjectives`), on by default. When true, `findConflictingActiveSibling`
   returns null; there is no numeric cap and resource keys are no longer read. When false, any
   other objective in `PARALLEL_BLOCKING_OBJECTIVE_STATES` holds the lock. Mission Run's
   `parallelism` is its own cap.
3. **The sibling lock is enforced in two places.** `launch.ts` for direct launch, and
   `createExecutionRequest` only when `requestedSource === 'run_queue'`. A new source gets no
   database-level guard unless the shared primitive supplies one.
4. **Runner claim and stale recovery match on status.** Runners claim `queued` requests; stale
   recovery handles `claimed` (expired claim), `launching` and stuck `launched`. Other than
   `run_queue` and `local_target_mutation`, sources are treated by objective state, so a new
   `agent` source behaves like `webapp`.
5. **Auto-advance is queue membership** (`backend/repository.ts` ~1942, ~7803). Unqueued
   objectives never auto-advance.
6. **Direct launch resumes the objective's queue** (`resumeRunQueueForObjective`), a human "start"
   gesture. An agent launch must never do that. Direct launch also links a queued objective's
   entry to the new request (`running`); delivery removes the entry and ticks the dispatcher
   (`packages/core/service/run-queue.ts` ~204), which keeps the queue truthful.
7. **The default target is already the user's web-app selection.** With no explicit target,
   `resolveLaunchExecutionTarget` (`packages/core/service/project-execution-target.ts:843`) uses
   `resolveProjectExecutionTargetForLaunch`: the launching user's `selectedExecutionTargetId` in
   `project_user_preferences` (per user, per project). `null` means any eligible runner may claim.
   An explicit target is checked against `listEligibleProjectExecutionTargets` (reachable, primary
   resource connected) and refused with `execution_target_not_eligible`.
8. **Agents cannot discover targets.** No protocol command or MCP tool lists eligible execution
   targets.
9. **Inline execution has no reservation today.** A subagent can `attach --objective-id`, but the
   objective stays draft until it does, a second launch can double-assign it, a dead subagent leaves
   nothing to recover, and an unpinned attach rediscovers "the next runnable draft".
10. **`execution_requests.status` is a closed vocabulary with a CHECK constraint**
    (`database/postgres/migrations/002_initial_core.sql:689`; same list in SQLite and
    `contract/data/README.md`). `launch_mode` (`run`, `ask`) is unrelated to where work runs.
11. **Existing timers** (`packages/core/service/execution-requests.ts:70-83`): `CLAIM_TTL_MS` 15 min,
    `LAUNCH_ATTACH_TTL_MS` 15 min (launched to session attach), `LAUNCH_START_TTL_MS` 10 min.
12. **Why agents drifted to Mission Run.** `overlord_launch_objective` says "Use this only when the
    user explicitly asks", records `requested_source: 'webapp'`, and launches one objective per
    call. Mission Run looked like the sanctioned orchestration path.

## 3. Decisions

Status: **Decided** by the PM in discussion, or **Proposed** (the plan's default, not yet confirmed;
see section 10).

| # | Decision | Status |
| --- | --- | --- |
| D1 | The original objective (make Mission Run start unqueued objectives without a synthetic queue) is superseded. The goal is agent orchestration, not a Mission Run refactor. | Decided |
| D2 | Agents orchestrate with direct launch plus mission status. Humans keep Run Queue. Mission Run, its synthetic queues and the dispatcher are not changed here; Mission Run's future is mission coo:1534. | Decided |
| D3 | The user-selected order (`objectives.position`) is for humans running a mission sequentially. An orchestrating agent chooses its own order; the agent path never consults position. | Decided |
| D4 | Parallelism is the mission flag `allow_parallel_objectives`, on by default. No numeric cap is added. On a serial mission the sibling lock still allows one active objective. | Decided |
| D5 | Agents can launch several objectives in one call (`launch-objectives`, 1 to 20 items). | Decided |
| D6 | Batch launch is partial success: items are tried in the supplied order, each independently, with a per-item result. No atomic mode in v1. | Decided |
| D7 | Mission status gains `capacity` (parallel allowed, active objectives, launchable now, held with reasons, default executor). It is computed from the same checks as launch, so the two cannot disagree. | Decided |
| D8 | **Agents disregard Run Queues.** Queued objectives are treated exactly like unqueued ones for eligibility, ordering and `capacity`. Agent execution never unpauses or resumes a queue. Bookkeeping follows the objective: a launched entry is linked as `running` and removed on delivery, so untouched objectives stay waiting in the paused queue, and resuming it later dispatches only those. | Decided |
| D9 | Each launched objective has an executor chosen per objective: `default`, `target` (an `executionTargetId` the user declared and can access) or `inline` (the orchestrator runs it, usually through a subagent). | Decided |
| D10 | The default executor is the launching user's web-app target selection for the project, resolved at launch time; `null` means any eligible runner. No mission-level executor field. Inline is never a default. | Decided |
| D11 | No silent fallback: an unreachable default or explicit target is rejected with `target_unavailable`. | Decided |
| D12 | Agents can list execution targets (`list-execution-targets`) and see the default executor. | Decided |
| D13 | Inline uses a new execution request status, `delegated`. The major contract change is accepted. Chosen over an `execution_mode` column because it fails safe: runner claim and recovery paths ignore an unknown status by default. | Decided |
| D14 | Delegation lease: default 15 minutes (reuses `LAUNCH_ATTACH_TTL_MS`), optional `leaseSeconds` bounded 60 to 1800, renewable by re-sending with the same operation id, and attach after expiry is refused. The 30-minute cap keeps a crashed orchestrator from stranding an objective for long; renewal covers longer waits. | Decided |
| D15 | **Every agent launch is an `agent` launch.** All protocol/MCP launches, single (`launch-objective`) and batch, record `requested_source: 'agent'` and never unpause or resume a queue. Only the web-app Run button (REST) keeps `webapp` and its existing resume behavior. A person running `ovld protocol launch-objective` by hand no longer starts the objective's queue. | Decided |
| D19 | **One launch mechanism per mission at a time.** When an agent launch succeeds while a queue that holds a not-yet-started objective of the same mission is running (unpaused), that queue is paused in the same transaction. Entries already in flight keep running; the queue just stops dispatching new ones. The launch result reports the paused queue ids, and each pause is recorded as a mission event. A person resumes the queue when they want it to take over again. | Decided |
| D20 | No extra restriction on which targets an agent may use: it can launch onto any target its user can access. | Decided |
| D21 | Parallel inline runs share the orchestrator's checkout. Isolation is the orchestrator's responsibility; it may open a separate checkout or worktree when it judges that necessary. | Decided |
| D22 | The D19 pause applies to the whole queue, even when it also holds other missions' objectives. The clean alternative is a separate feature (mission coo:1535): `dequeue-mission` removes all of a mission's objectives from their queues in one call, and orchestrating agents call it before their first launch so no shared queue is paused. | Decided |
| D16 | Ship in two releases: Part A (minor) first, then Part B (major). | Decided |
| D17 | No migration for in-flight work: no missions will be executing when this ships. Old previews and runs can be discarded. | Decided |
| D18 | The orchestrator is an external agent, so its own objective counting toward the mission's active objectives is out of scope. | Decided |

## 4. Part A: batch launch, targets and capacity (minor)

### A1. Shared launch primitive (no behavior change)

- New `packages/core/service/launch-objective.ts` holding the body of the `launchObjective`
  transaction: launchable-state check, sibling lock, target and resource checks, assignment
  snapshot, `recordChange`, launch-config resolution, active-request return, request creation,
  queue-entry linkage.
- Inputs: objective id, actor ctx, agent/model/effort/target/override, `source`, `resumeQueue`,
  optional `idempotencyKey` and metadata. Part B adds `executor`.
- Lock order: mission (`FOR NO KEY UPDATE`) then objective, matching queue dispatch.
- Enforces the sibling lock for every source under the mission lock.
- `backend/execution/launch.ts` becomes an adapter (stale-request preflight, REST/protocol mapping,
  permission). Existing single launch is unchanged.

### A2. Request source `agent`

- New open-vocabulary `requested_source` value (`contract/data/README.md`).
- Every protocol/MCP launch, single and batch, records `agent` and passes `resumeQueue: false`
  (D15); REST keeps `webapp` and its resume behavior. Metadata: `launchedBy: 'agent'`, the
  actor, the batch `operationId` when given, and the executor kind.
- Grep and update every consumer that branches on `webapp` or `run_queue` (UI labels, activity
  feed, audit, webhooks).

### A3. `agent` optional on launch

Default to the objective's `assigned_agent`; manual/human still rejected. Applies to
`overlord_launch_objective` and the batch command.

### A4. `launch-objectives` protocol command / `overlord_launch_objectives` MCP tool

- Flags: `--mission-id`, optional `--operation-id`, `--objectives-file` (JSON array, 1 to 20
  items). Item: `objectiveId`, optional `agent`, `model`, `reasoningEffort`, and `executor`:
  `{ kind: 'default' }` (or omitted), `{ kind: 'target', executionTargetId }`, and in Part B
  `{ kind: 'inline', leaseSeconds? }`. Until Part B ships, `inline` is rejected with
  `executor_unsupported`.
- Items are evaluated in the order supplied, each in its own transaction through the primitive with
  `source: 'agent'` and `resumeQueue: false`. Queue membership is ignored (D8); a queued
  objective's entry is linked as `running`, and its queue is never unpaused or resumed.
- Queue pause (D19): when an item launches, every unpaused queue holding a not-yet-started entry
  of the same mission is paused in that item's transaction, following the dispatcher's lock order.
  In-flight entries keep running. The response lists `pausedQueueIds`; each pause records a mission
  event naming the agent launch as the cause. The same applies to single `launch-objective` from
  protocol/MCP.
- Per-item result: `launched` (request, resolved target), `already_active` (existing request), or
  `rejected` with `reason` in `sibling_active | not_launchable | manual | no_instruction |
  permission | target_unavailable | executor_unsupported | not_found | wrong_mission`.
  `target_unavailable` carries a sub-reason (`unreachable`, `resource_not_connected`,
  `agent_unsupported`, `no_access`).
- Partial success; no atomic mode in v1. On a serial mission the first item launches and the rest
  return `sibling_active`.
- Idempotency: with `--operation-id`, request key `agent_launch:<operationId>:<objectiveId>`.
  Without it, the active-request check prevents duplicates.
- Response `LaunchObjectivesResultDto { missionId, results[], pausedQueueIds[] }`. Protocol-only; no REST route.

### A5. Target validation

- Explicit and default targets go through the same eligibility check: reachable, project resource
  for the objective's `resourceKey` connected, and the target's runner registrations support the
  agent. Failure returns `target_unavailable`; never fall back to another target.
- A `null` default (any eligible runner) is allowed and reported as such.

### A6. `list-execution-targets` protocol command / MCP tool (read-only)

- Input: `--project-id` (or `--mission-id`). Requires `project:read` and only lists targets the
  caller can access.
- Output: eligible targets (id, type, label, device label, reachable, resource connected per
  resource key, supported agents) and `defaultExecutor` (the caller's web-app selection, or
  "any eligible").

### A7. `capacity` in mission status

Optional object on `overlord_mission_status` (protocol and MCP):

```
capacity: {
  parallelAllowed: boolean,
  activeObjectiveIds: string[],
  launchableNow: string[],
  held: [{ objectiveId, reason }],    // sibling_active | manual | no_instruction | not_launchable
  defaultExecutor: { kind: 'target', executionTargetId, label, reachable } | { kind: 'any' }
}
```

- Computed from `findSiblingLockHolders`, `missionAllowsParallelObjectives`, objective state and
  the caller's target selection, so status and launch cannot disagree.
- Advisory snapshot, not a reservation; launch re-checks under the lock.
- Queue membership is not considered and not reported (decision 6).
- Included in the status `cursor` so `waitMs` wakes on capacity changes.
- If this touches `api/openapi.yaml`, bump `info.version`.

### A8. Descriptions and guidance

- Reword `overlord_launch_objective` and describe the new tools: an agent the user asked to
  orchestrate a mission may launch objectives in its own chosen order and choose their executor.
- Leave `overlord_mission_run` unchanged except a pointer that orchestrating agents should use
  `launch-objectives`. (Calling it the human path was unverified: ADR 0113 describes it as a
  coordinator tool, and it is exposed through protocol and MCP. Mission coo:1534 decides its future.)
- Orchestration guide in the connector plugin docs: read status and targets, pick from
  `launchableNow`, choose an executor, launch, wait on status, review the delivery, then launch more
  or add follow-up objectives.
- Connector-versions sync and the drift-review skill.

### A9. Contract

`contract/protocol-commands.yaml` (new commands, relaxed `--agent`, `capacity`),
`contract/protocol.md`, `contract/data/README.md` (`agent` source); `yarn version:contract minor`;
CHANGELOG; `yarn connectors:mcp-tools`; `yarn connectors:capabilities`; protocol flags; ADR
(agents orchestrate via direct launch, Mission Run unchanged pending coo:1534, agent launches do not resume
queues, per-objective executor with web-app default); `yarn contract:check`.

## 5. Part B: inline executor and `delegated` status (major)

Implemented on branch `claude/agent-orchestration-part-b` (objective coo:1528.z34m), contract
189.0.0, ADR 0171. Differences from this plan: cancellation is the existing request clear (status
`cleared`); `failed` is reserved and not produced; an ended delegation returns its objective to
`draft`; the batch reason `executor_unsupported` is replaced by `delegation_expired`; MCP attach
gains `executionRequestId`. Session liveness after an inline attach is only the agent session's
heartbeat and end (open verification item 4).

### B1. Status and storage

- Add `delegated` to `execution_requests.status`: a request reserved for a named orchestrator to
  attach a session to, never claimable by a runner.
- New nullable column `delegation_expires_at`. Do not reuse `claim_expires_at`.
- Migrations: Postgres (replace the CHECK constraint) and SQLite (table rebuild for the CHECK),
  under `database/postgres/migrations/` and `database/sqlite/migrations/`, preserving data.

### B2. Inline launch

- `executor: { kind: 'inline', leaseSeconds? }` creates a `delegated` request: no
  `execution_target_id`, `requested_source: 'agent'`, `delegation_expires_at = now + lease`.
- The objective moves to `launching`, so it holds the sibling lock and shows as active in
  `capacity`.
- Result includes `executionRequestId`, `delegationExpiresAt`, and the exact attach command for the
  subagent.
- Lease: default `LAUNCH_ATTACH_TTL_MS` (15 min); `leaseSeconds` bounded 60 to 1800.
- Renewal: re-sending `launch-objectives` with the same `--operation-id` for a live delegation
  returns `already_active` and extends `delegation_expires_at` by its lease.

### B3. Attach

- `attach --execution-request-id <id>` accepts a `delegated` request, binds the session, moves the
  request to `launched` and the objective to executing, in one transaction.
- Refuse attach to an expired or cancelled delegation with `delegation_expired`; the orchestrator
  launches again.
- Record the attaching agent identity as today; it may differ from `assigned_agent`.

### B4. Lifecycle, recovery and cancellation

- `delegated` to `launched` (attach), `expired` (lease lapsed), `cancelled`, or `failed`.
- Stale recovery expires a lapsed delegation (never requeues it) and resets the objective the same
  way existing launch expiry does.
- Existing request cancellation accepts `delegated`.

### B5. Safety audit of status consumers

- Add `delegated` to `ACTIVE_EXECUTION_REQUEST_STATUSES` for the duplicate-launch check, after
  auditing every use of that list (for example target deletion and queue reconciliation).
- Confirm runner claim, claim long-poll, the Postgres queue-wake trigger and stale recovery never
  return or requeue a `delegated` request.
- Update `ExecutionRequestDto` status in `api/openapi.yaml` (bump `info.version`), generated types,
  UI status labels, activity feed, and queue-entry reconciliation.

### B6. Inline caveats (document, do not solve)

- Inline runs get no Runner Layer worktree isolation. Parallel inline subagents sharing a checkout
  are the orchestrator's responsibility.
- Orchestrators should delegate just before spawning the subagent, not far ahead.

### B7. Contract (major)

`contract/data/README.md` (status vocabulary, new column, closed vocabulary list),
`contract/protocol.md` and `protocol-commands.yaml` (attach accepts `delegated`, inline executor,
`delegation_expired`), `contract/architecture.md` if request lifecycle is described there;
`yarn version:contract major`; restamp every conformance manifest; CHANGELOG with migration and
compatibility explanation; ADR (new status, fail-safe rationale, lease policy).

## 6. Out of scope

Mission Run, synthetic per-objective queues, the Run Queue dispatcher and its `run_queue` source.
A mission-level executor override. Retiring Mission Run.

## 7. Tests

Part A:
- Single launch output identical after extraction (existing `backend/launch.test.ts`, queue tests).
- Batch on a parallel mission launches in the supplied order, not position order.
- Batch on a serial mission launches the first and rejects the rest with `sibling_active`.
- Re-sending a batch returns `already_active`, no duplicate requests.
- Single protocol/MCP `launch-objective` on a queued objective records `agent` and leaves its
  queue paused; the web-app Run button still resumes it.
- Running queue holding X (in flight) and Y, Z (waiting) of one mission: an agent launches Z. The
  queue is paused in the same transaction, X keeps running, Y is not dispatched when X delivers,
  `pausedQueueIds` names the queue, and a mission event records the pause. A failed or rejected
  agent launch pauses nothing.
- Paused queue holding X, Y, Z: the agent launches Z and Y (in that order, in parallel). The queue
  stays paused, Z and Y show as running and drop out on delivery, X stays waiting, and resuming the
  queue later dispatches only X.
- `capacity.launchableNow` includes queued objectives exactly as launch accepts them.
- Manual, non-launchable, no-instruction, cross-mission, unauthorized and `inline` (before Part B)
  items get the right reason without stopping the others.
- Default executor resolves to the caller's web-app selection; changing the selection changes later
  launches; an unreachable default or explicit target returns `target_unavailable` with no fallback.
- `list-execution-targets` lists only accessible targets and matches launch eligibility.
- `capacity` matches what launch would accept; its cursor changes with it.
- Cross-entry concurrency (direct launch, batch launch, dispatcher) yields one active request per
  objective and one active objective per serial mission, no deadlock, on SQLite and Postgres.
- `agent` requests are claimed and recovered like `webapp` requests.

Part B:
- Inline launch creates `delegated`; no runner claim, long-poll, wake trigger or recovery path
  returns or requeues it.
- Attach with the request id binds it and moves request and objective; attach after expiry or
  cancellation returns `delegation_expired`.
- Lease expiry expires the request and frees the objective; renewal with the same operation id
  extends it; `leaseSeconds` bounds are enforced.
- A second launch of a delegated objective returns `already_active`.
- Migrations preserve existing rows on SQLite and Postgres.

## 8. Open verification

1. A paused queue stays paused when an agent-launched entry delivers (strong evidence from the
   planner tests at `automations/src/objective-manager/rules.test.ts` ~381; not proven).
   Also confirm that pausing a running queue (D19) cannot race the dispatcher into a duplicate
   dispatch: the pause and the agent's request must commit before any concurrent tick can
   dispatch another entry of that mission.
2. No consumer mishandles the `agent` source or the `delegated` status, including the sibling
   `mobile` repository (not visible from this repo).
3. `capacity` fits the existing status response without a breaking schema change.
4. How session liveness is detected after attach for inline runs.

## 9. Slices

1. A1 primitive extraction, no behavior change.
2. A2 to A5: `agent` source, optional agent, `launch-objectives`, target validation.
3. A6 and A7: `list-execution-targets` and `capacity`.
4. A8 and A9: descriptions, guide, contract minor release.
5. Part B: `delegated` status, inline executor, attach, lease, migrations, contract major release.

## 10. Remaining PM questions

Answered and recorded: partial success (D6), agent launches never unpause (D15), pausing running
queues (D19), no target restriction (D20), inline isolation (D21), lease bounds (D14).

**Q7. Other clients for `delegated`.** Assigned: objective coo:1528.xp8p updates the `mobile`
app for `delegated`, the `agent` source and agent-launch queue pauses, after Parts A and B.

**Q8. Mission Run's future.** Assigned: mission coo:1534 researches and recommends keeping,
re-basing, merging or retiring Mission Run. Open points it must settle include whether an agent
launch should pause or refuse a running Mission Run, and whether any person uses Mission Run
directly.

**Q9. Pausing a queue that also holds other missions' work.** Decided (D22): pause the whole queue
for now; mission coo:1535 adds `dequeue-mission` so agents can avoid the pause.

**Housekeeping.** The mission title still describes the original Mission Run refactor; rename it in
the web app.
