import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { linkExecutionRequestToSession } from './execution-requests.js';

export type MailboxSuccessor = { previousSessionId: string; replaceLive?: boolean };
export type Coordination = {
  executionRequestId: string;
  threadId: string;
  mode: 'active' | 'closed' | 'history';
};
type Binding = {
  ctx: ServiceContext;
  missionId: string;
  objectiveId: string;
  sessionId: string;
  executionRequestId?: string | null;
  successor?: MailboxSuccessor;
  history?: boolean;
  reattach?: boolean;
};

type Request = {
  launched_session_id: string;
  mailbox_session_id: string | null;
  mailbox_completed_at: string | null;
  closed_at: string | null;
  status: string;
};

// Only the validated launch link can establish the first holder. A successor
// instead compares the predecessor under the request lock. It must never
// invoke the ordinary linker, including its unpinned discovery path.
export async function bindWorker(
  input: Binding
): Promise<{ linked?: { id: string } | null; coordination?: Coordination }> {
  const { ctx, missionId, objectiveId, sessionId, successor, history } = input;
  const { db, workspace, actorWorkspaceUserId: actor } = ctx;
  const saved = input.reattach
    ? await db.get<{ execution_request_id: string | null }>(
        'SELECT execution_request_id FROM agent_sessions WHERE id = ? AND workspace_id = ?',
        [sessionId, workspace.id]
      )
    : undefined;
  const prior = saved?.execution_request_id;
  if (prior && input.executionRequestId && prior !== input.executionRequestId)
    throw new ServiceError('Different execution request', 'execution_request_mismatch', 409);
  const linked = prior || successor || history ? null : await linkExecutionRequestToSession(input);
  const id = prior || linked?.id || ((successor || history) && input.executionRequestId);
  if (!id) return { linked };
  const row = await db.get<Request>(
    `SELECT r.launched_session_id,r.mailbox_session_id,r.mailbox_completed_at,
    r.status,o.closed_at FROM execution_requests r
    JOIN orchestrations o ON o.id = r.orchestration_id AND o.mission_id = r.mission_id AND o.workspace_id = r.workspace_id
    JOIN workspace_users u ON u.id = o.owner_id AND u.workspace_id = r.workspace_id AND u.profile_id = o.profile_id
    JOIN agent_sessions s ON s.workspace_id = r.workspace_id AND s.mission_id = r.mission_id AND s.objective_id = r.objective_id
    WHERE r.id = ? AND r.workspace_id = ? AND r.mission_id = ? AND r.objective_id = ? AND r.deleted_at IS NULL
      AND s.id = ? AND s.ended_at IS NULL AND s.deleted_at IS NULL AND s.created_by_workspace_user_id = u.id
      AND r.requested_by_workspace_user_id = u.id AND u.id = ? AND u.status = 'active' AND u.deleted_at IS NULL
      AND o.revoked_at IS NULL AND r.launched_session_id IS NOT NULL
      ${db.dialect === 'postgres' ? 'FOR UPDATE OF o, r' : ''}`,
    [id, workspace.id, missionId, objectiveId, sessionId, actor]
  );
  if (history && !row?.mailbox_completed_at)
    throw new ServiceError('History unavailable', 'history_unavailable', 409);
  if (
    successor &&
    (!row || row.mailbox_completed_at || !['launching', 'launched'].includes(row.status))
  )
    throw new ServiceError('Request unavailable', 'stale_binding', 409);
  if (!row || (!row.mailbox_completed_at && !['launching', 'launched'].includes(row.status)))
    return { linked };
  if (prior) {
    if (row.mailbox_session_id !== sessionId) return {};
  } else {
    if (successor || history) {
      const holder = row.mailbox_session_id ?? row.launched_session_id;
      if (successor && successor.previousSessionId !== holder)
        throw new ServiceError('Holder changed', 'stale_binding', 409);
      const previous = await db.get<{
        ended_at: string | null;
        created_by_workspace_user_id: string | null;
      }>(
        `SELECT ended_at,created_by_workspace_user_id FROM agent_sessions WHERE id = ?
          AND workspace_id = ? AND mission_id = ? AND objective_id = ?`,
        [holder, workspace.id, missionId, objectiveId]
      );
      if (
        !previous ||
        (!previous.ended_at &&
          !(successor?.replaceLive && previous.created_by_workspace_user_id === actor))
      )
        throw new ServiceError(
          'Request is already linked',
          'execution_request_already_linked',
          409
        );
    } else if (row.mailbox_session_id || row.launched_session_id !== sessionId) return { linked };
    await db.run('UPDATE agent_sessions SET execution_request_id = ? WHERE id = ?', [
      id,
      sessionId
    ]);
    await db.run(
      `UPDATE execution_requests SET mailbox_session_id = ?, mailbox_generation = COALESCE(mailbox_generation,0)+1
      WHERE id = ?`,
      [sessionId, id]
    );
  }
  return {
    linked,
    coordination: {
      executionRequestId: id,
      threadId: id,
      mode: row.mailbox_completed_at ? 'history' : row.closed_at ? 'closed' : 'active'
    }
  };
}
