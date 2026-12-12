-- ADR 0155: clear prose that was never published against an evidence basis.
BEGIN IMMEDIATE;

DROP TRIGGER IF EXISTS trg_mission_summaries_agent_only_insert;
DROP TRIGGER IF EXISTS trg_mission_summaries_agent_only_update;
DROP TRIGGER IF EXISTS trg_mission_summaries_unverified_prose;

INSERT INTO entity_changes (
  id, workspace_id, project_id, mission_id, entity_type, entity_id, operation,
  entity_revision, changed_fields_json, source, occurred_at
)
SELECT lower(hex(randomblob(16))), workspace_id, project_id, mission_id, 'mission_summary',
       mission_id, 'update', revision + 1,
       '["headline","summary_markdown","source_delivery_id","generated_at","model",
        "narrative_delivery_id","narrative_objective_id","narrative_published_at",
        "content_revision","narrative_changed_at"]',
       'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM mission_summaries
 WHERE published_evidence_revision IS NULL
   AND (headline <> '' OR summary_markdown <> '');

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
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       narrative_changed_at = max(
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', narrative_changed_at, '+0.001 seconds'), '')
       )
 WHERE published_evidence_revision IS NULL
   AND (headline <> '' OR summary_markdown <> '');

CREATE TRIGGER trg_mission_summaries_agent_only_insert
BEFORE INSERT ON mission_summaries
FOR EACH ROW
WHEN NEW.status = 'pending'
  OR ((NEW.headline <> '' OR NEW.summary_markdown <> '')
      AND (NEW.generated_by <> 'agent' OR NEW.published_evidence_revision IS NULL
           OR NEW.narrative_published_at IS NULL))
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER trg_mission_summaries_agent_only_update
BEFORE UPDATE ON mission_summaries
FOR EACH ROW
WHEN NEW.status = 'pending'
  OR ((NEW.headline <> '' OR NEW.summary_markdown <> '')
      AND (NEW.generated_by <> 'agent' OR NEW.published_evidence_revision IS NULL
           OR NEW.narrative_published_at IS NULL))
  OR ((NEW.headline IS NOT OLD.headline
       OR NEW.summary_markdown IS NOT OLD.summary_markdown
       OR NEW.content_revision IS NOT OLD.content_revision)
      AND (NEW.generated_by <> 'agent'
           OR NEW.narrative_published_at IS OLD.narrative_published_at))
BEGIN
  SELECT RAISE(IGNORE);
END;

COMMIT;
