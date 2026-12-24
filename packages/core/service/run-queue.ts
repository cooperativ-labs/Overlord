import type {
  ExecutionRequestStatus,
  ProjectRunQueuesDto,
  RunQueueDto,
  RunQueueEntryDto
} from '@overlord/contract';
import {
  ACTIVE_OBJECTIVE_STATES,
  isObjectiveStateIn,
  QUEUED_OBJECTIVE_STATES
} from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import { insertEntityChange } from './change-feed.js';
import { launchRequestSql } from './current-objective-attempt.js';
import { runQueueDiagnosticCode } from './dispatch-diagnostics.js';
import { ServiceError } from './errors.js';
import { lockMissionObjectiveQueue } from './objective-queue.js';
import { sqlObjectiveStates } from './objective-state-sql.js';
import { isTruthyFlag, newId, nowIso, sqlPlaceholders } from './util.js';
import { enqueueWorkerJob } from './worker-jobs.js';

export const RUN_QUEUE_DISPATCH_JOB_TYPE = 'overlord.run-queue.dispatch.v1';
const STEP = 1000;

type QueueRow = {
  id: string;
  project_id: string;
  workspace_id: string;
  name: string;
  position: number;
  paused: number | boolean;
  is_default: number | boolean;
  mission_id: string | null;
};
type EntryRow = {
  id: string;
  queue_id: string;
  project_id: string;
  workspace_id: string;
  mission_id: string;
  objective_id: string;
  position: number;
  state: RunQueueEntryDto['state'];
  blocked_reason: string | null;
  waiting_reason: string | null;
  waiting_on_objective_id: string | null;
  waiting_on_objective_display_key: string | null;
  attempt_count: number;
  enqueued_at: string;
  execution_request_id: string | null;
  objective_title: string | null;
  objective_display_key: string;
  assigned_agent: string | null;
  resource_key: string | null;
  mission_display_id: string;
  mission_title: string;
  request_status: ExecutionRequestStatus | null;
  request_last_error: string | null;
  request_claimed_by_device_id: string | null;
  request_claimed_by_execution_target_id: string | null;
  request_execution_target_id: string | null;
  request_created_at: string | null;
  request_claimed_at: string | null;
  request_launch_started_at: string | null;
  request_launch_completed_at: string | null;
  request_updated_at: string | null;
  request_launched_session_id: string | null;
};

const MISSION_QUEUE_NAME_LIMIT = 80;

/** Human-readable, per-project unique name for a mission-scoped queue. */
export function missionQueueName(missionDisplayId: string, missionTitle: string | null): string {
  const title = (missionTitle ?? '').trim();
  const suffix = title ? ` · ${title}` : '';
  return `${missionDisplayId}${suffix}`.slice(0, MISSION_QUEUE_NAME_LIMIT);
}

export async function enqueueRunQueueDispatch(
  db: DatabaseClient,
  projectId: string,
  workspaceId: string
) {
  return enqueueWorkerJob({
    db,
    workspaceId,
    type: RUN_QUEUE_DISPATCH_JOB_TYPE,
    dedupeBy: { field: 'projectId', value: projectId },
    payload: { projectId }
  });
}

async function projectRow(db: DatabaseClient, projectId: string) {
  const row = await db.get<{ id: string; workspace_id: string }>(
    'SELECT id, workspace_id FROM projects WHERE id = ? AND deleted_at IS NULL',
    [projectId]
  );
  if (!row) throw new ServiceError('Project not found', 'project_not_found', 404);
  return row;
}

/**
 * Resolve the queue that belongs to `missionId`, creating it on first use.
 *
 * Queues are never provisioned up front for every mission. One is created only
 * when a caller actually queues an objective whose mission has no queue yet, or
 * when a user creates a queue by hand. The name is derived from the mission so
 * it reads well in the picker; the per-project unique name index is satisfied by
 * the mission display id, and a manual queue that already owns that exact name
 * is adopted rather than duplicated.
 */
export async function ensureMissionRunQueue(
  db: DatabaseClient,
  projectId: string,
  missionId: string,
  actorId: string | null = null
): Promise<QueueRow> {
  return (await resolveMissionRunQueue(db, projectId, missionId, actorId)).queue;
}

/** {@link ensureMissionRunQueue}, also reporting whether this call created the queue. */
async function resolveMissionRunQueue(
  db: DatabaseClient,
  projectId: string,
  missionId: string,
  actorId: string | null
): Promise<{ queue: QueueRow; created: boolean }> {
  const existing = await db.get<QueueRow>(
    'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE project_id = ? AND mission_id = ? AND deleted_at IS NULL',
    [projectId, missionId]
  );
  if (existing) return { queue: existing, created: false };
  const mission = await db.get<{
    id: string;
    project_id: string;
    workspace_id: string;
    display_id: string;
    title: string;
  }>(
    'SELECT id, project_id, workspace_id, display_id, title FROM missions WHERE id = ? AND deleted_at IS NULL',
    [missionId]
  );
  if (!mission || mission.project_id !== projectId)
    throw new ServiceError('Mission not found', 'mission_not_found', 404);
  const name = missionQueueName(mission.display_id, mission.title);
  const adopted = await db.get<QueueRow>(
    'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE project_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL',
    [projectId, name]
  );
  const now = nowIso();
  if (adopted) {
    await db.run(
      'UPDATE run_queues SET mission_id = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [missionId, now, adopted.id]
    );
    return { queue: { ...adopted, mission_id: missionId }, created: false };
  }
  const max = await db.get<{ value: number | null }>(
    'SELECT MAX(position) value FROM run_queues WHERE project_id = ? AND deleted_at IS NULL',
    [projectId]
  );
  const id = newId();
  const position = (max?.value ?? 0) + STEP;
  await db.run(
    'INSERT INTO run_queues (id, project_id, workspace_id, mission_id, name, position, paused, is_default, created_by_workspace_user_id, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
    [
      id,
      projectId,
      mission.workspace_id,
      missionId,
      name,
      position,
      db.dialect === 'postgres' ? true : 1,
      db.dialect === 'postgres' ? false : 0,
      actorId,
      now,
      now
    ]
  );
  return {
    queue: {
      id,
      project_id: projectId,
      workspace_id: mission.workspace_id,
      name,
      position,
      paused: true,
      is_default: false,
      mission_id: missionId
    },
    created: true
  };
}

/** Mirrors `ACTIVE_EXECUTION_REQUEST_STATUSES` in `execution-requests.ts`, which imports this module. */
const ACTIVE_REQUEST_STATUSES = ['queued', 'claimed', 'launching', 'delegated'] as const;

/**
 * Seed a just-created mission queue with the mission's already-running
 * objectives that precede `beforePosition`, as `running` entries, and resume it.
 *
 * Queueing behind a sibling that is already running means "run this next", so
 * the queue shows that sibling in flight ahead of the new work instead of
 * starting paused. The planner never dispatches past an in-flight entry, and
 * delivery removes the entry and ticks the dispatcher, so the queued objective
 * starts once its predecessor finishes. `launching` counts only while it still
 * holds an active execution request; the entry links the objective's latest
 * request, as a direct Run does, so a launch that fails is retried or blocked
 * by the usual request reconciliation. Returns how many entries were seeded.
 */
async function seedRunningPredecessors(
  db: DatabaseClient,
  queue: QueueRow,
  missionId: string,
  beforePosition: number,
  actorId: string | null
): Promise<number> {
  const running = await db.all<{ id: string; workspace_id: string }>(
    `SELECT o.id, o.workspace_id FROM objectives o
      WHERE o.mission_id = ? AND o.deleted_at IS NULL AND o.position < ?
        AND (
          o.state IN (${sqlObjectiveStates(ACTIVE_OBJECTIVE_STATES)})
          OR (o.state = 'launching' AND EXISTS (
            SELECT 1 FROM execution_requests er
             WHERE er.objective_id = o.id AND er.deleted_at IS NULL AND ${launchRequestSql('er')}
               AND er.status IN (${sqlPlaceholders(ACTIVE_REQUEST_STATUSES.length)})
          ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM run_queue_entries e WHERE e.objective_id = o.id AND e.deleted_at IS NULL
        )
      ORDER BY o.position, o.id`,
    [missionId, beforePosition, ...ACTIVE_REQUEST_STATUSES]
  );
  if (!running.length) return 0;
  const now = nowIso();
  for (let i = 0; i < running.length; i++) {
    const objective = running[i]!;
    const request = await db.get<{ id: string }>(
      `SELECT id FROM execution_requests er WHERE objective_id = ? AND deleted_at IS NULL AND ${launchRequestSql('er')} ORDER BY created_at DESC, id DESC LIMIT 1`,
      [objective.id]
    );
    await db.run(
      `INSERT INTO run_queue_entries (id, queue_id, project_id, workspace_id, mission_id, objective_id, position, state, execution_request_id, dispatched_at, enqueued_by_workspace_user_id, enqueued_at, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, 1)`,
      [
        newId(),
        queue.id,
        queue.project_id,
        objective.workspace_id,
        missionId,
        objective.id,
        (i + 1) * STEP,
        request?.id ?? null,
        now,
        actorId,
        now,
        now,
        now
      ]
    );
    await db.run('UPDATE objectives SET updated_at = ?, revision = revision + 1 WHERE id = ?', [
      now,
      objective.id
    ]);
  }
  await db.run(
    'UPDATE run_queues SET paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
    [db.dialect === 'postgres' ? false : 0, now, queue.id]
  );
  return running.length;
}

function entryDto(row: EntryRow, rank: number): RunQueueEntryDto {
  const diagnosticCode = runQueueDiagnosticCode({
    entryState: row.state,
    requestStatus: row.request_status,
    launchedSessionId: row.request_launched_session_id
  });
  return {
    id: row.id,
    queueId: row.queue_id,
    position: rank,
    state: row.state,
    blockedReason: row.blocked_reason,
    waitingReason: (row.waiting_reason as RunQueueEntryDto['waitingReason']) ?? null,
    waitingOnObjectiveId: row.waiting_on_objective_id ?? null,
    waitingOnObjectiveDisplayId: row.waiting_on_objective_display_key
      ? `${row.mission_display_id}.${row.waiting_on_objective_display_key}`
      : null,
    attemptCount: row.attempt_count ?? 0,
    objectiveId: row.objective_id,
    objectiveDisplayId: `${row.mission_display_id}.${row.objective_display_key}`,
    objectiveTitle: row.objective_title,
    missionId: row.mission_id,
    missionDisplayId: row.mission_display_id,
    missionTitle: row.mission_title,
    assignedAgent: row.assigned_agent,
    resourceKey: row.resource_key?.trim() || null,
    enqueuedAt: row.enqueued_at,
    executionRequestId: row.execution_request_id,
    executionRequest: row.request_status
      ? {
          status: row.request_status,
          lastError: row.request_last_error,
          claimedByDeviceId: row.request_claimed_by_device_id,
          claimedByExecutionTargetId: row.request_claimed_by_execution_target_id,
          executionTargetId: row.request_execution_target_id,
          createdAt: row.request_created_at!,
          claimedAt: row.request_claimed_at,
          launchStartedAt: row.request_launch_started_at,
          launchCompletedAt: row.request_launch_completed_at,
          updatedAt: row.request_updated_at!
        }
      : null,
    diagnosticCode
  };
}

export async function listProjectRunQueues(
  db: DatabaseClient,
  projectId: string
): Promise<ProjectRunQueuesDto> {
  await projectRow(db, projectId);
  const queues = await db.all<QueueRow>(
    'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE project_id = ? AND deleted_at IS NULL ORDER BY is_default DESC, position ASC',
    [projectId]
  );
  const rows = await db.all<EntryRow>(
    `SELECT e.*, o.title objective_title, o.display_key objective_display_key, o.assigned_agent, o.resource_key, m.display_id mission_display_id, m.title mission_title,
      wo.display_key waiting_on_objective_display_key,
      er.status request_status, er.last_error request_last_error, er.claimed_by_device_id request_claimed_by_device_id,
      er.claimed_by_execution_target_id request_claimed_by_execution_target_id, er.execution_target_id request_execution_target_id,
      er.created_at request_created_at, er.claimed_at request_claimed_at, er.launch_started_at request_launch_started_at,
      er.launch_completed_at request_launch_completed_at, er.updated_at request_updated_at, er.launched_session_id request_launched_session_id
      FROM run_queue_entries e JOIN objectives o ON o.id = e.objective_id JOIN missions m ON m.id = e.mission_id
      LEFT JOIN execution_requests er ON er.id = e.execution_request_id AND er.deleted_at IS NULL
      LEFT JOIN objectives wo ON wo.id = e.waiting_on_objective_id AND wo.deleted_at IS NULL
      WHERE e.project_id = ? AND e.deleted_at IS NULL ORDER BY e.position ASC`,
    [projectId]
  );
  const missionIds = queues
    .map(queue => queue.mission_id)
    .filter((value): value is string => Boolean(value));
  const missionRows = missionIds.length
    ? await db.all<{ id: string; display_id: string }>(
        `SELECT id, display_id FROM missions WHERE id IN (${sqlPlaceholders(missionIds.length)})`,
        missionIds
      )
    : [];
  const missionDisplayIds = new Map(missionRows.map(row => [row.id, row.display_id]));
  return {
    projectId,
    queues: queues.map(queue => {
      const entries = rows
        .filter(row => row.queue_id === queue.id)
        .map((row, index) => entryDto(row, index + 1));
      return {
        id: queue.id,
        projectId,
        name: queue.name,
        isDefault: isTruthyFlag(queue.is_default),
        missionId: queue.mission_id,
        missionDisplayId: queue.mission_id
          ? (missionDisplayIds.get(queue.mission_id) ?? null)
          : null,
        paused: isTruthyFlag(queue.paused),
        position: queue.position,
        entries,
        running: entries.find(e => e.state === 'running' || e.state === 'dispatched') ?? null
      };
    })
  };
}

/**
 * Retire `queueId` when an entry just left it and nothing live remains.
 *
 * A queue exists only to hold work. Once its last entry leaves — removed,
 * moved elsewhere, dropped, or completed — it is soft-deleted so projects never
 * silt up with finished queues. The default queue is exempt. Returns the
 * retired queue id, or null when the queue still holds work.
 */
export async function retireRunQueueIfEmpty(
  db: DatabaseClient,
  queueId: string
): Promise<string | null> {
  const queue = await db.get<Pick<QueueRow, 'id' | 'is_default'>>(
    `SELECT id, is_default FROM run_queues WHERE id = ? AND deleted_at IS NULL${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`,
    [queueId]
  );
  if (!queue || isTruthyFlag(queue.is_default)) return null;
  const remaining = await db.get<{ id: string }>(
    'SELECT id FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL LIMIT 1',
    [queueId]
  );
  if (remaining) return null;
  const now = nowIso();
  await db.run(
    'UPDATE run_queues SET deleted_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
    [now, now, queueId]
  );
  return queueId;
}

/**
 * Retire every used-and-empty queue in a project.
 *
 * "Used" means the queue has held an entry at some point, which the soft-deleted
 * entry rows record. A pristine queue a user created by hand has no entry rows
 * at all and is kept, so there is somewhere to add the first objective. Callers
 * that finish entries without going through this service (delivery completion,
 * the dispatcher's drop action) sweep here instead of tracking queue ids.
 */
export async function retireEmptyRunQueues(
  db: DatabaseClient,
  projectId: string
): Promise<string[]> {
  const rows = await db.all<{ id: string }>(
    `SELECT q.id FROM run_queues q
      WHERE q.project_id = ? AND q.deleted_at IS NULL AND q.is_default = ?
        AND NOT EXISTS (
          SELECT 1 FROM run_queue_entries e WHERE e.queue_id = q.id AND e.deleted_at IS NULL
        )
        AND EXISTS (SELECT 1 FROM run_queue_entries e WHERE e.queue_id = q.id)
      ORDER BY q.id`,
    [projectId, db.dialect === 'postgres' ? false : 0]
  );
  const retired: string[] = [];
  for (const { id } of rows) {
    const retiredId = await db.transaction(tx => retireRunQueueIfEmpty(tx, id));
    if (retiredId) retired.push(retiredId);
  }
  return retired;
}

/**
 * Write Run Queue order through to a mission's objective positions.
 *
 * Queue order is authoritative among queued siblings: they are redistributed,
 * in queue order, across the position slots queued objectives already occupy.
 * Unqueued objectives never move, so a later queued objective cannot leapfrog
 * an earlier unqueued draft/submitted objective, yet the relative order of a
 * mission's queued objectives always equals their queue order.
 *
 * `moveToEndObjectiveId` names an objective that just left the queue. It is
 * placed after every other objective so a dequeued objective reads as "last",
 * and stays there when re-queued unless a user moves it.
 */
async function rewriteMissionPositions(
  db: DatabaseClient,
  missionId: string,
  options: { moveToEndObjectiveId?: string } = {}
) {
  type MissionPositionRow = {
    id: string;
    workspace_id: string;
    project_id: string;
    state: string;
    position: number;
    queue_entry_id: string | null;
    queue_position: number | null;
    queue_order: number | null;
    queue_state: string | null;
  };
  // Mission positions are shared with the mission-panel reorder and reopen
  // paths; serialize with them (coo:1274).
  await lockMissionObjectiveQueue(db, missionId);
  const rows = await db.all<MissionPositionRow>(
    `SELECT o.id, o.workspace_id, o.project_id, o.state, o.position, e.id queue_entry_id, e.position queue_position, q.position queue_order, e.state queue_state
       FROM objectives o
       LEFT JOIN run_queue_entries e ON e.objective_id = o.id AND e.deleted_at IS NULL
       LEFT JOIN run_queues q ON q.id = e.queue_id AND q.deleted_at IS NULL
      WHERE o.mission_id = ? AND o.deleted_at IS NULL
      ORDER BY o.position, o.id`,
    [missionId]
  );
  const movedToEnd = options.moveToEndObjectiveId
    ? rows.find(
        row =>
          row.id === options.moveToEndObjectiveId &&
          isObjectiveStateIn(row.state, QUEUED_OBJECTIVE_STATES)
      )
    : undefined;
  const movable = rows.filter(
    row =>
      row !== movedToEnd &&
      isObjectiveStateIn(row.state, QUEUED_OBJECTIVE_STATES) &&
      row.queue_entry_id &&
      (row.queue_state === 'waiting' || row.queue_state === 'blocked')
  );
  const queuedInQueueOrder = [...movable].sort(
    (left, right) =>
      (left.queue_order ?? Number.MAX_SAFE_INTEGER) -
        (right.queue_order ?? Number.MAX_SAFE_INTEGER) ||
      (left.queue_position ?? Number.MAX_SAFE_INTEGER) -
        (right.queue_position ?? Number.MAX_SAFE_INTEGER) ||
      left.position - right.position ||
      left.id.localeCompare(right.id)
  );
  const positions = new Map(
    queuedInQueueOrder.map((row, index) => [row.id, movable[index]!.position])
  );
  const maxPosition = Math.max(-1, ...rows.map(row => row.position));
  if (movedToEnd && movedToEnd.position !== maxPosition) {
    positions.set(movedToEnd.id, maxPosition + 1);
  }
  const changedRows = rows.filter(
    row => positions.has(row.id) && positions.get(row.id) !== row.position
  );
  if (changedRows.length === 0) return;
  const now = nowIso();
  // Position has a per-mission uniqueness constraint. Use a high non-negative
  // staging range to avoid swap collisions without violating SQLite's
  // `position >= 0` constraint.
  for (let i = 0; i < changedRows.length; i++) {
    const result = await db.run(
      `UPDATE objectives SET position = ? WHERE id = ? AND state IN (${sqlObjectiveStates(QUEUED_OBJECTIVE_STATES)})`,
      [maxPosition + 2 + i, changedRows[i]!.id]
    );
    if (result.changes !== 1)
      throw new ServiceError(
        'Objective queue changed; refetch and retry',
        'objective_queue_conflict',
        409
      );
  }
  for (const row of changedRows) {
    await db.run(
      'UPDATE objectives SET position = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [positions.get(row.id)!, now, row.id]
    );
    const updated = await db.get<{ revision: number }>(
      'SELECT revision FROM objectives WHERE id = ?',
      [row.id]
    );
    await insertEntityChange(db, {
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      missionId,
      objectiveId: row.id,
      entityType: 'objective',
      entityId: row.id,
      operation: 'update',
      entityRevision: updated!.revision,
      changedFields: ['position'],
      actorWorkspaceUserId: null,
      source: 'system'
    });
  }
}

/**
 * Write a mission's objective order through to its Run Queue entries — the
 * inverse of {@link rewriteMissionPositions}, called after a mission-side
 * reorder. Within each queue, the mission's movable entries keep the set of
 * queue slots they already occupy and are redistributed across those slots in
 * objective-position order, so entries from other missions and in-flight
 * entries never move.
 */
export async function syncRunQueueOrderFromMissionPositions(
  db: DatabaseClient,
  missionId: string
): Promise<{ changed: boolean }> {
  const rows = await db.all<{
    id: string;
    queue_id: string;
    project_id: string;
    workspace_id: string;
    position: number;
    objective_position: number;
  }>(
    `SELECT e.id, e.queue_id, e.project_id, e.workspace_id, e.position, o.position objective_position
       FROM run_queue_entries e
       JOIN objectives o ON o.id = e.objective_id AND o.deleted_at IS NULL
      WHERE e.mission_id = ? AND e.deleted_at IS NULL AND e.state IN ('waiting', 'blocked')
      ORDER BY e.position, e.id`,
    [missionId]
  );
  let changed = false;
  const now = nowIso();
  for (const queueId of new Set(rows.map(row => row.queue_id))) {
    const slots = rows.filter(row => row.queue_id === queueId);
    const desired = [...slots].sort(
      (left, right) =>
        left.objective_position - right.objective_position || left.id.localeCompare(right.id)
    );
    for (let i = 0; i < slots.length; i++) {
      if (desired[i]!.id === slots[i]!.id) continue;
      changed = true;
      await db.run(
        'UPDATE run_queue_entries SET position = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
        [slots[i]!.position, now, desired[i]!.id]
      );
    }
  }
  if (changed && rows[0])
    await enqueueRunQueueDispatch(db, rows[0].project_id, rows[0].workspace_id);
  return { changed };
}

export async function createRunQueue(
  db: DatabaseClient,
  projectId: string,
  name: string,
  actorId: string | null,
  missionId: string | null = null
): Promise<RunQueueDto> {
  const project = await projectRow(db, projectId);
  const clean = name.trim();
  if (!clean) throw new ServiceError('Queue name is required', 'invalid_queue_name', 400);
  const max = await db.get<{ value: number | null }>(
    'SELECT MAX(position) value FROM run_queues WHERE project_id = ? AND deleted_at IS NULL',
    [projectId]
  );
  if (missionId) {
    const mission = await db.get<{ id: string }>(
      'SELECT id FROM missions WHERE id = ? AND project_id = ? AND deleted_at IS NULL',
      [missionId, projectId]
    );
    if (!mission) throw new ServiceError('Mission not found', 'mission_not_found', 404);
  }
  const id = newId();
  const now = nowIso();
  await db.run(
    'INSERT INTO run_queues (id, project_id, workspace_id, mission_id, name, position, paused, is_default, created_by_workspace_user_id, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
    [
      id,
      projectId,
      project.workspace_id,
      missionId,
      clean,
      (max?.value ?? 0) + STEP,
      db.dialect === 'postgres' ? true : 1,
      db.dialect === 'postgres' ? false : 0,
      actorId,
      now,
      now
    ]
  );
  await enqueueRunQueueDispatch(db, projectId, project.workspace_id);
  return (await listProjectRunQueues(db, projectId)).queues.find(q => q.id === id)!;
}

/**
 * Resume the queue containing an objective as part of a direct Run action.
 *
 * The caller owns authorization. Keeping this mutation in the Run Queue
 * service preserves its single-writer boundary while allowing the launch
 * transaction to make "Run this queued objective" and "start its queue" one
 * atomic user action.
 */
export async function resumeRunQueueForObjective(
  db: DatabaseClient,
  objectiveId: string
): Promise<string | null> {
  const queue = await db.get<Pick<QueueRow, 'id' | 'project_id' | 'workspace_id' | 'paused'>>(
    `SELECT q.id, q.project_id, q.workspace_id, q.paused
       FROM run_queues q
       JOIN run_queue_entries e ON e.queue_id = q.id AND e.deleted_at IS NULL
      WHERE e.objective_id = ? AND q.deleted_at IS NULL
      LIMIT 1`,
    [objectiveId]
  );
  if (!queue) return null;
  if (!isTruthyFlag(queue.paused)) return queue.id;

  await db.run(
    'UPDATE run_queues SET paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND paused = ?',
    [
      db.dialect === 'postgres' ? false : 0,
      nowIso(),
      queue.id,
      db.dialect === 'postgres' ? true : 1
    ]
  );
  await enqueueRunQueueDispatch(db, queue.project_id, queue.workspace_id);
  return queue.id;
}

export async function updateRunQueue(
  db: DatabaseClient,
  queueId: string,
  patch: { name?: string; paused?: boolean }
): Promise<RunQueueDto> {
  const queue = await db.get<QueueRow>(
    'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE id = ? AND deleted_at IS NULL',
    [queueId]
  );
  if (!queue) throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
  const name = patch.name === undefined ? queue.name : patch.name.trim();
  if (!name) throw new ServiceError('Queue name is required', 'invalid_queue_name', 400);
  const paused = patch.paused === undefined ? isTruthyFlag(queue.paused) : patch.paused;
  await db.run(
    'UPDATE run_queues SET name = ?, paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
    [name, db.dialect === 'postgres' ? paused : paused ? 1 : 0, nowIso(), queueId]
  );
  if (!paused) await enqueueRunQueueDispatch(db, queue.project_id, queue.workspace_id);
  return (await listProjectRunQueues(db, queue.project_id)).queues.find(q => q.id === queueId)!;
}

/** Reorder queue definitions without changing entry membership or objective positions. */
export async function reorderProjectRunQueues(
  db: DatabaseClient,
  projectId: string,
  orderedQueueIds: string[]
): Promise<ProjectRunQueuesDto> {
  return db.transaction(async tx => {
    const queues = await tx.all<QueueRow>(
      'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE project_id = ? AND deleted_at IS NULL ORDER BY is_default DESC, position ASC',
      [projectId]
    );
    if (
      queues.length !== orderedQueueIds.length ||
      new Set(orderedQueueIds).size !== queues.length ||
      queues.some(queue => !orderedQueueIds.includes(queue.id))
    ) {
      throw new ServiceError(
        'orderedQueueIds must contain every live queue exactly once',
        'invalid_run_queue_order',
        400
      );
    }
    const defaultQueue = queues.find(queue => isTruthyFlag(queue.is_default));
    if (defaultQueue && orderedQueueIds[0] !== defaultQueue.id) {
      throw new ServiceError(
        'The default Run Queue must remain first',
        'default_run_queue_position',
        409
      );
    }
    const now = nowIso();
    for (let index = 0; index < orderedQueueIds.length; index++) {
      await tx.run(
        'UPDATE run_queues SET position = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
        [(index + 1) * STEP, now, orderedQueueIds[index]]
      );
    }
    return listProjectRunQueues(tx, projectId);
  });
}

export async function enqueueRunQueueEntry(
  db: DatabaseClient,
  projectId: string,
  objectiveId: string,
  options: {
    queueId?: string;
    afterEntryId?: string;
    position?: number;
    actorId?: string | null;
    /**
     * Also queue every not-yet-started objective that follows this one in the
     * mission, directly behind it and in mission order. Defaults to true.
     */
    cascade?: boolean;
  } = {}
): Promise<RunQueueEntryDto> {
  return db.transaction(async tx => {
    const objective = await tx.get<{
      id: string;
      project_id: string;
      workspace_id: string;
      mission_id: string;
      position: number;
      state: string;
    }>(
      'SELECT id, project_id, workspace_id, mission_id, position, state FROM objectives WHERE id = ? AND deleted_at IS NULL',
      [objectiveId]
    );
    if (!objective || objective.project_id !== projectId)
      throw new ServiceError('Objective not found', 'objective_not_found', 404);
    await lockMissionObjectiveQueue(tx, objective.mission_id);
    const existing = await tx.get<{ id: string }>(
      'SELECT id FROM run_queue_entries WHERE objective_id = ? AND deleted_at IS NULL',
      [objectiveId]
    );
    if (existing)
      return (await listProjectRunQueues(tx, projectId)).queues
        .flatMap(q => q.entries)
        .find(e => e.id === existing.id)!;
    // No explicit queue means "this objective's own mission queue". It is
    // created on demand here — the only automatic queue creation path — so
    // projects never accumulate a queue per mission before one is needed.
    const resolved = options.queueId
      ? {
          queue: await tx.get<QueueRow>(
            'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE id = ? AND project_id = ? AND deleted_at IS NULL',
            [options.queueId, projectId]
          ),
          created: false
        }
      : await resolveMissionRunQueue(tx, projectId, objective.mission_id, options.actorId ?? null);
    const queue = resolved.queue;
    if (!queue || !(await lockLiveRunQueues(tx, projectId, [queue.id])).has(queue.id))
      throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
    // A new queue starts paused, except when an earlier sibling is already
    // running: then the running work joins the queue ahead of this objective
    // and the queue runs, so this objective starts as soon as it finishes.
    if (resolved.created)
      await seedRunningPredecessors(
        tx,
        queue,
        objective.mission_id,
        objective.position,
        options.actorId ?? null
      );
    let position = options.position;
    if (options.afterEntryId) {
      const after = await tx.get<{ position: number }>(
        'SELECT position FROM run_queue_entries WHERE id = ? AND queue_id = ? AND deleted_at IS NULL',
        [options.afterEntryId, queue.id]
      );
      if (!after)
        throw new ServiceError('Preceding entry not found', 'run_queue_entry_not_found', 404);
      const next = await tx.get<{ position: number }>(
        'SELECT position FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL AND position > ? ORDER BY position LIMIT 1',
        [queue.id, after.position]
      );
      position = next ? (after.position + next.position) / 2 : after.position + STEP;
    }
    if (position === undefined) {
      const max = await tx.get<{ value: number | null }>(
        'SELECT MAX(position) value FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL',
        [queue.id]
      );
      position = (max?.value ?? 0) + STEP;
    }
    const id = newId();
    const now = nowIso();
    const alreadyRunning = isObjectiveStateIn(objective.state, ACTIVE_OBJECTIVE_STATES);
    const request = alreadyRunning
      ? await tx.get<{ id: string }>(
          `SELECT id FROM execution_requests er WHERE objective_id = ? AND deleted_at IS NULL AND ${launchRequestSql('er')} ORDER BY created_at DESC, id DESC LIMIT 1`,
          [objectiveId]
        )
      : undefined;
    await tx.run(
      `INSERT INTO run_queue_entries (id, queue_id, project_id, workspace_id, mission_id, objective_id, position, state, execution_request_id, dispatched_at, enqueued_by_workspace_user_id, enqueued_at, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        queue.id,
        projectId,
        objective.workspace_id,
        objective.mission_id,
        objectiveId,
        position,
        alreadyRunning ? 'running' : 'waiting',
        request?.id ?? null,
        alreadyRunning ? now : null,
        options.actorId ?? null,
        now,
        now,
        now
      ]
    );
    if (alreadyRunning && resolved.created) {
      await tx.run(
        'UPDATE run_queues SET paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
        [tx.dialect === 'postgres' ? false : 0, now, queue.id]
      );
    }
    await tx.run('UPDATE objectives SET updated_at = ?, revision = revision + 1 WHERE id = ?', [
      now,
      objectiveId
    ]);
    if (options.cascade !== false) {
      // Queueing an objective queues the rest of the mission positioned after
      // it ("this and everything after"). Earlier unqueued drafts stay unqueued
      // even though objectives may now launch out of order (coo:1274). Blank
      // drafts are skipped: they are not work and would only block.
      const followers = await tx.all<{ id: string }>(
        `SELECT o.id FROM objectives o
          WHERE o.mission_id = ? AND o.deleted_at IS NULL AND o.position > ?
            AND o.state IN (${sqlObjectiveStates(QUEUED_OBJECTIVE_STATES)})
            AND TRIM(o.instruction_text) <> ''
            AND NOT EXISTS (
              SELECT 1 FROM run_queue_entries e WHERE e.objective_id = o.id AND e.deleted_at IS NULL
            )
          ORDER BY o.position, o.id`,
        [objective.mission_id, objective.position]
      );
      if (followers.length) {
        const followerIds: string[] = [];
        for (const follower of followers) {
          const followerId = newId();
          followerIds.push(followerId);
          await tx.run(
            `INSERT INTO run_queue_entries (id, queue_id, project_id, workspace_id, mission_id, objective_id, position, state, enqueued_by_workspace_user_id, enqueued_at, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, 1)`,
            [
              followerId,
              queue.id,
              projectId,
              objective.workspace_id,
              objective.mission_id,
              follower.id,
              position,
              options.actorId ?? null,
              now,
              now,
              now
            ]
          );
          await tx.run(
            'UPDATE objectives SET updated_at = ?, revision = revision + 1 WHERE id = ?',
            [now, follower.id]
          );
        }
        // Renumber the queue with the followers slotted directly behind the
        // new entry, so they never land past a later sibling or another mission.
        const current = await tx.all<{ id: string }>(
          'SELECT id FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL ORDER BY position, id',
          [queue.id]
        );
        const others = current.map(row => row.id).filter(entryId => !followerIds.includes(entryId));
        const anchor = others.indexOf(id);
        const renumbered = [
          ...others.slice(0, anchor + 1),
          ...followerIds,
          ...others.slice(anchor + 1)
        ];
        for (let i = 0; i < renumbered.length; i++)
          await tx.run('UPDATE run_queue_entries SET position = ? WHERE id = ?', [
            (i + 1) * STEP,
            renumbered[i]
          ]);
      }
    }
    await rewriteMissionPositions(tx, objective.mission_id);
    await enqueueRunQueueDispatch(tx, projectId, objective.workspace_id);
    return (await listProjectRunQueues(tx, projectId)).queues
      .flatMap(q => q.entries)
      .find(e => e.id === id)!;
  });
}

// ---- Entry state transitions ---------------------------------------------
//
// `run_queue_entries.state` is a closed four-value machine (contract/conformance.md) whose
// hold columns — `waiting_reason`, `waiting_on_objective_id`, `blocked_reason`,
// `execution_request_id`, `attempt_count` — must move together. Each function
// below owns one transition's column set, so the dispatch worker and the
// user-initiated operations in this module cannot drift apart. Orchestration
// (the planner, launch, transactions) stays with the caller; each function
// is one guarded UPDATE against whatever `db`/`tx` it is handed.

/** Soft-delete an entry whose objective left the pipeline. */
export async function dropRunQueueEntry(
  db: DatabaseClient,
  entryId: string,
  now: string
): Promise<void> {
  await db.run(
    'UPDATE run_queue_entries SET deleted_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
    [now, now, entryId]
  );
}

export type RunQueueEntryHold = {
  /** `null` for a plain waiting entry whose turn has not come. */
  reason: string | null;
  waitingOnObjectiveId?: string | null;
  /**
   * Leave `blocked_reason` as written. A `retry_pending` hold written by a
   * failed attempt keeps the detail explaining it; every other hold clears it.
   */
  keepFailureDetail?: boolean;
  /**
   * Start a fresh attempt budget: `attempt_count = 0` and no request link. Only
   * an explicit user retry does this; the planner never refunds attempts.
   */
  resetAttempts?: boolean;
};

/** Hold a not-in-flight entry as `waiting`. No-op for a dispatched/running entry. */
export async function holdRunQueueEntry(
  db: DatabaseClient,
  entryId: string,
  now: string,
  hold: RunQueueEntryHold
): Promise<void> {
  const blockedReason = hold.keepFailureDetail ? 'blocked_reason' : 'NULL';
  const attempts = hold.resetAttempts ? ', execution_request_id = NULL, attempt_count = 0' : '';
  await db.run(
    `UPDATE run_queue_entries SET state = 'waiting', waiting_reason = ?, waiting_on_objective_id = ?, blocked_reason = ${blockedReason}${attempts}, updated_at = ?, revision = revision + 1 WHERE id = ? AND state IN ('waiting','blocked')`,
    [hold.reason, hold.waitingOnObjectiveId ?? null, now, entryId]
  );
}

/**
 * Block a not-in-flight entry until a human acts. With `keepFailureDetail` an
 * existing `blocked_reason` (e.g. `dispatch_failed: <cause>`) survives and
 * `reason` is only the fallback. No-op for a dispatched/running entry.
 */
export async function blockRunQueueEntry(
  db: DatabaseClient,
  entryId: string,
  now: string,
  block: { reason: string; keepFailureDetail?: boolean }
): Promise<void> {
  const blockedReason = block.keepFailureDetail ? 'COALESCE(blocked_reason, ?)' : '?';
  await db.run(
    `UPDATE run_queue_entries SET state = 'blocked', blocked_reason = ${blockedReason}, waiting_reason = NULL, waiting_on_objective_id = NULL, updated_at = ?, revision = revision + 1 WHERE id = ? AND state IN ('waiting','blocked')`,
    [block.reason, now, entryId]
  );
}

/** Mark an entry whose objective is already running (started outside the queue). */
export async function markRunQueueEntryRunning(
  db: DatabaseClient,
  entryId: string,
  now: string
): Promise<void> {
  await db.run(
    "UPDATE run_queue_entries SET state = 'running', blocked_reason = NULL, waiting_reason = NULL, waiting_on_objective_id = NULL, updated_at = ?, revision = revision + 1 WHERE id = ?",
    [now, entryId]
  );
}

/** Link a not-in-flight entry to the execution request just created for it, spending one attempt. */
export async function markRunQueueEntryDispatched(
  db: DatabaseClient,
  entryId: string,
  now: string,
  dispatch: { executionRequestId: string }
): Promise<void> {
  await db.run(
    "UPDATE run_queue_entries SET state = 'dispatched', blocked_reason = NULL, waiting_reason = NULL, waiting_on_objective_id = NULL, dispatched_at = ?, execution_request_id = ?, attempt_count = attempt_count + 1, updated_at = ?, revision = revision + 1 WHERE id = ? AND state IN ('waiting','blocked')",
    [now, dispatch.executionRequestId, now, entryId]
  );
}

/** Upper bound on the failure detail kept after the `dispatch_failed: ` prefix. */
const DISPATCH_FAILURE_DETAIL_LIMIT = 400;

/**
 * Record a dispatch attempt that threw before a request existed. The entry
 * waits as `retry_pending` — retryable until the planner's attempt ceiling
 * turns it into `block('dispatch_failed')` — and keeps the machine-readable
 * `dispatch_failed` prefix plus a bounded, already-sanitized detail.
 */
export async function recordRunQueueDispatchFailure(
  db: DatabaseClient,
  entryId: string,
  now: string,
  failure: { detail: string | null }
): Promise<void> {
  await db.run(
    "UPDATE run_queue_entries SET state = 'waiting', waiting_reason = 'retry_pending', waiting_on_objective_id = NULL, blocked_reason = ?, attempt_count = attempt_count + 1, updated_at = ?, revision = revision + 1 WHERE id = ?",
    [
      failure.detail
        ? `dispatch_failed: ${failure.detail.slice(0, DISPATCH_FAILURE_DETAIL_LIMIT)}`
        : 'dispatch_failed',
      now,
      entryId
    ]
  );
}

/**
 * Return an objective wedged in `launching` — its launch died before a runner
 * attached — to `draft` so it can be launched again. An objective that still
 * holds an active execution request is not wedged, just slow, and is left
 * alone. Returns whether the objective was reset.
 */
export async function resetWedgedLaunchingObjective(
  db: DatabaseClient,
  objectiveId: string,
  now: string
): Promise<boolean> {
  const result = await db.run(
    `UPDATE objectives SET state = 'draft', updated_at = ?, revision = revision + 1
       WHERE id = ? AND state = 'launching'
         AND NOT EXISTS (
           SELECT 1 FROM execution_requests er
            WHERE er.objective_id = ? AND er.deleted_at IS NULL AND ${launchRequestSql('er')}
              AND er.status IN (${sqlPlaceholders(ACTIVE_REQUEST_STATUSES.length)})
         )`,
    [now, objectiveId, objectiveId, ...ACTIVE_REQUEST_STATUSES]
  );
  return result.changes > 0;
}

export type RunQueueEntryRemoval = {
  removed: true;
  projectId: string;
  workspaceId: string;
  missionId: string;
  objectiveId: string;
  /** Entry state at removal time — `dispatched`/`running` means it was in flight. */
  previousState: RunQueueEntryDto['state'];
  /** Execution request the entry had already dispatched, when it had one. */
  executionRequestId: string | null;
  /** True when a forced removal reset a stuck `launching` objective to `draft`. */
  objectiveReset: boolean;
  /** Active execution requests `clearActiveRequests` released (0 when not supplied). */
  clearedExecutionRequests: number;
  /** Non-default queue soft-deleted because this removal emptied it. */
  removedEmptyQueueId: string | null;
};

type RunQueueEntryRemovalOptions = {
  force?: boolean;
  /** Lifecycle removal must not perform the user-requested move-to-end behavior. */
  preserveObjectivePositions?: boolean;
  /** Pause the containing queue as part of a recovery/disconnect mutation. */
  pauseQueue?: boolean;
  /**
   * Forced removal only: release the objective's active execution requests in
   * the removal transaction, before the wedged-objective reset. Clearing needs a
   * service context core cannot build, so the caller supplies the step; it runs
   * after the entry has dropped its request link, so request reconciliation no
   * longer finds the entry. Returns how many requests were cleared.
   */
  clearActiveRequests?: (
    tx: DatabaseClient,
    entry: { objectiveId: string; workspaceId: string }
  ) => Promise<number>;
};

/**
 * Detach an objective from its queue.
 *
 * `force` is the escape hatch for entries wedged in `dispatched`/`running`:
 * besides dropping the entry it clears the dispatch link and resets an objective
 * still parked in `launching` back to `draft`, so it can be launched again. The
 * reset is `resetWedgedLaunchingObjective`, the same one the dispatcher uses: an
 * objective that still holds an active execution request is not wedged and is
 * left alone. Callers that can build a service context pass
 * `clearActiveRequests` so those requests are released first, in the same
 * transaction — see the backend route.
 */
export async function removeRunQueueEntry(
  db: DatabaseClient,
  entryId: string,
  options: RunQueueEntryRemovalOptions = {}
): Promise<RunQueueEntryRemoval> {
  return db.transaction(async tx => {
    const row = await tx.get<{
      project_id: string;
      workspace_id: string;
      mission_id: string;
      objective_id: string;
      queue_id: string;
      state: RunQueueEntryDto['state'];
      execution_request_id: string | null;
    }>(
      'SELECT project_id, workspace_id, mission_id, objective_id, queue_id, state, execution_request_id FROM run_queue_entries WHERE id = ? AND deleted_at IS NULL',
      [entryId]
    );
    if (!row) throw new ServiceError('Run Queue entry not found', 'run_queue_entry_not_found', 404);
    await lockMissionObjectiveQueue(tx, row.mission_id);
    const inFlight = row.state === 'dispatched' || row.state === 'running';
    const now = nowIso();
    await tx.run(
      'UPDATE run_queue_entries SET deleted_at = ?, execution_request_id = NULL, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [now, now, entryId]
    );
    await tx.run('UPDATE objectives SET updated_at = ?, revision = revision + 1 WHERE id = ?', [
      now,
      row.objective_id
    ]);
    // A dispatch that never reached a runner parks the objective in `launching`,
    // where nothing can relaunch it. Forced removal puts it back in `draft`.
    // `executing` is left alone: that objective has a live session a user must
    // end deliberately.
    const objective = await tx.get<{ state: string }>(
      'SELECT state FROM objectives WHERE id = ? AND deleted_at IS NULL',
      [row.objective_id]
    );
    const clearedExecutionRequests =
      options.force === true && options.clearActiveRequests
        ? await options.clearActiveRequests(tx, {
            objectiveId: row.objective_id,
            workspaceId: row.workspace_id
          })
        : 0;
    const objectiveReset =
      options.force === true &&
      inFlight &&
      objective?.state === 'launching' &&
      (await resetWedgedLaunchingObjective(tx, row.objective_id, now));
    // A queue exists only to hold work. Retire it once the last entry leaves
    // so projects never silt up with empty queues.
    let removedEmptyQueueId: string | null = null;
    const queue = await tx.get<QueueRow>(
      'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE id = ? AND deleted_at IS NULL',
      [row.queue_id]
    );
    // Recovery actions must not let the dispatch tick released by this removal
    // start the next entry. A force removal and an active-objective disconnect
    // are intentional intervention points, so pause the containing queue in
    // this same transaction before scheduling that tick.
    if (
      queue &&
      (options.force === true || options.pauseQueue === true) &&
      !isTruthyFlag(queue.paused)
    ) {
      await tx.run(
        'UPDATE run_queues SET paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND paused = ?',
        [tx.dialect === 'postgres' ? true : 1, now, queue.id, tx.dialect === 'postgres' ? false : 0]
      );
    }
    if (queue) removedEmptyQueueId = await retireRunQueueIfEmpty(tx, queue.id);
    // An objective that leaves the queue before it starts moves to the end of
    // the mission's order, and keeps that place if it is queued again. Started
    // or finished objectives are history and are ordered by their timestamps.
    const resultingState = objectiveReset ? 'draft' : objective?.state;
    if (!options.preserveObjectivePositions)
      await rewriteMissionPositions(
        tx,
        row.mission_id,
        resultingState && isObjectiveStateIn(resultingState, QUEUED_OBJECTIVE_STATES)
          ? { moveToEndObjectiveId: row.objective_id }
          : {}
      );
    await enqueueRunQueueDispatch(tx, row.project_id, row.workspace_id);
    return {
      removed: true,
      projectId: row.project_id,
      workspaceId: row.workspace_id,
      missionId: row.mission_id,
      objectiveId: row.objective_id,
      previousState: row.state,
      executionRequestId: row.execution_request_id,
      objectiveReset,
      clearedExecutionRequests,
      removedEmptyQueueId
    };
  });
}

/**
 * Compatibility placement for the legacy auto-advance controls. A newly
 * opted-in objective follows the latest queued sibling from its mission; when
 * the mission has no queued sibling it joins its own mission queue, which is
 * created on demand. This keeps multi-objective agent creation in the authored
 * mission order while leaving unrelated missions independent.
 */
export async function enqueueObjectiveAfterLastQueuedSibling(
  db: DatabaseClient,
  projectId: string,
  objectiveId: string,
  actorId: string | null = null
): Promise<RunQueueEntryDto> {
  const objective = await db.get<{
    id: string;
    mission_id: string;
    position: number;
  }>(
    'SELECT id, mission_id, position FROM objectives WHERE id = ? AND project_id = ? AND deleted_at IS NULL',
    [objectiveId, projectId]
  );
  if (!objective) throw new ServiceError('Objective not found', 'objective_not_found', 404);

  const sibling = await db.get<{ id: string; queue_id: string }>(
    `SELECT e.id, e.queue_id
       FROM run_queue_entries e
       JOIN objectives sibling ON sibling.id = e.objective_id
      WHERE e.project_id = ?
        AND e.mission_id = ?
        AND e.deleted_at IS NULL
        AND sibling.deleted_at IS NULL
        AND (sibling.position < ? OR (sibling.position = ? AND sibling.id <> ?))
      ORDER BY sibling.position DESC, e.position DESC
      LIMIT 1`,
    [projectId, objective.mission_id, objective.position, objective.position, objectiveId]
  );

  return enqueueRunQueueEntry(db, projectId, objectiveId, {
    ...(sibling ? { queueId: sibling.queue_id, afterEntryId: sibling.id } : {}),
    actorId
  });
}

/** Remove live queue membership by objective, treating an already-unqueued row as a no-op. */
export async function removeRunQueueEntryForObjective(
  db: DatabaseClient,
  projectId: string,
  objectiveId: string,
  options: Pick<RunQueueEntryRemovalOptions, 'pauseQueue' | 'preserveObjectivePositions'> = {}
): Promise<{ removed: boolean }> {
  const entry = await db.get<{ id: string }>(
    'SELECT id FROM run_queue_entries WHERE project_id = ? AND objective_id = ? AND deleted_at IS NULL',
    [projectId, objectiveId]
  );
  if (!entry) return { removed: false };
  await removeRunQueueEntry(db, entry.id, options);
  return { removed: true };
}

export async function reorderRunQueue(
  db: DatabaseClient,
  queueId: string,
  orderedEntryIds: string[]
): Promise<RunQueueDto> {
  return db.transaction(async tx => {
    const queue = await tx.get<QueueRow>(
      'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE id = ? AND deleted_at IS NULL',
      [queueId]
    );
    if (!queue) throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
    const rows = await tx.all<{ id: string; mission_id: string; state: string }>(
      'SELECT id, mission_id, state FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL ORDER BY position',
      [queueId]
    );
    // Mission reorder locks missions before queue entries. Use the same order
    // here to avoid a PostgreSQL mission-row/entry-row deadlock.
    for (const missionId of [...new Set(rows.map(row => row.mission_id))].sort()) {
      await lockMissionObjectiveQueue(tx, missionId);
    }
    if (
      rows.length !== orderedEntryIds.length ||
      new Set(orderedEntryIds).size !== rows.length ||
      rows.some(r => !orderedEntryIds.includes(r.id))
    )
      throw new ServiceError(
        'orderedEntryIds must contain every live entry exactly once',
        'invalid_run_queue_order',
        400
      );
    if (
      rows.some(
        r =>
          (r.state === 'running' || r.state === 'dispatched') &&
          orderedEntryIds.indexOf(r.id) !== rows.indexOf(r)
      )
    )
      throw new ServiceError('Running entries cannot be moved', 'run_queue_entry_running', 409);
    const now = nowIso();
    for (let i = 0; i < orderedEntryIds.length; i++)
      await tx.run(
        'UPDATE run_queue_entries SET position = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
        [(i + 1) * STEP, now, orderedEntryIds[i]]
      );
    for (const missionId of new Set(rows.map(r => r.mission_id)))
      await rewriteMissionPositions(tx, missionId);
    await enqueueRunQueueDispatch(tx, queue.project_id, queue.workspace_id);
    return (await listProjectRunQueues(tx, queue.project_id)).queues.find(q => q.id === queueId)!;
  });
}

export async function moveRunQueueEntry(
  db: DatabaseClient,
  entryId: string,
  options: { queueId?: string; afterEntryId?: string; position?: number }
): Promise<RunQueueEntryDto> {
  return db.transaction(async tx => {
    const readEntry = () =>
      tx.get<{
        project_id: string;
        workspace_id: string;
        mission_id: string;
        queue_id: string;
        state: string;
      }>(
        'SELECT project_id, workspace_id, mission_id, queue_id, state FROM run_queue_entries WHERE id = ? AND deleted_at IS NULL',
        [entryId]
      );
    const initial = await readEntry();
    if (!initial)
      throw new ServiceError('Run Queue entry not found', 'run_queue_entry_not_found', 404);
    await lockMissionObjectiveQueue(tx, initial.mission_id);
    const current = await readEntry();
    if (!current)
      throw new ServiceError('Run Queue entry not found', 'run_queue_entry_not_found', 404);
    if (current.state === 'running' || current.state === 'dispatched')
      throw new ServiceError('Running entries cannot be moved', 'run_queue_entry_running', 409);
    const queueId = options.queueId ?? current.queue_id;
    const queues = await lockLiveRunQueues(tx, current.project_id, [current.queue_id, queueId]);
    if (!queues.has(current.queue_id) || !queues.has(queueId))
      throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
    let position = options.position;
    if (options.afterEntryId) {
      const after = await tx.get<{ position: number }>(
        'SELECT position FROM run_queue_entries WHERE id = ? AND queue_id = ? AND deleted_at IS NULL',
        [options.afterEntryId, queueId]
      );
      if (!after)
        throw new ServiceError('Preceding entry not found', 'run_queue_entry_not_found', 404);
      const next = await tx.get<{ position: number }>(
        'SELECT position FROM run_queue_entries WHERE queue_id = ? AND id <> ? AND deleted_at IS NULL AND position > ? ORDER BY position LIMIT 1',
        [queueId, entryId, after.position]
      );
      position = next ? (after.position + next.position) / 2 : after.position + STEP;
    }
    if (position === undefined) {
      const max = await tx.get<{ value: number | null }>(
        'SELECT MAX(position) value FROM run_queue_entries WHERE queue_id = ? AND id <> ? AND deleted_at IS NULL',
        [queueId, entryId]
      );
      position = (max?.value ?? 0) + STEP;
    }
    const now = nowIso();
    await tx.run(
      'UPDATE run_queue_entries SET queue_id = ?, position = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [queueId, position, now, entryId]
    );
    // A moved entry starts over as plain `waiting`; the next tick re-plans it.
    await holdRunQueueEntry(tx, entryId, now, { reason: null });
    // Moving the last entry out leaves the source queue finished, not pristine.
    if (queueId !== current.queue_id) await retireRunQueueIfEmpty(tx, current.queue_id);
    await rewriteMissionPositions(tx, current.mission_id);
    await enqueueRunQueueDispatch(tx, current.project_id, current.workspace_id);
    return (await listProjectRunQueues(tx, current.project_id)).queues
      .flatMap(q => q.entries)
      .find(e => e.id === entryId)!;
  });
}

/**
 * Explicit retry of a held entry: clear the attempt budget and the hold, and
 * ask for a dispatch tick.
 *
 * Before this the only retry was dragging the entry somewhere, which also
 * reordered the queue and left `attempt_count` untouched — so after three
 * failures the planner blocked the entry again on the very next tick and the
 * user had no way to say "try that again".
 */
export async function retryRunQueueEntry(
  db: DatabaseClient,
  entryId: string
): Promise<RunQueueEntryDto> {
  return db.transaction(async tx => {
    const current = await tx.get<{
      project_id: string;
      workspace_id: string;
      state: RunQueueEntryDto['state'];
    }>(
      'SELECT project_id, workspace_id, state FROM run_queue_entries WHERE id = ? AND deleted_at IS NULL',
      [entryId]
    );
    if (!current)
      throw new ServiceError('Run Queue entry not found', 'run_queue_entry_not_found', 404);
    // An in-flight entry has a live request behind it; retrying underneath that
    // would launch the objective twice. Removing the entry with `force` is the
    // deliberate way out of a wedged dispatch.
    if (current.state === 'dispatched' || current.state === 'running')
      throw new ServiceError(
        'An in-flight Run Queue entry cannot be retried; remove it with force first',
        'run_queue_entry_running',
        409
      );
    await holdRunQueueEntry(tx, entryId, nowIso(), {
      reason: 'retry_pending',
      resetAttempts: true
    });
    await enqueueRunQueueDispatch(tx, current.project_id, current.workspace_id);
    return (await listProjectRunQueues(tx, current.project_id)).queues
      .flatMap(q => q.entries)
      .find(e => e.id === entryId)!;
  });
}

/**
 * Ask for a dispatch tick on every project in a workspace that still holds a
 * released-on-condition entry. Used by triggers that are workspace-wide rather
 * than project-scoped — a runner reconnecting serves whatever projects its
 * execution target covers.
 */
export async function enqueueRunQueueDispatchForWorkspace(
  db: DatabaseClient,
  workspaceId: string
): Promise<void> {
  const rows = await db.all<{ project_id: string }>(
    `SELECT DISTINCT project_id FROM run_queue_entries
      WHERE workspace_id = ? AND deleted_at IS NULL AND state IN ('waiting', 'blocked')`,
    [workspaceId]
  );
  for (const row of rows) await enqueueRunQueueDispatch(db, row.project_id, workspaceId);
}

// Take queue locks after mission locks, and in ID order for two-queue writes.
// SQLite serializes writes in its transaction adapter.
async function lockLiveRunQueues(
  db: DatabaseClient,
  projectId: string,
  queueIds: string[]
): Promise<Set<string>> {
  const ids = [...new Set(queueIds)];
  const rows = await db.all<{ id: string }>(
    `SELECT id FROM run_queues
      WHERE project_id = ? AND deleted_at IS NULL AND id IN (${sqlPlaceholders(ids.length)})
      ORDER BY id${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`,
    [projectId, ...ids]
  );
  return new Set(rows.map(row => row.id));
}

export async function deleteRunQueue(
  db: DatabaseClient,
  queueId: string,
  moveEntriesTo?: string
): Promise<{ removed: true; projectId: string }> {
  return db.transaction(async tx => {
    const queue = await tx.get<QueueRow>(
      'SELECT id, project_id, workspace_id, name, position, paused, is_default, mission_id FROM run_queues WHERE id = ? AND deleted_at IS NULL',
      [queueId]
    );
    if (!queue) throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
    if (moveEntriesTo === queueId)
      throw new ServiceError(
        'Destination must be a different Run Queue',
        'invalid_run_queue_destination',
        400
      );
    const readEntries = () =>
      tx.all<{ id: string; mission_id: string }>(
        'SELECT id, mission_id FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL ORDER BY position, id',
        [queueId]
      );
    const lockedMissions = new Set((await readEntries()).map(entry => entry.mission_id));
    for (const missionId of [...lockedMissions].sort()) {
      await lockMissionObjectiveQueue(tx, missionId);
    }
    const liveQueues = await lockLiveRunQueues(
      tx,
      queue.project_id,
      moveEntriesTo ? [queueId, moveEntriesTo] : [queueId]
    );
    if (!liveQueues.has(queueId))
      throw new ServiceError('Run Queue not found', 'run_queue_not_found', 404);
    const entries = await readEntries();
    if (entries.length && !moveEntriesTo)
      throw new ServiceError(
        'moveEntriesTo is required for a non-empty queue',
        'run_queue_not_empty',
        409
      );
    if (moveEntriesTo) {
      if (!liveQueues.has(moveEntriesTo))
        throw new ServiceError('Destination Run Queue not found', 'run_queue_not_found', 404);
      if (entries.some(entry => !lockedMissions.has(entry.mission_id)))
        throw new ServiceError(
          'Run Queue entries changed. Retry deletion.',
          'run_queue_changed',
          409
        );
      const max = await tx.get<{ value: number | null }>(
        'SELECT MAX(position) value FROM run_queue_entries WHERE queue_id = ? AND deleted_at IS NULL',
        [moveEntriesTo]
      );
      for (let i = 0; i < entries.length; i++)
        await tx.run(
          'UPDATE run_queue_entries SET queue_id = ?, position = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND deleted_at IS NULL',
          [moveEntriesTo, (max?.value ?? 0) + (i + 1) * STEP, nowIso(), entries[i]!.id]
        );
    }
    const now = nowIso();
    await tx.run(
      'UPDATE run_queues SET deleted_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?',
      [now, now, queueId]
    );
    for (const missionId of new Set(entries.map(e => e.mission_id)))
      await rewriteMissionPositions(tx, missionId);
    await enqueueRunQueueDispatch(tx, queue.project_id, queue.workspace_id);
    return { removed: true, projectId: queue.project_id };
  });
}
