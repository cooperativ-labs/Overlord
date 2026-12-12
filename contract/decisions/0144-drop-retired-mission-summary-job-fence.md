# ADR 0144: Drop the retired mission summary job fence

Date: 2026-12-11
Status: accepted
Amends: ADR 0076 (cutover gate)
Contract impact: patch

## Context

ADR 0076 removed the automatic mission summary composer. Its cutover migration cancelled the
remaining `overlord.mission.summary.compose.v1` jobs and installed database triggers that
silently dropped inserts and revivals of that type, so a replica still running the old build
could not queue more during the rollout. No such replica remains, and no current code enqueues
or claims the type. Overlord has no users of older builds to keep working.

## Decision

1. Migration `20261211160000_drop_mission_summary_job_fence` drops the `worker_jobs` triggers
   in both editions (and the Postgres function behind its trigger).
2. The `mission_summaries` triggers, which enforce agent-only prose, stay.
3. Cancelled job rows are kept unchanged as audit history.
4. The `RETIRED_MISSION_SUMMARY_COMPOSE_JOB_TYPE` constant is removed.

## Consequences

- A build older than ADR 0076 run against this schema could queue composer jobs again. Its
  narrative writes are still dropped by the `mission_summaries` fence.
- A job of the retired type, if one is inserted, stays queued: no worker claims it.
- No API, protocol, permission or response change.
