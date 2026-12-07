/**
 * The one writer of workspace membership (`workspace_users`) and workspace
 * role assignments (`role_assignments`) in the REST layer. Every way of
 * joining a workspace (creation, onboarding, invitation acceptance,
 * organization-admin auto-join) and every way of changing a member's roles
 * (role update, organization-admin add/remove, the auth layer's legacy
 * repair) goes through these helpers, so the row shapes and the change rows
 * they append cannot drift between copies.
 *
 * These are direct-table writers (the backend/AGENTS.md caveat): they run
 * inside the caller's transaction, check no permission themselves, and keep
 * the statement order of the callers they replaced. The caller owns the
 * attribution: it passes the actor each change is recorded under.
 *
 * Imports only `db.ts`, `errors.ts` and the contract, so it can be shared by
 * `workspaces.ts`, `organizations.ts` and `auth.ts` without an import cycle.
 */

import { type WorkspaceRoleKey, workspaceRoleKeySchema } from '@overlord/contract/api';
import type { DatabaseClient } from '@overlord/database';

import { newId, nowIso, recordChange, requireDatabaseClient } from './db.ts';
import { ApiError } from './errors.ts';

/**
 * The workspace role vocabulary (`ADMIN`, `MANAGER`, `MEMBER`) as the contract
 * generates it. `roleKey` is taken as given: callers trim and uppercase it
 * first. Anything else is 400 `Unknown role: <roleKey>`.
 */
export function parseWorkspaceRoleKey(roleKey: string): WorkspaceRoleKey {
  const parsed = workspaceRoleKeySchema.safeParse(roleKey);
  if (!parsed.success) throw new ApiError(400, `Unknown role: ${roleKey}`);
  return parsed.data;
}

/**
 * Insert an active `workspace_users` row for `profileId` (member key
 * `auth:<profileId>`, empty metadata, revision 1) and return its id. Records
 * no change: pair it with {@link recordWorkspaceMembershipInserted} where the
 * caller's change order needs other writes in between, or use
 * {@link insertWorkspaceMembership} for both at once.
 */
export async function insertWorkspaceMembershipRow(
  tx: DatabaseClient,
  {
    workspaceId,
    profileId,
    now,
    workspaceUserId = newId()
  }: {
    workspaceId: string;
    profileId: string;
    now: string;
    workspaceUserId?: string;
  }
): Promise<string> {
  await tx.run(
    `INSERT INTO workspace_users
       (id, workspace_id, profile_id, member_key, status, metadata_json,
        created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, 'active', '{}', ?, ?, 1)`,
    [workspaceUserId, workspaceId, profileId, `auth:${profileId}`, now, now]
  );
  return workspaceUserId;
}

/**
 * Record the `workspace_user` insert change for a membership created by
 * {@link insertWorkspaceMembershipRow}. Attributed to the new member unless
 * `actorWorkspaceUserId` names another membership of the same workspace (the
 * creator, for the organization admins `createWorkspace` joins).
 */
export async function recordWorkspaceMembershipInserted(
  tx: DatabaseClient,
  {
    workspaceId,
    workspaceUserId,
    actorWorkspaceUserId = workspaceUserId
  }: {
    workspaceId: string;
    workspaceUserId: string;
    actorWorkspaceUserId?: string;
  }
): Promise<void> {
  await recordChange(
    {
      entityType: 'workspace_user',
      entityId: workspaceUserId,
      operation: 'insert',
      entityRevision: 1,
      workspaceId,
      actorWorkspaceUserId
    },
    tx
  );
}

/**
 * {@link insertWorkspaceMembershipRow} immediately followed by
 * {@link recordWorkspaceMembershipInserted}, attributed to the new member.
 * Returns the new membership id.
 */
export async function insertWorkspaceMembership(
  tx: DatabaseClient,
  { workspaceId, profileId, now }: { workspaceId: string; profileId: string; now: string }
): Promise<string> {
  const workspaceUserId = await insertWorkspaceMembershipRow(tx, { workspaceId, profileId, now });
  await recordWorkspaceMembershipInserted(tx, { workspaceId, workspaceUserId });
  return workspaceUserId;
}

/**
 * Grant `roleKey` to a member that has no active role yet. Returns `false`
 * (and writes nothing) when the member already holds any active role, so
 * re-accepting an invitation or re-resolving a membership never re-grants or
 * downgrades. `now` defaults to the time of the grant. Records no change: a
 * membership's first role is part of its insert.
 */
export async function grantInitialWorkspaceRole(
  tx: DatabaseClient,
  {
    workspaceId,
    workspaceUserId,
    roleKey,
    assignedByWorkspaceUserId,
    now
  }: {
    workspaceId: string;
    workspaceUserId: string;
    roleKey: WorkspaceRoleKey;
    assignedByWorkspaceUserId: string;
    now?: string;
  }
): Promise<boolean> {
  const existing = await tx.get(
    `SELECT 1 FROM role_assignments
       WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL
       LIMIT 1`,
    [workspaceId, workspaceUserId]
  );
  if (existing) return false;

  const grantedAt = now ?? nowIso();
  await tx.run(
    `INSERT INTO role_assignments
       (id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
        assigned_by_workspace_user_id, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, '', '', ?, ?, ?, 1)`,
    [
      newId(),
      workspaceId,
      workspaceUserId,
      roleKey,
      assignedByWorkspaceUserId,
      grantedAt,
      grantedAt
    ]
  );
  return true;
}

/**
 * Grant workspace-level ADMIN when a member has no active role rows yet,
 * assigned by the member itself unless `assignedByWorkspaceUserId` is given.
 */
export async function grantWorkspaceAdminRole({
  workspaceId,
  workspaceUserId,
  assignedByWorkspaceUserId = workspaceUserId,
  client = requireDatabaseClient()
}: {
  workspaceId: string;
  workspaceUserId: string;
  assignedByWorkspaceUserId?: string;
  client?: DatabaseClient;
}): Promise<void> {
  await grantInitialWorkspaceRole(client, {
    workspaceId,
    workspaceUserId,
    roleKey: 'ADMIN',
    assignedByWorkspaceUserId
  });
}

/**
 * Make `roleKey` the member's sole active role: soft-delete every current
 * assignment, insert the new one and record a `role_assignment` update keyed
 * by the membership. A no-op (returns `false`) when the member already holds
 * exactly that one role.
 *
 * `currentRoleKeys` skips the role read for a caller that already read the
 * member's roles in this transaction. Without `actorWorkspaceUserId` the change
 * is attributed by `recordChange`'s own resolution (the caller's membership in
 * the workspace).
 */
export async function setSoleWorkspaceRole(
  tx: DatabaseClient,
  {
    workspaceId,
    workspaceUserId,
    roleKey,
    assignedByWorkspaceUserId,
    actorWorkspaceUserId,
    now,
    currentRoleKeys
  }: {
    workspaceId: string;
    workspaceUserId: string;
    roleKey: WorkspaceRoleKey;
    assignedByWorkspaceUserId: string;
    actorWorkspaceUserId?: string | null;
    now: string;
    currentRoleKeys?: readonly string[];
  }
): Promise<boolean> {
  const roleKeys =
    currentRoleKeys ??
    (
      await tx.all<{ role_key: string }>(
        `SELECT role_key FROM role_assignments
           WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
        [workspaceId, workspaceUserId]
      )
    ).map(row => row.role_key);
  if (roleKeys.length === 1 && roleKeys[0] === roleKey) return false;

  await tx.run(
    `UPDATE role_assignments
        SET deleted_at = ?, updated_at = ?, revision = revision + 1
      WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
    [now, now, workspaceId, workspaceUserId]
  );
  await tx.run(
    `INSERT INTO role_assignments
       (id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
        assigned_by_workspace_user_id, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, '', '', ?, ?, ?, 1)`,
    [newId(), workspaceId, workspaceUserId, roleKey, assignedByWorkspaceUserId, now, now]
  );
  await recordChange(
    {
      entityType: 'role_assignment',
      entityId: workspaceUserId,
      operation: 'update',
      workspaceId,
      // Omitted, not undefined-valued, so recordChange resolves the actor itself.
      ...(actorWorkspaceUserId === undefined ? {} : { actorWorkspaceUserId }),
      changedFields: ['role_key']
    },
    tx
  );
  return true;
}
