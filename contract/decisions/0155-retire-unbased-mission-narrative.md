# ADR 0155: Retire unbased mission narrative

- Date: 2026-12-11
- Status: accepted
- Contract version: 184.1.1
- Amends: ADR 0076
- Supersedes: none

## Context

The web app is bundled with each desktop build and ships with the hosted
backend. Its fallback for an omitted narrative envelope predates ADR 0076.
The pre-publication headline and summary persisted by earlier releases have
no recorded evidence basis.

## Decision

Both editions clear the headline, summary and publication references when
the published evidence revision is missing. The migration records the change
and advances the content revision and narrative watermark. The database
drops future prose writes without a new agent publication and recorded
basis. Affected missions read as `absent` until an agent publishes. The
shared fixture covers `absent`, `current` and `outdated`, the full set of
narrative states after the migration.

The SPA uses the response fields the current server always supplies.
Question and approval responses carry a nullable delivery stage. Paged
agent-request responses carry page metadata. Operator report drafts carry a
withdrawn array. An opted-in resumed realtime stream greets after replay.
The objective brief fields and narrative envelope were already required.

## Consequences

The clear is permanent. Immutable delivery text and reports, mission items,
and publication opportunities remain available. Verified current or
outdated prose is kept. The mobile REST decoder accepts all remaining states
and decodes the stricter response fields. The unpaged agent request read and
the optional withdrawn entries on Protocol draft reads keep their shapes.
Resolve and redeliver use typed conflict codes for domain refusals. An
uncoded database conflict still surfaces as a generic request error.

## Alternatives considered

Assigning a synthetic evidence basis could misstate what historical prose
covers. Retaining a separate historical-text state would keep the additional
wire value and require every consumer to continue interpreting it.
