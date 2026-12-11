-- Workspace-scoped resource identity (coo:1478).
--
-- A workspace resource is the shared, workspace-wide identity of one
-- repository or other resource. Each project resource keeps its project-scoped
-- key, label, access mode and sources, and links to exactly one workspace
-- resource. Several projects can link their own project resource to the same
-- workspace resource; a link is only ever made explicitly or from a verified
-- provider repository ID, never inferred from a label or a path.
--
-- Backfill: every live project resource receives its own, distinct workspace
-- resource. Existing registrations are never merged.

BEGIN;

CREATE TABLE IF NOT EXISTS workspace_resources (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  label text,
  provider text CHECK (provider IS NULL OR char_length(btrim(provider)) > 0),
  provider_repository_id text CHECK (provider_repository_id IS NULL OR char_length(btrim(provider_repository_id)) > 0),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CONSTRAINT workspace_resources_provider_pair CHECK ((provider IS NULL) = (provider_repository_id IS NULL)),
  CONSTRAINT workspace_resources_workspace_id_id_key UNIQUE (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_resources_active_provider_repository
  ON workspace_resources (workspace_id, provider, provider_repository_id)
  WHERE deleted_at IS NULL AND provider IS NOT NULL;

ALTER TABLE project_resources
  ADD COLUMN IF NOT EXISTS workspace_resource_id text;

-- A project resource may only link to a workspace resource of its own
-- workspace (MATCH SIMPLE: a null link is not checked).
ALTER TABLE project_resources
  DROP CONSTRAINT IF EXISTS project_resources_workspace_resource_fkey;
ALTER TABLE project_resources
  ADD CONSTRAINT project_resources_workspace_resource_fkey
  FOREIGN KEY (workspace_id, workspace_resource_id)
  REFERENCES workspace_resources (workspace_id, id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_project_resources_workspace_resource
  ON project_resources (workspace_resource_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_resources_active_project_workspace_resource
  ON project_resources (project_id, workspace_resource_id)
  WHERE deleted_at IS NULL AND workspace_resource_id IS NOT NULL;

-- Backfill: one distinct workspace resource per live project resource. The
-- mapping table fixes each generated UUID before both writes use it.
CREATE TEMP TABLE workspace_resource_backfill ON COMMIT DROP AS
SELECT pr.id AS project_resource_id,
       pr.workspace_id AS workspace_id,
       coalesce(nullif(btrim(pr.label), ''), pr.resource_key) AS label,
       gen_random_uuid()::text AS workspace_resource_id
  FROM project_resources pr
 WHERE pr.deleted_at IS NULL
   AND pr.workspace_resource_id IS NULL;

INSERT INTO workspace_resources
  (id, workspace_id, label, metadata_json, created_at, updated_at, revision)
SELECT workspace_resource_id, workspace_id, label, '{}'::jsonb, now(), now(), 1
  FROM workspace_resource_backfill;

-- The link is identity bookkeeping, not a user edit: revision and updated_at
-- stay as they were so optimistic-concurrency callers see no change.
UPDATE project_resources pr
   SET workspace_resource_id = b.workspace_resource_id
  FROM workspace_resource_backfill b
 WHERE pr.id = b.project_resource_id;

COMMIT;
