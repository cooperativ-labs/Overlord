-- Agent announcement board: posts and claims (coo:1478, ADR 0134).
--
-- One board per workspace resource and intended target branch. An announcement
-- is posted by an attached objective; it describes the contract rule it
-- affects, the expected change and an optional expected decision, and carries
-- optional version and ADR claims. Claims reserve a value in a numbering
-- sequence that is named by a repository-relative path (plus an optional field
-- for a version file). Only one active claim may hold the same kind, path,
-- field and value on a board. Rows are never deleted: closed announcements and
-- ended claims stay readable as history.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS announcements (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  workspace_resource_id TEXT NOT NULL,
  target_branch TEXT NOT NULL CHECK (length(target_branch) BETWEEN 1 AND 255),
  author_objective_id TEXT NOT NULL REFERENCES objectives (id) ON DELETE RESTRICT,
  author_session_id TEXT NOT NULL REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  updated_by_session_id TEXT REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  rule TEXT NOT NULL CHECK (length(rule) BETWEEN 1 AND 500),
  expected_change TEXT NOT NULL CHECK (length(expected_change) BETWEEN 1 AND 4000),
  expected_decision TEXT CHECK (expected_decision IS NULL OR length(expected_decision) BETWEEN 1 AND 4000),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'closed')),
  close_note TEXT CHECK (close_note IS NULL OR length(close_note) BETWEEN 1 AND 1000),
  closed_at TEXT CHECK (closed_at IS NULL OR closed_at GLOB '????-??-??T??:??:??.???Z'),
  closed_by_session_id TEXT REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  client_request_id TEXT CHECK (client_request_id IS NULL OR length(client_request_id) BETWEEN 1 AND 200),
  request_digest TEXT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??.???Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??.???Z'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK ((state = 'closed') = (closed_at IS NOT NULL)),
  CHECK ((client_request_id IS NULL) = (request_digest IS NULL)),
  FOREIGN KEY (workspace_id, workspace_resource_id)
    REFERENCES workspace_resources (workspace_id, id) ON DELETE RESTRICT
);

-- Board reads: active posts of one resource and branch in chronological order.
CREATE INDEX IF NOT EXISTS idx_announcements_board
  ON announcements (workspace_resource_id, target_branch, state, created_at, id);

CREATE INDEX IF NOT EXISTS idx_announcements_author_objective
  ON announcements (author_objective_id);

-- Request idempotency: a client request ID names one post per author objective.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcements_author_request
  ON announcements (author_objective_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS announcement_claims (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  announcement_id TEXT NOT NULL REFERENCES announcements (id) ON DELETE RESTRICT,
  -- Order of the claim within its announcement (request order, then additions).
  position INTEGER NOT NULL CHECK (position >= 1),
  -- Copied from the announcement so the active-claim uniqueness is one index.
  workspace_resource_id TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('version', 'adr')),
  path TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 1000),
  field TEXT CHECK (field IS NULL OR length(field) BETWEEN 1 AND 200),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 100),
  impact TEXT CHECK (impact IS NULL OR length(impact) BETWEEN 1 AND 40),
  title TEXT CHECK (title IS NULL OR length(title) BETWEEN 1 AND 300),
  expected_decision TEXT CHECK (expected_decision IS NULL OR length(expected_decision) BETWEEN 1 AND 4000),
  replaces_claim_id TEXT REFERENCES announcement_claims (id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'withdrawn', 'fulfilled', 'released', 'retired')),
  status_changed_at TEXT CHECK (status_changed_at IS NULL OR status_changed_at GLOB '????-??-??T??:??:??.???Z'),
  status_changed_by_session_id TEXT REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  created_by_session_id TEXT NOT NULL REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??.???Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??.???Z'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK (kind = 'version' OR (field IS NULL AND impact IS NULL)),
  CHECK (kind = 'adr' OR (title IS NULL AND expected_decision IS NULL)),
  CHECK (kind = 'version' OR (title IS NOT NULL AND expected_decision IS NOT NULL)),
  CHECK ((status = 'active') = (status_changed_at IS NULL)),
  FOREIGN KEY (workspace_id, workspace_resource_id)
    REFERENCES workspace_resources (workspace_id, id) ON DELETE RESTRICT
);

-- One active holder per board, kind, sequence path, field and value.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claims_active_value
  ON announcement_claims (workspace_resource_id, target_branch, kind, path, coalesce(field, ''), value)
  WHERE status = 'active';

-- One active expected version per version sequence within one announcement.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claims_active_sequence
  ON announcement_claims (announcement_id, path, coalesce(field, ''))
  WHERE status = 'active' AND kind = 'version';

CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claims_announcement_position
  ON announcement_claims (announcement_id, position);
