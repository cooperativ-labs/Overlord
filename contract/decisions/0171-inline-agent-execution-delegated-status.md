# ADR 0171: Inline agent execution through the `delegated` execution request status

- Date: 2026-12-16
- Status: accepted
- Contract version: 189.0.0

## Context

ADR 0170 lets an agent orchestrate a mission by launching objectives onto
execution targets. An orchestrator often wants to run an objective itself,
usually through a subagent in its own environment, instead of handing it to a
runner. Before this decision a subagent could only `attach --objective-id`: the
objective stayed `draft` until it attached, a second launch could assign it
twice, a dead subagent left nothing to recover, and an unpinned attach
rediscovered "the next runnable draft".

`execution_requests.status` is a closed vocabulary with a CHECK constraint.
Runner claim selects `queued`; its long-poll wake trigger fires for `queued`;
stale recovery handles expired `claimed`, `launching` and stuck `launched`.

## Decision

1. **New status `delegated`.** An inline reservation is an execution request in
   status `delegated`: `requested_source = 'agent'`, no `execution_target_id`,
   no resolved resource or working directory. It is never claimable by a runner.
   It is an active status (`ACTIVE_EXECUTION_REQUEST_STATUSES`) for the
   duplicate-launch check, branch actions, Run Queue seeding and the wedged
   launch reset, and request lists.
2. **Lease in a new column.** `delegation_expires_at` (nullable; required by
   CHECK while `delegated`) holds the lease. `claim_expires_at` keeps its runner
   meaning and is not reused. Default lease 15 minutes (the launch-to-attach
   window), `leaseSeconds` bounded 60 to 1800. The cap bounds how long a crashed
   orchestrator strands an objective; a re-send of `launch-objectives` with the
   same operation id renews a live lease (never shortens it) and returns
   `already_active`.
3. **Same primitive, same queue rules.** `executor: { kind: "inline" }` goes
   through the shared launch primitive with every agent-launch rule of ADR 0170
   (agent source, no queue resume, same-mission running queue pause, sibling
   lock, operation-id idempotency). It skips target resolution and resource
   checks. The objective moves to `launching`. The result hands over
   `executionRequestId`, `delegationExpiresAt` and the exact attach command.
4. **Attach completes the delegation.** `attach --execution-request-id` (MCP
   `executionRequestId`) on a `delegated` request binds the session, moves the
   request to `launched` and the objective to `executing` in the attach
   transaction, recording the attaching agent's identity. A lapsed lease (swept
   or not) or a delegation that ended (`expired`, `cleared`, `cancelled`,
   `failed`) is refused with `delegation_expired`; no session is created.
5. **Lifecycle and recovery.** `delegated → launched | expired | cleared`;
   `failed` is reserved and not produced in this version. Stale recovery expires
   a lapsed delegation and never requeues it; an expired or cleared delegation
   returns its objective from `launching` to `draft` (the existing wedged-launch
   reset) so it stops holding the sibling lock. A keyed re-send whose delegation
   ended is refused `delegation_expired`; the orchestrator uses a new operation
   id. The batch reason `executor_unsupported` is retired.
6. **No isolation, no runner liveness.** Inline runs get no Runner Layer
   worktree isolation; parallel inline subagents share the orchestrator's
   checkout unless it opens a separate one. After attach, liveness is only the
   agent session's heartbeat and end; no session channel lease or terminal probe
   exists, and nothing ends a silent session automatically.

## Alternatives considered

- **An `execution_mode` column on `queued` requests.** Rejected: every runner
  claim, long-poll and recovery path would have to learn to exclude it, and any
  path that did not (including older runners and the Postgres wake trigger)
  would claim inline work. A new status fails safe because those paths match
  status values explicitly and ignore one they do not know.
- **Reusing `claim_expires_at` for the lease.** Rejected: stale recovery reads
  it as a runner claim, and a delegation has no claimant.
- **Unbounded or long leases.** Rejected: a crashed orchestrator would hold the
  objective and its sibling lock for that long; renewal covers longer waits.

## Consequences

- Closed-vocabulary change: contract major. Postgres replaces the status CHECK;
  SQLite rebuilds `execution_requests` preserving every row, index and trigger
  (migration `20261216120000_execution_request_delegated_status`).
- `ExecutionRequestDto.status` gains `delegated` and optional
  `delegationExpiresAt` (OpenAPI 16.0.0). Clients that switch exhaustively on
  status, including the `mobile` app (objective coo:1528.xp8p), must handle it.
- The web app labels `queued` "delegated to runner" and `delegated` "reserved
  by agent", and counts `delegated` as an active request in its sibling guard.
- Mission status reports a `launch` blocker `awaiting_delegated_attach` with
  actor `worker` until the subagent attaches.
