# Orchestrate A Mission

Use this when the user asks you to run, drive or orchestrate a mission's
objectives: you launch them, choose where each runs, review each delivery and
decide what to launch next. You are the orchestrator, not a worker: launching
queues work for a runner and never attaches you to it.

The same tools exist on the CLI (`ovld protocol <command>`), the local connector
MCP and hosted MCP.

## Rules

- **Your order, not the mission's.** `objectives.position` and Run Queues are a
  person's sequential plan. An orchestrating agent launches in whatever order it
  judges best; nothing in the launch path reads position or queue order.
- **Agent launches never start a queue.** Every protocol/MCP launch records
  `requested_source: agent`. It never unpauses or resumes a Run Queue. Only the
  web-app Run button does that.
- **One launch mechanism per mission.** When your launch succeeds while a running
  (unpaused) Run Queue still holds a waiting objective of the same mission, that
  queue is paused in the same transaction. Work already in flight keeps running;
  the queue just stops starting new entries. The paused queue ids come back in
  `pausedQueueIds` and the mission timeline records why. The pause covers the
  whole queue, including other missions' objectives in it. Tell the user; a
  person resumes the queue when they want it to take over again.
- **Queued objectives are ordinary objectives.** A queued objective you launch
  becomes that queue's running entry and leaves the queue on delivery. Untouched
  objectives stay waiting in the (paused) queue.
- **Parallelism is the mission's.** `allow_parallel_objectives` (on by default)
  lets several objectives run at once; on a serial mission only one objective is
  active and the rest are refused with `sibling_active`.
- **No silent fallback.** If the default or a named target is unreachable,
  lacks the objective's resource, or has runners that report other agents, the
  launch is refused with `target_unavailable` (and a `targetReason`). Pick
  another target or tell the user; never retry on a different target the user
  did not choose.

## Loop

1. **Read the mission.** `overlord_mission_status({ missionId })`
   (`ovld protocol mission-status --mission-id <id>`). Use
   `capacity.launchableNow`, `capacity.held` (with reasons), `capacity.activeObjectiveIds`
   and `capacity.parallelAllowed`. Read each brief you intend to launch with
   `overlord_load_mission_context({ objectiveId })`. Capacity is an advisory
   snapshot; launch re-checks everything under the mission lock.
2. **Choose executors.** `overlord_list_execution_targets({ missionId })`
   (`ovld protocol list-execution-targets --mission-id <id>`) lists the targets
   the user can use for this project, their reachability, resource connection per
   resource key and reported agents, plus `defaultExecutor` (the user's web-app
   selection, or any eligible runner). Per objective, use
   `{ kind: "default" }` or `{ kind: "target", executionTargetId }`.
   `{ kind: "inline" }` (running it yourself through a subagent) is not available
   yet and is refused with `executor_unsupported`.
3. **Launch.** `overlord_launch_objectives({ missionId, operationId, objectives: [{ objectiveId, executor }] })`
   (`ovld protocol launch-objectives --mission-id <id> --operation-id <op> --objectives-file items.json`).
   1 to 20 items, tried in the order given, each on its own. Each result is
   `launched`, `already_active` or `rejected` with a `reason`. Choose
   `operationId` before the first call and reuse it on every retry of that batch:
   a retry returns the original requests instead of launching twice. `agent`
   defaults to each objective's assigned agent.
4. **Wait.** Pass the latest `cursor` to `overlord_mission_status` with
   `waitMs` up to 5000. Capacity is part of the cursor, so a wait wakes when an
   objective starts, delivers or frees the mission.
5. **Review before launching more.** Read each delivery with
   `overlord_list_deliveries({ missionId })` and compare it with the brief. Launch
   the next objectives, add follow-up objectives with `overlord_add_objectives`,
   or stop and report to the user.

## Shared checkouts

Objectives launched on a runner get the Runner Layer's per-objective branch or
worktree isolation when the mission uses worktrees. Parallel work you run in your
own environment (inline, once available) shares your checkout: keeping parallel
subagents from overwriting each other is your responsibility. Open a separate
checkout or worktree when you judge that necessary.

## Reasons

| reason                 | meaning                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `sibling_active`       | Serial mission and another objective is active.                                              |
| `not_launchable`       | The objective's state cannot be launched, or it has no agent.                                |
| `manual`               | A person does this objective.                                                                |
| `no_instruction`       | The objective has no instructions.                                                           |
| `permission`           | You may not create execution requests in that workspace.                                     |
| `target_unavailable`   | `targetReason`: `unreachable`, `resource_not_connected`, `agent_unsupported` or `no_access`. |
| `executor_unsupported` | `inline` is not available yet.                                                               |
| `not_found`            | Unknown objective reference.                                                                 |
| `wrong_mission`        | The objective belongs to another mission.                                                    |

`overlord_mission_run` (bounded mission runs) is a separate, queue-based
coordinator and is unchanged; use `launch-objectives` to orchestrate.
