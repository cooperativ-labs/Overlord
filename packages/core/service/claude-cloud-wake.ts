import { PERMISSIONS } from '@overlord/auth';
import type { DatabaseClient } from '@overlord/database';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { workspaceActorHasPermission } from './actor-permissions.ts';
import {
  CLAUDE_WAKE,
  CLAUDE_WAKE_TOPIC,
  CLAUDE_WAKE_WINDOW_MS,
  claudeWakeDisabled
} from './claude-cloud-wake-policy.ts';
import type { ClaudeWakeInput, ClaudeWakeResult } from './claude-cloud-wake-runner.ts';
import type { ServiceContext } from './context.ts';
import { type LiveRoute, liveRoute } from './latch-wake.ts';
import {
  createLocalTargetMutationRequest,
  parseLocalTargetMutation
} from './local-target-mutations.ts';
import { coordinationDisabled } from './orchestrations.ts';
import { newId, nowIso, toIsoOrNull } from './util.ts';

const COALESCE_MS = 5_000;
const MAX_ATTEMPTS = 3;

export const claudeWakeOrchestrationSql = (dialect: string) =>
  dialect === 'postgres'
    ? "payload_json->>'orchestrationId'"
    : "json_extract(payload_json, '$.orchestrationId')";

export const claudeWakeRequestSql = (dialect: string) =>
  dialect === 'postgres'
    ? "payload_json->>'requestId'"
    : "json_extract(payload_json, '$.requestId')";

function routeKey(route?: LiveRoute | null) {
  if (!route) return '';
  return createHash('sha256')
    .update(JSON.stringify(route, Object.keys(route).sort()))
    .digest('hex');
}

function later(now: string, ms: number) {
  return new Date(Date.parse(now) + ms).toISOString();
}

export async function enqueueClaudeWake(
  db: DatabaseClient,
  workspaceId: string,
  orchestrationId: string,
  wakeId: string,
  event: 'questions' | 'completion' | 'delivered',
  now: string,
  requestId?: string,
  workerId?: string
) {
  if (coordinationDisabled() || claudeWakeDisabled()) return;
  const route = await liveRoute(db, workspaceId, orchestrationId, workerId, event === 'delivered');
  const preferenceKey = event === 'delivered' ? 'completion' : event;
  const preference =
    db.dialect === 'postgres'
      ? "CAST(notifications_json AS jsonb)->>CAST(? AS text) = 'true'"
      : 'json_extract(notifications_json, ?) = 1';
  await db.run(
    `INSERT INTO outbox_messages
       (id,workspace_id,topic,payload_json,status,available_at,attempt_count,created_at,updated_at)
     SELECT ?, workspace_id, ?, ?, 'pending', ?, 0, ?, ?
       FROM orchestrations WHERE id = ? AND workspace_id = ?
        AND ${route ? '1=1' : workerId ? '1=0' : 'claude_cloud_conversation IS NOT NULL'} AND revoked_at IS NULL AND closed_at IS NULL
        AND ${preference}
     ON CONFLICT (id) DO NOTHING`,
    [
      wakeId,
      CLAUDE_WAKE_TOPIC,
      JSON.stringify({
        orchestrationId,
        requestId,
        delivered: event === 'delivered' || undefined,
        route: route ?? undefined,
        routeKey: route ? routeKey(route) : undefined
      }),
      later(now, COALESCE_MS),
      now,
      now,
      orchestrationId,
      workspaceId,
      db.dialect === 'postgres' ? preferenceKey : `$.${preferenceKey}`
    ]
  );
}

type Binding = {
  id: string;
  workspace_id: string;
  owner_id: string;
  project_id: string;
  slug: string;
  name: string;
  claude_cloud_conversation: string;
  claude_wake_target_id: string | null;
  claude_wake_account: string | null;
};

async function readBinding(
  db: DatabaseClient,
  workspaceId: string,
  id: string,
  forClaim = false,
  route?: LiveRoute
) {
  return db.get<Binding>(
    `SELECT o.id, o.workspace_id, o.owner_id, m.project_id, w.slug, w.name,
       o.claude_cloud_conversation, o.claude_wake_target_id, o.claude_wake_account
     FROM orchestrations o
     JOIN workspace_users u ON u.id = o.owner_id AND u.workspace_id = o.workspace_id
       AND u.profile_id = o.profile_id AND u.status = 'active' AND u.deleted_at IS NULL
     JOIN workspaces w ON w.id = o.workspace_id AND w.deleted_at IS NULL
     JOIN missions m ON m.id = o.mission_id AND m.workspace_id = o.workspace_id AND m.deleted_at IS NULL
     JOIN projects p ON p.id = m.project_id AND p.workspace_id = o.workspace_id AND p.deleted_at IS NULL
     JOIN agent_sessions s ON s.id = ${route ? '?' : 'o.origin_session_id'} AND s.workspace_id = o.workspace_id
       AND s.created_by_workspace_user_id = o.owner_id AND s.deleted_at IS NULL AND s.ended_at IS NULL
       ${route ? '' : 'AND s.external_session_id = o.claude_cloud_conversation'}
     WHERE o.workspace_id = ? AND o.id = ? AND o.revoked_at IS NULL AND o.closed_at IS NULL
       ${forClaim && db.dialect === 'postgres' ? 'FOR SHARE OF o' : ''}`,
    [...(route ? [route.sessionId] : []), workspaceId, id]
  );
}

export async function allowsClaudeWakeClaim(
  ctx: ServiceContext,
  candidate: { project_id: string; execution_target_id: string | null },
  input: Record<string, unknown>
) {
  if (claudeWakeDisabled() || coordinationDisabled() || typeof input.orchestrationId !== 'string')
    return false;
  const route = input.operation === 'latch' ? (input.route as LiveRoute) : undefined;
  const binding = await readBinding(ctx.db, ctx.workspace.id, input.orchestrationId, true, route);
  if (input.operation === 'latch') {
    return Boolean(
      binding &&
      route &&
      binding.owner_id === ctx.actorWorkspaceUserId &&
      binding.project_id === candidate.project_id &&
      route.targetId === candidate.execution_target_id &&
      isDeepStrictEqual(
        route,
        await liveRoute(
          ctx.db,
          ctx.workspace.id,
          binding.id,
          route.workerId,
          input.delivered === true
        )
      ) &&
      (await pickTarget(ctx.db, { ...binding, claude_wake_target_id: route.targetId })) &&
      (await workspaceActorHasPermission(ctx, ctx, PERMISSIONS.EXECUTION_REQUEST_CREATE))
    );
  }
  return Boolean(
    binding &&
    binding.owner_id === ctx.actorWorkspaceUserId &&
    binding.claude_wake_target_id === candidate.execution_target_id &&
    binding.project_id === candidate.project_id &&
    (input.operation === 'account' ||
      (input.operation === 'alert' &&
        binding.claude_cloud_conversation === input.conversation &&
        binding.claude_wake_account === input.account)) &&
    (await workspaceActorHasPermission(ctx, ctx, PERMISSIONS.EXECUTION_REQUEST_CREATE))
  );
}

type WakeRow = {
  id: string;
  status: string;
  attempt_count: number;
  payload_json:
    | string
    | {
        orchestrationId: string;
        requestId?: string;
        delivered?: boolean;
        jobId?: string;
        previousJobId?: string;
        operation?: 'account' | 'alert' | 'latch';
        route?: LiveRoute;
      };
};

function wakePayload(row: WakeRow): Exclude<WakeRow['payload_json'], string> {
  return typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
}

async function settle(
  db: DatabaseClient,
  row: WakeRow,
  status: string,
  outcome: string | null,
  now: string,
  next = now
) {
  const { orchestrationId, requestId, delivered, jobId, previousJobId, route } = wakePayload(row);
  await db.run(
    'UPDATE outbox_messages SET status = ?, last_error = ?, updated_at = ?, available_at = ?, payload_json = ? WHERE id = ?',
    [
      status,
      outcome,
      now,
      next,
      JSON.stringify({
        orchestrationId,
        requestId,
        delivered,
        ...(status === 'pending' && route ? { route, routeKey: routeKey(route) } : {}),
        previousJobId: status === 'pending' ? (jobId ?? previousJobId) : undefined
      }),
      row.id
    ]
  );
}

async function pickTarget(db: DatabaseClient, binding: Binding) {
  return db.get<{ id: string }>(
    `SELECT t.id FROM execution_targets t
     JOIN devices d ON d.id = t.device_id AND d.workspace_id = t.workspace_id
       AND d.status = 'active' AND d.deleted_at IS NULL AND d.platform = 'darwin'
     JOIN workspace_user_execution_targets a ON a.execution_target_id = t.id
       AND a.workspace_id = t.workspace_id AND a.workspace_user_id = t.owner_workspace_user_id
       AND a.access_status = 'active' AND a.deleted_at IS NULL
     WHERE t.workspace_id = ? AND t.owner_workspace_user_id = ? AND t.type = 'local'
       AND t.status = 'active' AND t.deleted_at IS NULL AND (t.id = ? OR ? = '')
     ORDER BY d.last_seen_at DESC NULLS LAST, t.id LIMIT 1`,
    [
      binding.workspace_id,
      binding.owner_id,
      binding.claude_wake_target_id ?? '',
      binding.claude_wake_target_id ?? ''
    ]
  );
}

export async function dispatchClaudeWakes(db: DatabaseClient, now = nowIso()) {
  const first = await db.get<WakeRow & { workspace_id: string }>(
    `SELECT id, workspace_id, status, payload_json, attempt_count FROM outbox_messages
      WHERE topic = ? AND status IN ('pending', 'processing') AND available_at <= ?
      ORDER BY available_at, id LIMIT 1`,
    [CLAUDE_WAKE_TOPIC, now]
  );
  if (!first) return;
  await db.transaction(async tx => {
    // SQLite acquires its write lock before reading the batch. PostgreSQL
    // serializes batches on the binding row.
    if (tx.dialect === 'sqlite')
      await tx.run('UPDATE orchestrations SET mailbox_sequence = mailbox_sequence WHERE 1 = 0');
    const group = claudeWakeOrchestrationSql(tx.dialect);
    const { orchestrationId: id, route } = wakePayload(first);
    const recipient =
      tx.dialect === 'postgres'
        ? "payload_json->>'routeKey'"
        : "json_extract(payload_json,'$.routeKey')";
    const current = async () => {
      if (
        route &&
        !isDeepStrictEqual(
          route,
          await liveRoute(
            tx,
            first.workspace_id,
            id,
            route.workerId,
            wakePayload(first).delivered === true
          )
        )
      )
        return null;
      return readBinding(tx, first.workspace_id, id, false, route);
    };
    await tx.get(
      `SELECT id FROM orchestrations WHERE id = ? AND workspace_id = ?
       ${tx.dialect === 'postgres' ? 'FOR UPDATE' : ''}`,
      [id, first.workspace_id]
    );
    const batch = await tx.all<WakeRow>(
      `SELECT id,status,payload_json,attempt_count FROM outbox_messages
        WHERE topic = ? AND workspace_id = ? AND ${group} = ?
          AND COALESCE(${recipient},'') = ? AND (status = 'processing' OR (status = 'pending' AND available_at <= ?))
        ORDER BY CASE WHEN status = 'processing' THEN 0 ELSE 1 END, created_at,id LIMIT 100`,
      [CLAUDE_WAKE_TOPIC, first.workspace_id, id, routeKey(route), now]
    );
    if (!batch.length) return;
    const active = batch.filter(row => row.status === 'processing');
    if (active.length) {
      const payload = wakePayload(active[0]!);
      const job = await tx.get<{ metadata_json: string; status: string; created_at: string }>(
        'SELECT metadata_json,status,created_at FROM execution_requests WHERE id = ? AND workspace_id = ?',
        [payload.jobId, first.workspace_id]
      );
      const result = job && parseLocalTargetMutation(job.metadata_json)?.result;
      const stopped = coordinationDisabled() || claudeWakeDisabled() || !(await current());
      const expires = !job || later(toIsoOrNull(job.created_at)!, CLAUDE_WAKE_WINDOW_MS) <= now;
      const canWithdraw = stopped && job?.status === 'queued';
      if (
        !result &&
        !expires &&
        !canWithdraw &&
        job &&
        ['queued', 'claimed', 'launching'].includes(job.status)
      ) {
        await tx.run(
          `UPDATE outbox_messages SET available_at = ?
           WHERE topic = ? AND workspace_id = ? AND ${group} = ? AND status IN ('pending','processing')
             AND COALESCE(${recipient},'') = ? AND available_at <= ?`,
          [later(now, 2_000), CLAUDE_WAKE_TOPIC, first.workspace_id, id, routeKey(route), now]
        );
        return;
      }
      const withdrew =
        !result && job?.status === 'queued'
          ? await tx.run(
              "UPDATE execution_requests SET status = 'cancelled', updated_at = ?, revision = revision + 1 WHERE id = ? AND status = 'queued'",
              [now, payload.jobId]
            )
          : null;
      const value = result?.ok ? (result.value as ClaudeWakeResult) : null;
      const validAccount =
        payload.operation === 'account' &&
        value?.outcome === 'account' &&
        /^[a-f0-9]{64}$/.test(value.account);
      if (validAccount && !stopped) {
        await tx.run(
          'UPDATE orchestrations SET claude_wake_account = ? WHERE id = ? AND claude_wake_account IS NULL AND revoked_at IS NULL AND closed_at IS NULL',
          [value.account, id]
        );
      }
      for (const row of active) {
        const outcome =
          value?.outcome ??
          (stopped && withdrew?.changes === 1
            ? 'disabled'
            : payload.operation === 'account' || withdrew?.changes === 1
              ? 'runner_unavailable'
              : 'uncertain');
        if (outcome === 'sent')
          await settle(
            tx,
            row,
            'sent',
            value?.outcome === 'sent' && value.held ? 'held' : null,
            now
          );
        else if (validAccount && !stopped) {
          await settle(tx, row, 'pending', null, now);
          await tx.run('UPDATE outbox_messages SET attempt_count = 0 WHERE id = ?', [row.id]);
        } else if (
          !stopped &&
          ['unavailable', 'runner_unavailable'].includes(outcome) &&
          row.attempt_count < MAX_ATTEMPTS
        )
          await settle(
            tx,
            row,
            'pending',
            outcome,
            now,
            later(now, 15_000 * 2 ** (row.attempt_count - 1))
          );
        else if ((stopped && outcome !== 'uncertain') || outcome === 'disabled')
          await settle(tx, row, 'cancelled', 'disabled', now);
        else await settle(tx, row, 'failed', outcome, now);
      }
      if (payload.jobId)
        await tx.run(
          "UPDATE execution_requests SET metadata_json = '{}' WHERE id = ? AND status IN ('failed','cancelled','launched','expired')",
          [payload.jobId]
        );
      return;
    }
    const binding = await current();
    if (!binding || claudeWakeDisabled() || coordinationDisabled()) {
      for (const row of batch) await settle(tx, row, 'cancelled', 'disabled', now);
      return;
    }
    const ctx: ServiceContext = {
      db: tx,
      source: 'runner',
      actorWorkspaceUserId: binding.owner_id,
      workspace: { id: binding.workspace_id, slug: binding.slug, name: binding.name }
    };
    const target = await pickTarget(
      tx,
      route ? { ...binding, claude_wake_target_id: route.targetId } : binding
    );
    if (
      !target ||
      !(await workspaceActorHasPermission(ctx, ctx, PERMISSIONS.EXECUTION_REQUEST_CREATE))
    ) {
      for (const row of batch) await settle(tx, row, 'failed', 'runner_unavailable', now);
      return;
    }
    if (!route)
      await tx.run(
        'UPDATE orchestrations SET claude_wake_target_id = ? WHERE id = ? AND claude_wake_target_id IS NULL',
        [target.id, id]
      );
    const deadline = later(now, CLAUDE_WAKE_WINDOW_MS);
    const alert = {
      wakeId: batch[0]!.id,
      ...(batch.some(row => wakePayload(row).delivered) ? { delivered: true } : {})
    };
    const input: ClaudeWakeInput = route
      ? { operation: 'latch', route, deadline, ...alert }
      : binding.claude_wake_account
        ? {
            operation: 'alert',
            deadline,
            account: binding.claude_wake_account,
            conversation: binding.claude_cloud_conversation,
            ...alert
          }
        : { operation: 'account', deadline };
    const job = await createLocalTargetMutationRequest({
      ctx,
      projectId: binding.project_id,
      executionTargetId: target.id,
      kind: 'capability_call',
      capability: CLAUDE_WAKE,
      backgroundProbeKey: CLAUDE_WAKE,
      operationId: `${CLAUDE_WAKE}:${batch[0]!.id}:${newId()}`,
      input: { ...input, orchestrationId: id }
    });
    for (const row of batch) {
      const payload = JSON.stringify({
        ...wakePayload(row),
        jobId: job.id,
        operation: input.operation
      });
      await tx.run(
        `UPDATE outbox_messages SET status = 'processing', available_at = ?, updated_at = ?,
          payload_json = ?, attempt_count = attempt_count + 1 WHERE id = ?`,
        [later(now, 2_000), now, payload, row.id]
      );
    }
  });
}
