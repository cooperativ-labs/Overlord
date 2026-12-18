# ADR 0185: Self-contained deferred-work suggestions

- Date: 2026-12-18
- Status: accepted
- Contract version: 189.12.1
- Supersedes: none

## Context

An operator can promote a delivery suggestion into the current mission or a new
mission. A brief that only names the requested edit can leave the next agent
without the evidence or consequence needed to understand the task.

## Decision

Follow ADR 0126's shared guidance pattern. Put one writing rule and a field-valid
example in MCP tool metadata and Protocol CLI help for draft updates and direct
delivery. Attach carries a short optional cue and pointers to those surfaces.

A suggestion is optional follow-up beyond the current objective. Exclude work
needed to finish that objective, work already planned, and human rollout steps.
Use the existing change field to describe the observed problem, its consequence
or why it matters, and the specific change. Pair it with an imperative title,
a precise location and an observable completion check.

## Consequences

Contract impact: patch. This clarifies ADR 0045's authoring boundary. The schema,
limits, eligibility, deduplication and promotion behavior remain as implemented.
Both promotion choices carry the full change, location and completion check into
the next objective.

## Alternatives considered

Putting the full rule in attach would add text to every execution. A dedicated
rationale field would require a schema change even though promotion already
carries the full change field into the objective brief.
