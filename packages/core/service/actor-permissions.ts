import { actorHasPermission, makeActor, type Permission, type Role } from '@overlord/auth';
import type { DatabaseClient } from '@overlord/database';

import type { ServiceContext } from './context.js';

export async function loadWorkspaceActorRoles(
  db: DatabaseClient,
  workspaceId: string,
  workspaceUserId: string
): Promise<Role[]> {
  const rows = await db.all<{ role_key: Role }>(
    `SELECT role_key FROM role_assignments
       WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL
       ORDER BY role_key ASC`,
    [workspaceId, workspaceUserId]
  );
  return rows.map(row => row.role_key);
}

export type WorkspacePermissionActor = Pick<
  ServiceContext,
  'actorWorkspaceUserId' | 'actorTokenId' | 'actorTokenScopes' | 'actorRoleKeys'
>;

export async function workspaceActorHasPermission(
  { db, workspace }: Pick<ServiceContext, 'db' | 'workspace'>,
  actor: WorkspacePermissionActor,
  permission: Permission
): Promise<boolean> {
  const { actorWorkspaceUserId, actorTokenId, actorTokenScopes, actorRoleKeys } = actor;
  if (!actorWorkspaceUserId || (actorTokenId && actorTokenScopes === undefined)) return false;
  const roles =
    actorRoleKeys ?? (await loadWorkspaceActorRoles(db, workspace.id, actorWorkspaceUserId));
  return actorHasPermission(
    makeActor(actorWorkspaceUserId, [...roles]),
    permission,
    actorTokenScopes ?? null
  );
}
