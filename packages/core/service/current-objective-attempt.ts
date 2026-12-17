import { PARALLEL_BLOCKING_OBJECTIVE_STATES } from '@overlord/contract';

import { sqlObjectiveStates } from './objective-state-sql.js';

/**
 * A `local_target_mutation` row (for example an answer delivery) is a runner job
 * filed under an objective, not an attempt to launch it. Every read that asks
 * whether or how an objective was launched applies this filter.
 */
export const launchRequestSql = (alias: string) =>
  `${alias}.requested_source <> 'local_target_mutation'`;

// Both expressions are correlated to the outer objective (alias o).
export const activeObjectiveAttemptSql = `o.state IN (${sqlObjectiveStates(PARALLEL_BLOCKING_OBJECTIVE_STATES)})`;

// Choose the attempt before interpreting its provider metadata. In particular,
// a newer direct launch supersedes a mapped terminal from an older attempt.
export const latestObjectiveAttemptIdSql = `SELECT attempt.id FROM execution_requests attempt
  WHERE attempt.objective_id = o.id AND attempt.deleted_at IS NULL
    AND ${launchRequestSql('attempt')}
  ORDER BY attempt.created_at DESC, attempt.id DESC LIMIT 1`;
