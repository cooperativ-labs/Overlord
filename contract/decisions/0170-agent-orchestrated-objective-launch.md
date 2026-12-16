# ADR 0170: Agents orchestrate missions through direct objective launch

- Date: 2026-12-16
- Status: accepted
- Contract version: 188.1.0

## Context

Agents asked to run a mission drifted to Mission Run because
`overlord_launch_objective` was worded as a one-off user action, recorded
`requested_source = 'webapp'`, launched one objective per call, and resumed the
objective's Run Queue as a side effect. An orchestrating agent needs to launch
objectives in its own order, several at once, choose where each runs, and
review deliveries before launching more, without fighting the person-ordered
Run Queue.

## Decision

1. Agents orchestrate through direct launch plus mission status. Humans keep
   the user-ordered Run Queue. Mission Run, its synthetic queues and the Run
   Queue dispatcher's planning are unchanged; Mission Run's future is decided in
   mission coo:1534. `objectives.position` binds only the human path.
2. Every protocol/MCP launch records the open-vocabulary
   `requested_source = 'agent'` and never unpauses or resumes a queue. Only the
   web-app Run button (REST) keeps `webapp` and its queue-resume gesture.
3. One launch mechanism per mission at a time: an agent launch that creates a
   request while an unpaused queue holds a not-yet-started entry of the same
   mission pauses that queue in the same transaction, reports it in
   `pausedQueueIds` and records a mission event. In-flight entries keep running.
   The whole queue is paused even when it holds other missions' objectives
   (mission coo:1535 adds `dequeue-mission` so agents can avoid that).
4. Bookkeeping follows the objective: a launched queued objective's entry
   becomes `running` and leaves on delivery; untouched entries stay waiting.
5. Each launched objective has an executor chosen per objective: `default` (the
   launching user's web-app target selection, resolved at launch; none means
   any eligible runner) or `target` (a target the user can access). Both are
   checked the same way and a failure is refused, never replaced by another
   target. `inline` is reserved for Part B and refused until it ships.
6. One shared launch primitive (`packages/core/service/launch-objective.ts`)
   serves the web-app Run button and every agent launch. It takes the mission
   lock, then the running queues holding the mission's waiting entries, then the
   objective, matching the dispatcher's mission, queue, entry, objective order,
   and enforces the sibling lock for every source.
7. `launch-objectives` (1 to 20 items, supplied order, partial success, optional
   operation id) and `list-execution-targets` are protocol-only, and
   `mission-status` gains an advisory `capacity` computed from the launch checks.

## Consequences

A person running `ovld protocol launch-objective` by hand no longer starts the
objective's queue. A queue paused by an agent launch stays paused until a
person resumes it; delivery of an agent-launched entry does not resume it, and
the planner does not dispatch past an agent-launched entry still in flight in
that queue. Agent launches can be refused for an unreachable default target
where the web-app Run button would still queue a request for it.

## Alternatives considered

- Re-basing orchestration on Mission Run: it is queue-based and ordered, and its
  future is open (coo:1534).
- Letting agent launches resume the queue as the Run button does: two launch
  mechanisms would then race on one mission.
- Refusing agent launches while a queue of the mission is running: it would
  force agents to manage queues they were told to ignore.
- Falling back to another target: silently changes where work runs.
