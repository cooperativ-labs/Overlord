-- Hosted workspaces only. Bind :workspace_id and :backend_host_fingerprint
-- in your SQL client. The fingerprint is the first 32 lowercase hex characters
-- of SHA-256 over "<backend hostname>:<Node platform>", with no newline.
-- Use a verified hostname and platform from the backend that created the
-- target. Repeat for each known historical host. The current backend's
-- hostname may differ. Co-located Local backends legitimately use their host.
-- This audit identifies candidates and the active work pinned to each one.

SELECT et.id AS execution_target_id,
       et.label AS target_label,
       d.label AS device_label,
       d.fingerprint AS device_fingerprint,
       er.id AS execution_request_id,
       er.status AS execution_request_status,
       er.project_id,
       er.mission_id
  FROM execution_targets et
  JOIN devices d
    ON d.id = et.device_id
   AND d.workspace_id = et.workspace_id
   AND d.deleted_at IS NULL
  LEFT JOIN execution_requests er
    ON er.execution_target_id = et.id
   AND er.workspace_id = et.workspace_id
   AND er.deleted_at IS NULL
   AND er.status IN ('queued', 'claimed', 'launching')
 WHERE et.workspace_id = :workspace_id
   AND et.type = 'local'
   AND et.deleted_at IS NULL
   AND d.fingerprint = :backend_host_fingerprint
 ORDER BY et.id, er.id;
