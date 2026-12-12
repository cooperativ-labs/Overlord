-- ADR 0155: clear prose that was never published against an evidence basis.
BEGIN;

DROP TRIGGER IF EXISTS trg_mission_summaries_agent_only ON mission_summaries;

WITH cleared AS (
  UPDATE mission_summaries
     SET headline = '',
         summary_markdown = '',
         source_delivery_id = NULL,
         generated_at = NULL,
         model = NULL,
         narrative_delivery_id = NULL,
         narrative_objective_id = NULL,
         narrative_published_at = NULL,
         content_revision = content_revision + 1,
         revision = revision + 1,
         updated_at = date_trunc('milliseconds', now()),
         narrative_changed_at = greatest(
           date_trunc('milliseconds', now()),
           date_trunc('milliseconds', narrative_changed_at) + interval '1 millisecond'
         )
   WHERE published_evidence_revision IS NULL
     AND (headline <> '' OR summary_markdown <> '')
  RETURNING workspace_id, project_id, mission_id, revision
)
INSERT INTO entity_changes (
  id, workspace_id, project_id, mission_id, entity_type, entity_id, operation,
  entity_revision, changed_fields_json, source, occurred_at
)
SELECT gen_random_uuid()::text, workspace_id, project_id, mission_id, 'mission_summary',
       mission_id, 'update', revision,
       '["headline","summary_markdown","source_delivery_id","generated_at","model",
        "narrative_delivery_id","narrative_objective_id","narrative_published_at",
        "content_revision","narrative_changed_at"]',
       'migration', now()
  FROM cleared;

CREATE OR REPLACE FUNCTION mission_summaries_agent_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'pending'
     OR ((NEW.headline <> '' OR NEW.summary_markdown <> '')
         AND (NEW.generated_by <> 'agent' OR NEW.published_evidence_revision IS NULL
              OR NEW.narrative_published_at IS NULL)) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.headline IS DISTINCT FROM OLD.headline
        OR NEW.summary_markdown IS DISTINCT FROM OLD.summary_markdown
        OR NEW.content_revision IS DISTINCT FROM OLD.content_revision)
       AND (NEW.generated_by <> 'agent'
            OR NEW.narrative_published_at IS NOT DISTINCT FROM OLD.narrative_published_at) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_mission_summaries_agent_only
BEFORE INSERT OR UPDATE ON mission_summaries
FOR EACH ROW EXECUTE FUNCTION mission_summaries_agent_only();

COMMIT;
