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

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspace_resources (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  label TEXT,
  provider TEXT CHECK (provider IS NULL OR length(trim(provider)) > 0),
  provider_repository_id TEXT CHECK (provider_repository_id IS NULL OR length(trim(provider_repository_id)) > 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??.???Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??.???Z'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at GLOB '????-??-??T??:??:??.???Z'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK ((provider IS NULL) = (provider_repository_id IS NULL)),
  UNIQUE (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workspace_resources_active_provider_repository
  ON workspace_resources (workspace_id, provider, provider_repository_id)
  WHERE deleted_at IS NULL AND provider IS NOT NULL;

ALTER TABLE project_resources
  ADD COLUMN workspace_resource_id TEXT REFERENCES workspace_resources (id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_project_resources_workspace_resource
  ON project_resources (workspace_resource_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_project_resources_active_project_workspace_resource
  ON project_resources (project_id, workspace_resource_id)
  WHERE deleted_at IS NULL AND workspace_resource_id IS NOT NULL;

-- SQLite cannot add a composite foreign key to an existing table, so these
-- triggers enforce what Postgres enforces with
-- `(workspace_id, workspace_resource_id) REFERENCES workspace_resources (workspace_id, id)`:
-- a project resource may only link to a workspace resource of its own workspace.
CREATE TRIGGER IF NOT EXISTS trg_project_resources_workspace_resource_insert
BEFORE INSERT ON project_resources
FOR EACH ROW
WHEN new.workspace_resource_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM workspace_resources wr
     WHERE wr.id = new.workspace_resource_id AND wr.workspace_id = new.workspace_id
  )
BEGIN
  SELECT RAISE(ABORT, 'project_resources.workspace_resource_id must reference a workspace resource in the same workspace');
END;

CREATE TRIGGER IF NOT EXISTS trg_project_resources_workspace_resource_update
BEFORE UPDATE OF workspace_resource_id, workspace_id ON project_resources
FOR EACH ROW
WHEN new.workspace_resource_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM workspace_resources wr
     WHERE wr.id = new.workspace_resource_id AND wr.workspace_id = new.workspace_id
  )
BEGIN
  SELECT RAISE(ABORT, 'project_resources.workspace_resource_id must reference a workspace resource in the same workspace');
END;

-- Backfill: one distinct workspace resource per live project resource. The
-- mapping table fixes each generated UUID (v4 layout) before both writes use it.
CREATE TEMP TABLE workspace_resource_backfill AS
SELECT pr.id AS project_resource_id,
       pr.workspace_id AS workspace_id,
       coalesce(nullif(trim(pr.label), ''), pr.resource_key) AS label,
       lower(
         hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
         substr(hex(randomblob(2)), 2) || '-' ||
         substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
         hex(randomblob(6))
       ) AS workspace_resource_id
  FROM project_resources pr
 WHERE pr.deleted_at IS NULL
   AND pr.workspace_resource_id IS NULL;

INSERT INTO workspace_resources
  (id, workspace_id, label, metadata_json, created_at, updated_at, revision)
SELECT workspace_resource_id, workspace_id, label, '{}',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1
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
