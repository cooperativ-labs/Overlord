ALTER TABLE orchestrations ADD COLUMN claude_cloud_conversation TEXT;
ALTER TABLE orchestrations ADD COLUMN claude_wake_target_id TEXT;
ALTER TABLE orchestrations ADD COLUMN claude_wake_account TEXT;

CREATE INDEX idx_claude_wake_ready ON outbox_messages (status, available_at)
  WHERE topic = 'overlord.coordination.claude-wake.v1';

CREATE INDEX idx_claude_wake_request ON outbox_messages (workspace_id, json_extract(payload_json, '$.requestId'))
  WHERE topic = 'overlord.coordination.claude-wake.v1';
