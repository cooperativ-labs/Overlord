-- Peer retirement of announcement claims (coo:1478, ADR 0135).
--
-- Any attached objective with access to a board may retire one active claim by
-- flagging it with decisive evidence observed at a target-branch commit: a
-- committed version that makes a version claim stale, or a committed ADR that
-- occupies the claimed number. Retirement ends only that reservation; it says
-- nothing about whether the claimed change landed. One row per retired claim,
-- append-only: the claim's status becomes `retired` in the same transaction.

BEGIN;

CREATE TABLE IF NOT EXISTS announcement_claim_retirements (
  id text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE RESTRICT,
  announcement_id text NOT NULL REFERENCES announcements (id) ON DELETE RESTRICT,
  claim_id text NOT NULL REFERENCES announcement_claims (id) ON DELETE RESTRICT,
  -- The claim revision the report was made against (the claim moves to revision + 1).
  claim_revision integer NOT NULL CHECK (claim_revision >= 1),
  kind text NOT NULL CHECK (kind IN ('version', 'adr')),
  reason text NOT NULL CHECK (reason IN ('stale', 'number_occupied')),
  -- The reporter's observation of the claim's target branch: a full commit ID.
  target_commit text NOT NULL CHECK (target_commit ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  -- Version: the version file (equal to the claim's path). ADR: the committed ADR's path.
  evidence_path text NOT NULL CHECK (char_length(evidence_path) BETWEEN 1 AND 1000),
  evidence_field text CHECK (evidence_field IS NULL OR char_length(evidence_field) BETWEEN 1 AND 200),
  observed_version text CHECK (observed_version IS NULL OR char_length(observed_version) BETWEEN 1 AND 100),
  convention text CHECK (convention IS NULL OR convention IN ('semver_per_change', 'repository_rule')),
  repository_rule text CHECK (repository_rule IS NULL OR char_length(repository_rule) BETWEEN 1 AND 2000),
  reporter_objective_id text NOT NULL REFERENCES objectives (id) ON DELETE RESTRICT,
  reporter_session_id text NOT NULL REFERENCES agent_sessions (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  CONSTRAINT announcement_claim_retirements_reason_kind CHECK ((kind = 'version') = (reason = 'stale')),
  CONSTRAINT announcement_claim_retirements_version_evidence CHECK (kind = 'adr' OR (observed_version IS NOT NULL AND convention IS NOT NULL)),
  CONSTRAINT announcement_claim_retirements_adr_evidence CHECK (kind = 'version' OR (evidence_field IS NULL AND observed_version IS NULL AND convention IS NULL AND repository_rule IS NULL)),
  CONSTRAINT announcement_claim_retirements_rule CHECK (convention IS NULL OR convention <> 'repository_rule' OR repository_rule IS NOT NULL)
);

-- A claim is retired at most once; a retry or concurrent report reads this row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_claim_retirements_claim
  ON announcement_claim_retirements (claim_id);

CREATE INDEX IF NOT EXISTS idx_announcement_claim_retirements_announcement
  ON announcement_claim_retirements (announcement_id);

COMMIT;
