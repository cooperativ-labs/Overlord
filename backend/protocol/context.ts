import type { Permission } from '@overlord/auth';
import type { DatabaseClient } from '@overlord/database';

import type { ServiceContext } from '../../packages/core/service/context.ts';
import { buildWebappServiceContextForWorkspace, serviceDatabaseClient } from '../db.ts';
import { actorCan, requireWorkspacePermission } from '../rbac.ts';

// ---- Protocol service contexts ----------------------------------------------
//
// Every protocol handler runs under a ServiceContext whose `source` is `'protocol'`: that is
// what makes a protocol write agent-authored (`resolveOrigin`). This module is the one place
// that builds such a context, so a new handler cannot forget to set it. It imports only
// `db.ts` and `rbac.ts`.

/** The service context for `workspaceId` as `workspaceUserId`, always sourced `'protocol'`. */
export async function protocolContextFor(
  workspaceId: string,
  workspaceUserId: string | null,
  client: DatabaseClient = serviceDatabaseClient()
): Promise<ServiceContext> {
  const ctx = await buildWebappServiceContextForWorkspace(workspaceId, client, workspaceUserId);
  return { ...ctx, source: 'protocol' };
}

/** Authorize `permission` in `workspaceId`, then build its protocol context for the caller. */
export async function authorizeProtocolWorkspace(
  workspaceId: string,
  permission: Permission
): Promise<ServiceContext> {
  const workspaceUserId = await requireWorkspacePermission({ workspaceId, permission });
  return protocolContextFor(workspaceId, workspaceUserId);
}

/** Whether the context's actor holds `permission` in the context's workspace. */
export function ctxCan(ctx: ServiceContext, permission: Permission): Promise<boolean> {
  return actorCan(permission, {
    workspaceId: ctx.workspace.id,
    workspaceUserId: ctx.actorWorkspaceUserId
  });
}
