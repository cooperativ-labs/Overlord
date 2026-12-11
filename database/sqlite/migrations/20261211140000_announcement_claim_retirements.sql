-- Peer retirement of announcement claims (coo:1478, ADR 0135).
--
-- Any attached objective with access to a board may retire one active claim by
-- flagging it with decisive evidence observed at a target-branch commit: a
-- committed version that makes a version claim stale, or a committed ADR that
-- occupies the claimed number. Retirement ends only that reservation; it says
-- nothing about whether the claimed change landed. One row per retired claim,
-- append-only: the claim's status becomes `retired` in the same transaction.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS announcement_claim_retirements (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  announcement_id TEXT NOT NULL REFERENCES announcements (id) ON DELETE RESTRICT,
  claim_id TEXT NOT NULL REFERENCES announcement_claims (id) ON DELETE RESTRICT,
  -- The claim revision the report was made against (the claim moves to revision + 1).
  claim_revision INTEGER NOT NULL CHECK (claim_revision >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('version', 'adr')),
  reason TEXT NOT NULL CHECK (reason IN ('stale', 'number_occupied')),
  -- The reporter's observation of the claim's target branch: a full commit ID.
  target_commit TEXT NOT NULL CHECK (length(target_commit) IN (40, 64) AND target_commit NOT GLOB '*[^0-9a-f]*'),
  -- Version: the version file (equal to the claim's path). ADR: the committed ADR's path.
  evidence_path TEXT NOT NULL CHECK (length(evidence_path) BETWEEN 1 AND 1000),
  evidence_field TEXT CHECK (evidence_field IS NULL OR length(evidence_field) BETWEEN 1 AND 200),
  observed_version TEXT CHECK (observed_version IS NULL OR length(observed_version) BETWEEN 1 AND 100),
  convention TEXT CHECK (convention IS NULL OR convention IN ('semver_per_change', 'repository_rule')),
  repository_rule TEXT CHECK (repository_rule IS NULL OR length(repository_rule) BETWEEN 1 AND 2000),
  reporter_objective_id TEXT NOT NULL REFERENCES objectives (id) ON DELETE RESTRICT,
  reporter_session_id TEXT NOT NULL REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??.???Z'),
  CHECK ((kind = 'version') = (reason = 'stale')),
  CHECK (kind = 'adr' OR (observed_version IS NOT NULL AND convention IS NOT NULL)),
  CHECK (kind = 'version' OR (evidence_field IS NULL AND observed_version IS NULL AND convention IS NULL AND repository_rule IS NULL)),
  CHECK (convention IS NULL OR convention <> 'repository_rule' OR repository_rule IS NOT NULL)
);

-- A claim is retired at most once; a retry or concurrent report reads this row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claim_retirements_claim
  ON announcement_claim_retirements (claim_id);

CREATE INDEX IF NOT EXISTS idx_announcement_claim_retirements_announcement
  ON announcement_claim_retirements (announcement_id);
