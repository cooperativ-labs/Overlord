-- Fill every missing link, including historical project resources, without
-- replacing existing identities or changing project-resource revisions.
-- Each unlinked row gets a distinct identity in its own workspace.

BEGIN;

CREATE TEMP TABLE workspace_resource_backfill ON COMMIT DROP AS
SELECT pr.id AS project_resource_id,
       pr.workspace_id AS workspace_id,
       pr.deleted_at IS NOT NULL AS tombstoned,
       coalesce(nullif(btrim(pr.label), ''), pr.resource_key) AS label,
       gen_random_uuid()::text AS workspace_resource_id
  FROM project_resources pr
 WHERE pr.workspace_resource_id IS NULL;

INSERT INTO workspace_resources
  (id, workspace_id, label, metadata_json, created_at, updated_at, deleted_at, revision)
SELECT workspace_resource_id, workspace_id, label, '{}'::jsonb, now(), now(),
       CASE WHEN tombstoned THEN now() END, 1
  FROM workspace_resource_backfill;

-- The link is identity bookkeeping, not a user edit: revision and updated_at
-- stay as they were so optimistic-concurrency callers see no change.
UPDATE project_resources pr
   SET workspace_resource_id = b.workspace_resource_id
  FROM workspace_resource_backfill b
 WHERE pr.id = b.project_resource_id;

COMMIT;
