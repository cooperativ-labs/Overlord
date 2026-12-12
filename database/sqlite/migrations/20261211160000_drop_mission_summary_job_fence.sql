-- Drop the worker_jobs half of the agent-only mission narrative fence (ADR 0144).
--
-- Migration 20261118140000_agent_only_mission_narrative cancelled every
-- `overlord.mission.summary.compose.v1` job and installed triggers that dropped
-- inserts and revivals of that type from replicas older than ADR 0076. No such
-- replica remains and nothing enqueues or claims the type. Cancelled audit rows
-- are unchanged. The mission_summaries fence triggers stay.

DROP TRIGGER IF EXISTS trg_worker_jobs_no_mission_narrative_insert;
DROP TRIGGER IF EXISTS trg_worker_jobs_no_mission_narrative_revival;
