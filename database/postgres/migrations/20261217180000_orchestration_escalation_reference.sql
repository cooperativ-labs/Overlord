-- ADR 0184: a stable, server-generated reference for each worker escalation,
-- numbered per mission and shown as `Q<n>` on the human request and the
-- private question.
ALTER TABLE orchestration_messages ADD COLUMN escalation_number INTEGER;
CREATE UNIQUE INDEX idx_orchestration_messages_escalation_number
  ON orchestration_messages (workspace_id, mission_id, escalation_number)
  WHERE escalation_number IS NOT NULL;
CREATE INDEX idx_orchestration_messages_escalation_request
  ON orchestration_messages (workspace_id, escalation_request_id)
  WHERE escalation_request_id IS NOT NULL;
