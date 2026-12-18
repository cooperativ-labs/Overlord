# ADR 0183: A mission with queued objectives cannot change project

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.1.0
- Origin: coo:1552.zz98

## Context

Run Queues and their entries belong to one project: `run_queue_entries` carries
`(project_id, queue_id)` and `(project_id, mission_id)` foreign keys, and a queue
may be scoped to one mission (`run_queues.mission_id`). A cross-project mission
move (`PATCH /api/missions/:id` with `projectId`) repointed objectives, sessions,
deliveries and other denormalized rows, but not queue entries. On PostgreSQL the
move failed at commit with a 500 (`run_queue_entries_project_id_mission_id_fkey`),
for live entries and for the soft-deleted entries every dequeue or delivery
leaves behind, so any mission that had ever been queued could not move. On
SQLite, where the move runs with `foreign_keys` off, it succeeded and left the
entries, and the mission queue, pointing at the old project. The contract said
nothing about queues on a project move.

## Decision

Queue state never follows a mission to another project.

- While any objective of the mission has a live entry, in any state, the move is
  refused with 409 `mission_has_queued_objectives`, before anything is written.
  The person removes the entries (the existing entry DELETE), then moves the
  mission and queues it again in the target project if they want.
- A permitted move, inside its transaction, hard-deletes the mission's
  soft-deleted entries, retires each live queue scoped to the mission in the
  source project, and, when such a queue still holds another mission's entries,
  clears its `mission_id` instead so those entries are untouched. The target
  project creates the mission's queue lazily on the next enqueue.
- Both adapters run the same checks and writes, so they behave identically.

## Alternatives considered

- **Dequeue automatically.** Silent loss of queued intent, and in-flight
  (`dispatched`/`running`) entries need the forced-removal recovery path, which a
  board drag should not trigger.
- **Move the entries with the mission.** The source queue cannot move when it
  holds other missions' work, and choosing or creating a target queue,
  position and paused state is a policy decision the move request does not carry.
- **Repoint the soft-deleted history.** Its `queue_id` names a source-project
  queue, so the composite foreign key cannot hold in the target project.

## Consequences

- Clients see a new 409 code on the mission PATCH and should tell the person to
  remove the mission's objectives from their queues first.
- Finished queue history of a moved mission is lost. That history only marks a
  queue as "used" for automatic retirement, and the queue it named is in the
  source project, which the mission has left.
- No schema, protocol or MCP change.
