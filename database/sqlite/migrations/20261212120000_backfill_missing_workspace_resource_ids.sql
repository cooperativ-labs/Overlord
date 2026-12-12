-- Fill every missing link, including historical project resources, without
-- replacing existing identities or changing project-resource revisions.
-- Each unlinked row gets a distinct identity in its own workspace.

CREATE TEMP TABLE workspace_resource_backfill AS
SELECT pr.id AS project_resource_id,
       pr.workspace_id AS workspace_id,
       pr.deleted_at IS NOT NULL AS tombstoned,
       coalesce(nullif(trim(pr.label), ''), pr.resource_key) AS label,
       lower(
         hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
         substr(hex(randomblob(2)), 2) || '-' ||
         substr('89ab', 1 + (random() & 3), 1) || substr(hex(randomblob(2)), 2) || '-' ||
         hex(randomblob(6))
       ) AS workspace_resource_id
  FROM project_resources pr
 WHERE pr.workspace_resource_id IS NULL;

INSERT INTO workspace_resources
  (id, workspace_id, label, metadata_json, created_at, updated_at, deleted_at, revision)
SELECT workspace_resource_id, workspace_id, label, '{}',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       CASE WHEN tombstoned THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END, 1
  FROM workspace_resource_backfill;

-- The link is identity bookkeeping, not a user edit: revision and updated_at
-- stay as they were so optimistic-concurrency callers see no change.
UPDATE project_resources
   SET workspace_resource_id = (
     SELECT b.workspace_resource_id FROM workspace_resource_backfill b
      WHERE b.project_resource_id = project_resources.id
   )
 WHERE id IN (SELECT project_resource_id FROM workspace_resource_backfill);

DROP TABLE workspace_resource_backfill;
