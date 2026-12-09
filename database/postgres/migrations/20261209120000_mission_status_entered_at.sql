-- missions.status_entered_at (coo:1469, ADR 0130)
--
-- When the mission entered its current status. Every service path that changes
-- status_id stamps it in the same statement; a re-save of the same status leaves
-- it alone. Insert paths stamp the creation time.
--
-- Backfill, best effort: the newest change-feed row for the mission whose changed
-- fields include status_id; else the mission's insert row (no status change since
-- creation); else updated_at. The change feed also records no-op status re-saves
-- and is pruned by retention, so backfilled values can be later than the real
-- entry; values written from now on are exact.
ALTER TABLE missions ADD COLUMN IF NOT EXISTS status_entered_at TIMESTAMPTZ;

UPDATE missions m SET status_entered_at = COALESCE(
  (SELECT MAX(ec.occurred_at) FROM entity_changes ec
    WHERE ec.entity_type = 'mission' AND ec.entity_id = m.id
      AND ec.operation = 'update'
      AND ec.changed_fields_json @> '["status_id"]'::jsonb),
  (SELECT MIN(ec.occurred_at) FROM entity_changes ec
    WHERE ec.entity_type = 'mission' AND ec.entity_id = m.id
      AND ec.operation = 'insert'),
  m.updated_at
)
WHERE m.status_entered_at IS NULL;
