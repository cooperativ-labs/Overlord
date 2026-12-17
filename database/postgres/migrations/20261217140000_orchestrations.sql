-- ADR 0175. No historical launch or session is inferred.
CREATE TABLE orchestrations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  owner_id TEXT REFERENCES workspace_users(id) ON DELETE SET NULL,
  profile_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
  origin_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  operation_id TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  notifications_json TEXT NOT NULL,
  key_hash TEXT UNIQUE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  created_at timestamptz NOT NULL,
  first_used_at timestamptz,
  last_used_at timestamptz,
  reissued_at timestamptz,
  closed_at timestamptz,
  revoked_at timestamptz,
  UNIQUE (workspace_id, owner_id, mission_id, operation_id)
);
CREATE INDEX orchestrations_mission ON orchestrations(mission_id);
ALTER TABLE execution_requests ADD COLUMN orchestration_id TEXT REFERENCES orchestrations(id) ON DELETE SET NULL;
ALTER TABLE execution_requests ADD COLUMN mailbox_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL;
ALTER TABLE execution_requests ADD COLUMN mailbox_generation INTEGER;
ALTER TABLE execution_requests ADD COLUMN mailbox_completed_at timestamptz;
ALTER TABLE agent_sessions ADD COLUMN execution_request_id TEXT REFERENCES execution_requests(id) ON DELETE SET NULL;
CREATE INDEX execution_requests_orchestration ON execution_requests(orchestration_id);
CREATE INDEX agent_sessions_execution_request ON agent_sessions(execution_request_id);
