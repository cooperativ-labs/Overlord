PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agent_session_conversation_links (
  id TEXT NOT NULL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  owner_workspace_user_id TEXT NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  execution_target_id TEXT NOT NULL REFERENCES execution_targets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind = 'codex_local_thread'),
  url TEXT NOT NULL CHECK (length(url) = 52 AND substr(url, 1, 16) = 'codex://threads/'),
  captured_at TEXT NOT NULL,
  FOREIGN KEY (workspace_id, session_id) REFERENCES agent_sessions(workspace_id, id) ON DELETE CASCADE,
  UNIQUE (session_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_session_conversation_links_owner
  ON agent_session_conversation_links(workspace_id, owner_workspace_user_id, session_id);
