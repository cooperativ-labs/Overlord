-- Inline agent execution: the `delegated` execution request status (mission
-- coo:1528 Part B, ADR 0171, contract major).
--
-- An orchestrating agent that runs an objective itself (usually through a
-- subagent) reserves it with a `delegated` request: never claimable by a
-- runner, held under a lease in `delegation_expires_at`, and bound to a session
-- when the subagent attaches with `--execution-request-id`. `claim_expires_at`
-- keeps its runner-claim meaning and is not reused.
--
-- The status vocabulary is closed, so the inline CHECK is replaced. A delegated
-- row must carry its lease. Existing rows are untouched: no row can be
-- `delegated` before this migration.

BEGIN;

ALTER TABLE execution_requests ADD COLUMN delegation_expires_at timestamptz;

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'execution_requests'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%status%queued%claimed%launching%'
  LOOP
    EXECUTE format('ALTER TABLE execution_requests DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END;
$$;

ALTER TABLE execution_requests
  ADD CONSTRAINT execution_requests_status_check
  CHECK (status IN ('queued', 'claimed', 'launching', 'launched', 'failed', 'cleared', 'cancelled', 'expired', 'delegated'));

ALTER TABLE execution_requests
  ADD CONSTRAINT execution_requests_delegation_lease
  CHECK (status <> 'delegated' OR delegation_expires_at IS NOT NULL);

-- Stale recovery sweeps lapsed leases.
CREATE INDEX idx_execution_requests_delegation_expiry ON execution_requests (delegation_expires_at)
  WHERE status = 'delegated' AND deleted_at IS NULL;

COMMIT;
