CREATE TABLE mission_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  actor_id TEXT REFERENCES workspace_users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('preview','running','complete')),
  plan_json TEXT NOT NULL,
  progress_json TEXT NOT NULL
);
CREATE INDEX idx_mission_runs_active ON mission_runs(project_id, state);
