# ADR 0172: Runner jobs are not launch attempts

- Date: 2026-12-17
- Status: accepted
- Contract version: 189.0.1

## Context

A local-target capability call (answer delivery, session check) is stored as an
`execution_requests` row with `requested_source = 'local_target_mutation'`,
filed under the mission's first objective. It stays `queued` until a runner
takes it and ends as `launched` when it succeeds. Reads that did not filter on
the source treated such a row as a launch of that objective: launching it
returned the job instead of creating a request, mission status reported the job
as the objective's latest request, an unpinned attach could bind the session to
it, and the web app's Run button saw it as a pending launch. ADR 0104 already
excluded these rows from the current-attempt read.

## Decision

Every read that asks whether, or how, an objective was launched ignores
`local_target_mutation` rows. Claiming, completing, cancelling and branch-action
exclusion still see them, since those act on runner work of any kind.

## Alternatives

Filing capability calls without an `objective_id` would avoid the filter, but
they use the objective for timeline entries and change events, and existing rows
would still need the filter.

## Impact

Behaviour fix only: no schema, API or protocol shape changes. CLI, MCP,
connectors and mobile need no changes.
