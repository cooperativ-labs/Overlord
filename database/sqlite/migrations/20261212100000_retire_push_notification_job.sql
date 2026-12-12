-- ADR 0157 retires the standard push job type. Notification delivery uses
-- `overlord.notification.dispatch.v1`; nothing enqueues or claims
-- `overlord.push_notification.dispatch.v1` any more. Any leftover queued or
-- running row is cancelled (a stale alert is noise and expires after an hour
-- anyway); finished and cancelled rows stay as audit history.
UPDATE worker_jobs
   SET status = 'cancelled',
       last_error = 'retired: standard push job type was removed (ADR 0157)',
       locked_by = NULL,
       locked_until = NULL,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       revision = revision + 1
 WHERE type = 'overlord.push_notification.dispatch.v1'
   AND status IN ('queued', 'running');
