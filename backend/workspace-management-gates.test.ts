import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

import { setupSecondaryWorkspaceFixture } from './secondary-workspace-fixture.ts';

/**
 * Characterization of the workspace-management gates (`requireWorkspaceMember`,
 * `requireWorkspaceAdmin`, `requireWorkspaceManager` in `workspaces.ts`) for a
 * secondary (non-active) workspace B. Each session case resolves the request's
 * authorization snapshot exactly as session auth does
 * (`resolveAuthorizedWorkspaces(profileId, null)`), so the snapshot always agrees
 * with the database: the answers pinned here hold whether a gate reads the
 * snapshot or live membership. Token cases live in `workspace-token-bounds.test.ts`.
 */

delete process.env.RESEND_API_KEY;

const fixture = await setupSecondaryWorkspaceFixture({ namePrefix: 'Management Gates' });
const dbModule = await import('./db.ts');
const { resolveAuthorizedWorkspaces } = await import('./auth.ts');
const { DEFAULT_TEST_ORGANIZATION_ID } = await import('./test-helpers.ts');
const workspaces = await import('./workspaces.ts');
const client = dbModule.requireDatabaseClient();

const OPERATOR = 'operator-user';
const MANAGER = 'gate-manager-user';
const MEMBER = 'gate-member-user';
const OUTSIDER = 'gate-outsider-user';
const NO_MEMBERSHIP = 'Workspace not found or no active membership';

const workspaceB = fixture.secondary.id;
const workspaceA = fixture.workspaceAId;

let profileSeq = 0;

async function insertProfile(profileId: string): Promise<void> {
  const now = new Date().toISOString();
  await client.run(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
     VALUES (?, ?, ?, 1, NULL, ?, ?)`,
    [profileId, profileId, `${profileId}@overlord.local`, now, now]
  );
}

async function addMembership(
  workspaceId: string,
  profileId: string,
  roleKey: 'ADMIN' | 'MANAGER' | 'MEMBER'
): Promise<string> {
  const now = new Date().toISOString();
  const workspaceUserId = `${profileId}--${workspaceId}`;
  await client.run(
    `INSERT INTO workspace_users
       (id, workspace_id, profile_id, member_key, status, metadata_json, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, 'active', '{}', ?, ?, 1)`,
    [workspaceUserId, workspaceId, profileId, `auth:${profileId}`, now, now]
  );
  await client.run(
    `INSERT INTO role_assignments
       (id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
        assigned_by_workspace_user_id, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, '', '', ?, ?, ?, 1)`,
    [`${workspaceUserId}-role`, workspaceId, workspaceUserId, roleKey, workspaceUserId, now, now]
  );
  return workspaceUserId;
}

/** A fresh profile holding `roleKey` in workspace B, to act on as a target. */
async function addTargetMember(roleKey: 'ADMIN' | 'MANAGER' | 'MEMBER'): Promise<string> {
  profileSeq += 1;
  const profileId = `gate-target-${profileSeq}`;
  await insertProfile(profileId);
  return addMembership(workspaceB, profileId, roleKey);
}

async function membershipOf(workspaceId: string, profileId: string): Promise<string> {
  const row = await client.get<{ id: string }>(
    `SELECT id FROM workspace_users
      WHERE workspace_id = ? AND profile_id = ? AND status = 'active' AND deleted_at IS NULL`,
    [workspaceId, profileId]
  );
  assert.ok(row, `expected ${profileId} to be a member of ${workspaceId}`);
  return row.id;
}

async function activeRoleKeys(workspaceId: string, workspaceUserId: string): Promise<string[]> {
  const rows = await client.all<{ role_key: string }>(
    `SELECT role_key FROM role_assignments
      WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL
      ORDER BY role_key ASC`,
    [workspaceId, workspaceUserId]
  );
  return rows.map(row => row.role_key);
}

/** Run `fn` as a session request: the snapshot is resolved as session auth resolves it. */
async function asSession<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
  const snapshot = await resolveAuthorizedWorkspaces(profileId, null);
  return dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveProfileId(profileId);
    dbModule.setAuthorizedWorkspacesContext(snapshot);
    dbModule.setActiveWorkspaceContext(null);
    dbModule.setActiveWorkspaceUser(null);
    return fn();
  });
}

/** Run `fn` with no authorization snapshot (direct-service / loopback path). */
async function withoutSnapshot<T>(profileId: string | null, fn: () => Promise<T>): Promise<T> {
  return dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveProfileId(profileId);
    dbModule.setActiveWorkspaceUser(null);
    assert.equal(dbModule.getAuthorizedWorkspacesContext(), null);
    return fn();
  });
}

async function rejectsWith(promise: Promise<unknown>, status: number, message: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { status?: number }).status, status, String(error));
    assert.equal((error as Error).message, message);
    return true;
  });
}

let inviteSeq = 0;
function nextEmail(): string {
  inviteSeq += 1;
  return `gate-invitee-${inviteSeq}@overlord.local`;
}

async function pendingInvitationId(): Promise<string> {
  const { invitation } = await asSession(OPERATOR, () =>
    workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'MEMBER' })
  );
  return invitation.id;
}

/** A throwaway secondary workspace with the operator as ADMIN, MANAGER/MEMBER seeded. */
async function throwawayWorkspace(name: string): Promise<string> {
  const created = await dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveProfileId(OPERATOR);
    return workspaces.createWorkspace({ organizationId: DEFAULT_TEST_ORGANIZATION_ID, name });
  });
  await addMembership(created.id, MANAGER, 'MANAGER');
  await addMembership(created.id, MEMBER, 'MEMBER');
  return created.id;
}

before(async () => {
  await insertProfile(MANAGER);
  await insertProfile(MEMBER);
  await insertProfile(OUTSIDER);
  await addMembership(workspaceB, MANAGER, 'MANAGER');
  await addMembership(workspaceB, MEMBER, 'MEMBER');
  // The outsider belongs to the organization (workspace A) but not to B.
  await addMembership(workspaceA, OUTSIDER, 'MEMBER');

  // Every session snapshot below agrees with the database.
  const managerSnapshot = await resolveAuthorizedWorkspaces(MANAGER, null);
  assert.deepEqual(
    managerSnapshot.workspaces.map(entry => [entry.workspaceId, entry.roleKeys]),
    [[workspaceB, ['MANAGER']]]
  );
  const outsiderSnapshot = await resolveAuthorizedWorkspaces(OUTSIDER, null);
  assert.deepEqual(
    outsiderSnapshot.workspaces.map(entry => entry.workspaceId),
    [workspaceA]
  );
});

describe('session snapshot: role matrix on a secondary workspace', () => {
  it('updateWorkspace: ADMIN and MANAGER may, MEMBER may not', async () => {
    const admin = await asSession(OPERATOR, () =>
      workspaces.updateWorkspace(workspaceB, { name: 'Renamed By Admin' })
    );
    assert.equal(admin.name, 'Renamed By Admin');
    const manager = await asSession(MANAGER, () =>
      workspaces.updateWorkspace(workspaceB, { name: 'Renamed By Manager' })
    );
    assert.equal(manager.name, 'Renamed By Manager');
    await asSession(MEMBER, () =>
      rejectsWith(
        workspaces.updateWorkspace(workspaceB, { name: 'Renamed By Member' }),
        403,
        'Manager role required'
      )
    );
  });

  it('deleteWorkspace: only ADMIN may', async () => {
    await asSession(MANAGER, () =>
      rejectsWith(workspaces.deleteWorkspace(workspaceB), 403, 'Admin role required')
    );
    await asSession(MEMBER, () =>
      rejectsWith(workspaces.deleteWorkspace(workspaceB), 403, 'Admin role required')
    );
    const doomed = await throwawayWorkspace('Management Gates Doomed');
    const remaining = await asSession(OPERATOR, () => workspaces.deleteWorkspace(doomed));
    assert.ok(!remaining.some(workspace => workspace.id === doomed));
  });

  it('inviteWorkspaceMember: ADMIN and MANAGER may, a MANAGER may not invite an ADMIN', async () => {
    const byAdmin = await asSession(OPERATOR, () =>
      workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'ADMIN' })
    );
    assert.equal(byAdmin.invitation.roleKey, 'ADMIN');
    const byManager = await asSession(MANAGER, () =>
      workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'MANAGER' })
    );
    assert.equal(byManager.invitation.roleKey, 'MANAGER');
    await asSession(MANAGER, () =>
      rejectsWith(
        workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'ADMIN' }),
        403,
        'A manager may not invite a new admin'
      )
    );
    await asSession(MEMBER, () =>
      rejectsWith(
        workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'MEMBER' }),
        403,
        'Manager role required'
      )
    );
  });

  it('listWorkspaceInvitations: ADMIN and MANAGER may, MEMBER may not', async () => {
    const invitationId = await pendingInvitationId();
    for (const profileId of [OPERATOR, MANAGER]) {
      const invitations = await asSession(profileId, () =>
        workspaces.listWorkspaceInvitations(workspaceB)
      );
      assert.ok(invitations.some(invitation => invitation.id === invitationId));
    }
    await asSession(MEMBER, () =>
      rejectsWith(workspaces.listWorkspaceInvitations(workspaceB), 403, 'Manager role required')
    );
  });

  it('revokeWorkspaceInvitation: ADMIN and MANAGER may, MEMBER may not', async () => {
    const forMember = await pendingInvitationId();
    await asSession(MEMBER, () =>
      rejectsWith(
        workspaces.revokeWorkspaceInvitation(workspaceB, forMember),
        403,
        'Manager role required'
      )
    );
    for (const profileId of [OPERATOR, MANAGER]) {
      const invitationId = await pendingInvitationId();
      await asSession(profileId, () =>
        workspaces.revokeWorkspaceInvitation(workspaceB, invitationId)
      );
      const row = await client.get<{ status: string }>(
        `SELECT status FROM workspace_invitations WHERE id = ?`,
        [invitationId]
      );
      assert.equal(row?.status, 'revoked');
    }
  });

  it('updateWorkspaceMemberRole: ADMIN may grant ADMIN; MANAGER is capped below ADMIN', async () => {
    const promotedByAdmin = await addTargetMember('MEMBER');
    const asAdmin = await asSession(OPERATOR, () =>
      workspaces.updateWorkspaceMemberRole(workspaceB, promotedByAdmin, { roleKey: 'ADMIN' })
    );
    assert.deepEqual(asAdmin.roleKeys, ['ADMIN']);
    assert.equal(asAdmin.isAdmin, true);

    const promotedByManager = await addTargetMember('MEMBER');
    const asManager = await asSession(MANAGER, () =>
      workspaces.updateWorkspaceMemberRole(workspaceB, promotedByManager, { roleKey: 'MANAGER' })
    );
    assert.deepEqual(asManager.roleKeys, ['MANAGER']);
    assert.equal(asManager.isAdmin, false);

    await asSession(MANAGER, () =>
      rejectsWith(
        workspaces.updateWorkspaceMemberRole(workspaceB, promotedByManager, { roleKey: 'ADMIN' }),
        403,
        'A manager may not grant admin'
      )
    );
    const existingAdmin = await addTargetMember('ADMIN');
    await asSession(MANAGER, () =>
      rejectsWith(
        workspaces.updateWorkspaceMemberRole(workspaceB, existingAdmin, { roleKey: 'MEMBER' }),
        403,
        'A manager may not change an admin’s role'
      )
    );
    assert.deepEqual(await activeRoleKeys(workspaceB, existingAdmin), ['ADMIN']);

    const untouched = await addTargetMember('MEMBER');
    await asSession(MEMBER, () =>
      rejectsWith(
        workspaces.updateWorkspaceMemberRole(workspaceB, untouched, { roleKey: 'MANAGER' }),
        403,
        'Manager role required'
      )
    );
    assert.deepEqual(await activeRoleKeys(workspaceB, untouched), ['MEMBER']);
  });

  it('removeWorkspaceMember: ADMIN may; MANAGER may not remove an ADMIN; MEMBER may not', async () => {
    const removedByAdmin = await addTargetMember('ADMIN');
    await asSession(OPERATOR, () => workspaces.removeWorkspaceMember(workspaceB, removedByAdmin));
    assert.deepEqual(await activeRoleKeys(workspaceB, removedByAdmin), []);

    const removedByManager = await addTargetMember('MEMBER');
    await asSession(MANAGER, () => workspaces.removeWorkspaceMember(workspaceB, removedByManager));
    assert.deepEqual(await activeRoleKeys(workspaceB, removedByManager), []);

    const protectedAdmin = await addTargetMember('ADMIN');
    await asSession(MANAGER, () =>
      rejectsWith(
        workspaces.removeWorkspaceMember(workspaceB, protectedAdmin),
        403,
        'A manager may not remove an admin'
      )
    );
    const protectedMember = await addTargetMember('MEMBER');
    await asSession(MEMBER, () =>
      rejectsWith(
        workspaces.removeWorkspaceMember(workspaceB, protectedMember),
        403,
        'Manager role required'
      )
    );
    assert.deepEqual(await activeRoleKeys(workspaceB, protectedAdmin), ['ADMIN']);
    assert.deepEqual(await activeRoleKeys(workspaceB, protectedMember), ['MEMBER']);
  });

  it('exportWorkspaceObjectivesCsv: only ADMIN may', async () => {
    const exported = await asSession(OPERATOR, () =>
      workspaces.exportWorkspaceObjectivesCsv(workspaceB)
    );
    assert.match(exported.content, /Exercise a workspace-scoped operation/);
    for (const profileId of [MANAGER, MEMBER]) {
      await asSession(profileId, () =>
        rejectsWith(workspaces.exportWorkspaceObjectivesCsv(workspaceB), 403, 'Admin role required')
      );
    }
  });

  it('listWorkspaceMembers: every role may, with live role keys for each member', async () => {
    const managerMembership = await membershipOf(workspaceB, MANAGER);
    const memberMembership = await membershipOf(workspaceB, MEMBER);
    const operatorMembership = await membershipOf(workspaceB, OPERATOR);
    for (const profileId of [OPERATOR, MANAGER, MEMBER]) {
      const members = await asSession(profileId, () => workspaces.listWorkspaceMembers(workspaceB));
      const byId = new Map(members.map(member => [member.workspaceUserId, member]));
      assert.deepEqual(byId.get(operatorMembership)?.roleKeys, ['ADMIN']);
      assert.equal(byId.get(operatorMembership)?.isAdmin, true);
      assert.deepEqual(byId.get(managerMembership)?.roleKeys, ['MANAGER']);
      assert.equal(byId.get(managerMembership)?.isAdmin, false);
      assert.deepEqual(byId.get(memberMembership)?.roleKeys, ['MEMBER']);
      const operators = members.filter(member => member.isOperator).map(member => member.userId);
      assert.deepEqual(operators, [profileId]);
    }
  });
});

describe('session snapshot: a workspace absent from the snapshot', () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    ['updateWorkspace', () => workspaces.updateWorkspace(workspaceB, { name: 'Outsider' })],
    ['deleteWorkspace', () => workspaces.deleteWorkspace(workspaceB)],
    [
      'inviteWorkspaceMember',
      () => workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'MEMBER' })
    ],
    ['listWorkspaceInvitations', () => workspaces.listWorkspaceInvitations(workspaceB)],
    [
      'revokeWorkspaceInvitation',
      () => workspaces.revokeWorkspaceInvitation(workspaceB, 'gate-missing-invitation')
    ],
    [
      'updateWorkspaceMemberRole',
      () =>
        workspaces.updateWorkspaceMemberRole(workspaceB, 'gate-missing-member', {
          roleKey: 'MEMBER'
        })
    ],
    [
      'removeWorkspaceMember',
      () => workspaces.removeWorkspaceMember(workspaceB, 'gate-missing-member')
    ],
    ['exportWorkspaceObjectivesCsv', () => workspaces.exportWorkspaceObjectivesCsv(workspaceB)],
    ['listWorkspaceMembers', () => workspaces.listWorkspaceMembers(workspaceB)]
  ];

  for (const [name, call] of cases) {
    it(`${name} answers 404 with the no-membership message`, async () => {
      await asSession(OUTSIDER, async () => {
        assert.equal(dbModule.getAuthorizedWorkspace(workspaceB), null);
        await rejectsWith(call(), 404, NO_MEMBERSHIP);
      });
    });
  }

  it('an unknown workspace id answers the same 404', async () => {
    await asSession(OPERATOR, async () => {
      await rejectsWith(
        workspaces.updateWorkspace('gate-no-such-workspace', { name: 'x' }),
        404,
        NO_MEMBERSHIP
      );
      await rejectsWith(
        workspaces.listWorkspaceMembers('gate-no-such-workspace'),
        404,
        NO_MEMBERSHIP
      );
    });
  });

  it('the snapshot member still reaches workspace A', async () => {
    const members = await asSession(OUTSIDER, () => workspaces.listWorkspaceMembers(workspaceA));
    assert.ok(members.some(member => member.userId === OUTSIDER));
  });
});

describe('no snapshot: loopback operator and direct-service callers', () => {
  it('the loopback operator (no profile, no actor) resolves to the oldest human profile', async () => {
    await withoutSnapshot(null, async () => {
      const updated = await workspaces.updateWorkspace(workspaceB, { name: 'Renamed By Loopback' });
      assert.equal(updated.name, 'Renamed By Loopback');
      const members = await workspaces.listWorkspaceMembers(workspaceB);
      assert.deepEqual(
        members.filter(member => member.isOperator).map(member => member.userId),
        [OPERATOR]
      );
      await workspaces.exportWorkspaceObjectivesCsv(workspaceB);
      await workspaces.listWorkspaceInvitations(workspaceB);
    });
  });

  it('a direct-service caller keeps the role answers', async () => {
    await withoutSnapshot(MANAGER, async () => {
      const updated = await workspaces.updateWorkspace(workspaceB, { name: 'Renamed Directly' });
      assert.equal(updated.name, 'Renamed Directly');
      await rejectsWith(workspaces.deleteWorkspace(workspaceB), 403, 'Admin role required');
      await rejectsWith(
        workspaces.exportWorkspaceObjectivesCsv(workspaceB),
        403,
        'Admin role required'
      );
      await rejectsWith(
        workspaces.inviteWorkspaceMember(workspaceB, { email: nextEmail(), roleKey: 'ADMIN' }),
        403,
        'A manager may not invite a new admin'
      );
    });
    await withoutSnapshot(MEMBER, async () => {
      await rejectsWith(
        workspaces.updateWorkspace(workspaceB, { name: 'x' }),
        403,
        'Manager role required'
      );
      await rejectsWith(
        workspaces.listWorkspaceInvitations(workspaceB),
        403,
        'Manager role required'
      );
      assert.ok((await workspaces.listWorkspaceMembers(workspaceB)).length >= 3);
    });
    await withoutSnapshot(OUTSIDER, async () => {
      await rejectsWith(workspaces.listWorkspaceMembers(workspaceB), 404, NO_MEMBERSHIP);
      await rejectsWith(workspaces.updateWorkspace(workspaceB, { name: 'x' }), 404, NO_MEMBERSHIP);
    });
  });
});
