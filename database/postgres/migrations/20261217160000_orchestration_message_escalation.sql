ALTER TABLE orchestration_messages ADD COLUMN escalated_at TIMESTAMPTZ;
ALTER TABLE orchestration_messages ADD COLUMN escalation_event_id TEXT;
ALTER TABLE orchestration_messages ADD COLUMN escalation_request_id TEXT;
ALTER TABLE orchestration_messages ADD COLUMN owner_notified_at TIMESTAMPTZ;
