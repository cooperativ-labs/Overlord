ALTER TABLE orchestrations ADD COLUMN mailbox_sequence BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orchestrations ADD COLUMN mailbox_cursor_secret TEXT;

CREATE TABLE orchestration_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  orchestration_id TEXT NOT NULL REFERENCES orchestrations(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL REFERENCES execution_requests(id) ON DELETE CASCADE,
  sequence BIGINT NOT NULL,
  sender TEXT NOT NULL,
  sender_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
  recipient TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  kind_base64 TEXT NOT NULL,
  body_base64 TEXT NOT NULL,
  needs_reply INTEGER NOT NULL,
  blocking INTEGER NOT NULL,
  in_reply_to TEXT,
  stored_at TIMESTAMPTZ NOT NULL,
  fetched_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  answered_at TIMESTAMPTZ,
  answer_message_id TEXT,
  UNIQUE (orchestration_id, sequence),
  UNIQUE (orchestration_id, sender, operation_id)
);
CREATE INDEX orchestration_messages_inbox ON orchestration_messages(orchestration_id, recipient, sequence);
CREATE INDEX orchestration_messages_thread ON orchestration_messages(orchestration_id, request_id, sequence);
CREATE INDEX orchestration_messages_rate ON orchestration_messages(orchestration_id, sender, stored_at);
