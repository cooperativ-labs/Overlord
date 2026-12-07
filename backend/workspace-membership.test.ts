import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, test } from 'node:test';

/**
 * Pins the `workspace_users` / `role_assignments` writes of every path that
 * creates a membership or changes a member's roles: the `entity_changes` rows
 * each one appends (in sequence order, with their actor) and the
 * `assigned_by_workspace_user_id` of every role row it inserts. The ownership
 * of these writers may move between modules; what is asserted here may not.
 */

const { createIntegrationTestDb } = await import('./test-helpers.ts');
const { db, tempDir } = await createIntegrationTestDb('overlord-workspace-membership-');
delete process.env.RESEND_API_KEY;

const dbModule = await import('./db.ts');
const { setActiveProfileId, setActiveWorkspaceContext, setActiveWorkspaceUser } = dbModule;
const { withRequestContextAsync } = dbModule;
const {
  acceptWorkspaceInvitation,
  createOrganizationOnboarding,
  createWorkspace,
  inviteWorkspaceMember,
  updateWorkspaceMemberRole
} = await import('./workspaces.ts');
const { addOrganizationAdmin, removeOrganizationAdmin } = await import('./organizations.ts');
const { ensureWorkspaceUser } = await import('./auth.ts');

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

interface ChangeRow {
  entityType: string;
  entityId: string;
  operation: string;
  workspaceId: string;
  entityRevision: number | null;
  changedFields: string[];
  actor: string | null;
  actorTokenId: string | null;
  source: string;
}

interface RoleRow {
  roleKey: string;
  assignedBy: string | null;
  deleted: boolean;
}

let profileCounter = 0;
function insertProfile(): string {
  profileCounter += 1;
  const profileId = `membership-test-profile-${profileCounter}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
     VALUES (?, ?, ?, 1, NULL, ?, ?)`
  ).run(profileId, profileId, `${profileId}@overlord.local`, now, now);
  return profileId;
}

function emailOf(profileId: string): string {
  return `${profileId}@overlord.local`;
}

function currentSeq(): number {
  const row = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM entity_changes`).get() as {
    seq: number;
  };
  return row.seq;
}

function changesAfter(seq: number): ChangeRow[] {
  const rows = db
    .prepare(
      `SELECT entity_type, entity_id, operation, workspace_id, entity_revision,
              changed_fields_json, actor_workspace_user_id, actor_token_id, source
         FROM entity_changes WHERE seq > ? ORDER BY seq ASC`
    )
    .all(seq) as Array<{
    entity_type: string;
    entity_id: string;
    operation: string;
    workspace_id: string;
    entity_revision: number | null;
    changed_fields_json: string;
    actor_workspace_user_id: string | null;
    actor_token_id: string | null;
    source: string;
  }>;
  return rows.map(row => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    operation: row.operation,
    workspaceId: row.workspace_id,
    entityRevision: row.entity_revision,
    changedFields: JSON.parse(row.changed_fields_json) as string[],
    actor: row.actor_workspace_user_id,
    actorTokenId: row.actor_token_id,
    source: row.source
  }));
}

function change(
  partial: Pick<ChangeRow, 'entityType' | 'entityId' | 'operation' | 'workspaceId' | 'actor'> &
    Partial<Pick<ChangeRow, 'entityRevision' | 'changedFields'>>
): ChangeRow {
  return {
    entityRevision: null,
    changedFields: [],
    actorTokenId: null,
    source: 'webapp',
    ...partial
  };
}

function roleRows(workspaceId: string, workspaceUserId: string): RoleRow[] {
  const rows = db
    .prepare(
      `SELECT role_key, assigned_by_workspace_user_id, deleted_at FROM role_assignments
        WHERE workspace_id = ? AND workspace_user_id = ?
        ORDER BY (deleted_at IS NULL) ASC, created_at ASC, role_key ASC`
    )
    .all(workspaceId, workspaceUserId) as Array<{
    role_key: string;
    assigned_by_workspace_user_id: string | null;
    deleted_at: string | null;
  }>;
  return rows.map(row => ({
    roleKey: row.role_key,
    assignedBy: row.assigned_by_workspace_user_id,
    deleted: row.deleted_at !== null
  }));
}

function membershipId(workspaceId: string, profileId: string): string {
  const row = db
    .prepare(
      `SELECT id FROM workspace_users
        WHERE workspace_id = ? AND profile_id = ? AND status = 'active' AND deleted_at IS NULL`
    )
    .get(workspaceId, profileId) as { id: string } | undefined;
  assert.ok(row, `expected ${profileId} to be an active member of ${workspaceId}`);
  return row.id;
}

function membershipRow(workspaceUserId: string): Record<string, unknown> {
  return db
    .prepare(
      `SELECT member_key, status, metadata_json, revision, deleted_at
         FROM workspace_users WHERE id = ?`
    )
    .get(workspaceUserId) as Record<string, unknown>;
}

/** Run `fn` as `profileId` in a fresh request context (no snapshot, no token). */
function asProfile<T>(
  profileId: string,
  fn: () => Promise<T>,
  workspaceUserId: string | null = null
): Promise<T> {
  return withRequestContextAsync(async () => {
    setActiveProfileId(profileId);
    setActiveWorkspaceContext(null);
    setActiveWorkspaceUser(workspaceUserId);
    return fn();
  });
}

async function onboard(founderProfileId: string, label: string) {
  return asProfile(founderProfileId, () =>
    createOrganizationOnboarding({ organizationName: `Org ${label}`, workspaceName: 'Alpha' })
  );
}

async function inviteAndAccept({
  inviterProfileId,
  inviteeProfileId,
  workspaceId,
  roleKey
}: {
  inviterProfileId: string;
  inviteeProfileId: string;
  workspaceId: string;
  roleKey: 'ADMIN' | 'MANAGER' | 'MEMBER';
}): Promise<{ invitationId: string; beforeAccept: number }> {
  const invite = await asProfile(inviterProfileId, () =>
    inviteWorkspaceMember(workspaceId, { email: emailOf(inviteeProfileId), roleKey })
  );
  const token = new URL(invite.acceptUrl!).searchParams.get('token');
  assert.ok(token);
  const beforeAccept = currentSeq();
  await asProfile(inviteeProfileId, () => acceptWorkspaceInvitation({ token: token! }));
  return { invitationId: invite.invitation.id, beforeAccept };
}

test('createOrganizationOnboarding: organization, workspace, then the creator membership, all by the creator', async () => {
  const founder = insertProfile();
  const before = currentSeq();
  const workspace = await onboard(founder, 'onboarding');
  const founderMember = membershipId(workspace.id, founder);

  assert.deepEqual(changesAfter(before), [
    change({
      entityType: 'organization',
      entityId: workspace.organizationId,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: workspace.id,
      actor: founderMember
    }),
    change({
      entityType: 'workspace',
      entityId: workspace.id,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: workspace.id,
      actor: founderMember
    }),
    change({
      entityType: 'workspace_user',
      entityId: founderMember,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: workspace.id,
      actor: founderMember
    })
  ]);
  assert.deepEqual(membershipRow(founderMember), {
    member_key: `auth:${founder}`,
    status: 'active',
    metadata_json: '{}',
    revision: 1,
    deleted_at: null
  });
  assert.deepEqual(roleRows(workspace.id, founderMember), [
    { roleKey: 'ADMIN', assignedBy: founderMember, deleted: false }
  ]);
});

test('createWorkspace: the creator and each other organization admin join, all attributed to the creator', async () => {
  const founder = insertProfile();
  const otherAdmin = insertProfile();
  const alpha = await onboard(founder, 'create-workspace');
  // ADMIN of the organization's only workspace = an organization admin.
  await inviteAndAccept({
    inviterProfileId: founder,
    inviteeProfileId: otherAdmin,
    workspaceId: alpha.id,
    roleKey: 'ADMIN'
  });

  const before = currentSeq();
  const beta = await asProfile(founder, () =>
    createWorkspace({ organizationId: alpha.organizationId, name: 'Beta' })
  );
  const creatorMember = membershipId(beta.id, founder);
  const otherAdminMember = membershipId(beta.id, otherAdmin);

  assert.deepEqual(changesAfter(before), [
    change({
      entityType: 'workspace',
      entityId: beta.id,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: beta.id,
      actor: creatorMember
    }),
    change({
      entityType: 'workspace_user',
      entityId: creatorMember,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: beta.id,
      actor: creatorMember
    }),
    change({
      entityType: 'workspace_user',
      entityId: otherAdminMember,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: beta.id,
      actor: creatorMember
    })
  ]);
  assert.deepEqual(membershipRow(otherAdminMember), {
    member_key: `auth:${otherAdmin}`,
    status: 'active',
    metadata_json: '{}',
    revision: 1,
    deleted_at: null
  });
  assert.deepEqual(roleRows(beta.id, creatorMember), [
    { roleKey: 'ADMIN', assignedBy: creatorMember, deleted: false }
  ]);
  assert.deepEqual(roleRows(beta.id, otherAdminMember), [
    { roleKey: 'ADMIN', assignedBy: creatorMember, deleted: false }
  ]);
});

test('acceptWorkspaceInvitation (MEMBER): the invitee joins, the role is assigned by the inviter', async () => {
  const founder = insertProfile();
  const invitee = insertProfile();
  const alpha = await onboard(founder, 'accept-member');
  const founderMember = membershipId(alpha.id, founder);

  const { invitationId, beforeAccept } = await inviteAndAccept({
    inviterProfileId: founder,
    inviteeProfileId: invitee,
    workspaceId: alpha.id,
    roleKey: 'MEMBER'
  });
  const inviteeMember = membershipId(alpha.id, invitee);

  assert.deepEqual(changesAfter(beforeAccept), [
    change({
      entityType: 'workspace_user',
      entityId: inviteeMember,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: alpha.id,
      actor: inviteeMember
    }),
    change({
      entityType: 'workspace_invitation',
      entityId: invitationId,
      operation: 'update',
      entityRevision: 2,
      workspaceId: alpha.id,
      actor: inviteeMember
    })
  ]);
  assert.deepEqual(membershipRow(inviteeMember), {
    member_key: `auth:${invitee}`,
    status: 'active',
    metadata_json: '{}',
    revision: 1,
    deleted_at: null
  });
  assert.deepEqual(roleRows(alpha.id, inviteeMember), [
    { roleKey: 'MEMBER', assignedBy: founderMember, deleted: false }
  ]);
});

test('acceptWorkspaceInvitation (ADMIN): the invitee joins, the ADMIN role is assigned by the invitee itself', async () => {
  const founder = insertProfile();
  const invitee = insertProfile();
  const alpha = await onboard(founder, 'accept-admin');

  const { invitationId, beforeAccept } = await inviteAndAccept({
    inviterProfileId: founder,
    inviteeProfileId: invitee,
    workspaceId: alpha.id,
    roleKey: 'ADMIN'
  });
  const inviteeMember = membershipId(alpha.id, invitee);

  assert.deepEqual(changesAfter(beforeAccept), [
    change({
      entityType: 'workspace_user',
      entityId: inviteeMember,
      operation: 'insert',
      entityRevision: 1,
      workspaceId: alpha.id,
      actor: inviteeMember
    }),
    change({
      entityType: 'workspace_invitation',
      entityId: invitationId,
      operation: 'update',
      entityRevision: 2,
      workspaceId: alpha.id,
      actor: inviteeMember
    })
  ]);
  assert.deepEqual(roleRows(alpha.id, inviteeMember), [
    { roleKey: 'ADMIN', assignedBy: inviteeMember, deleted: false }
  ]);
});

test('addOrganizationAdmin auto-joins a missing workspace and makes ADMIN the sole role; removeOrganizationAdmin demotes to MEMBER', async () => {
  const founder = insertProfile();
  const target = insertProfile();
  const alpha = await onboard(founder, 'org-admin');
  const beta = await asProfile(founder, () =>
    createWorkspace({ organizationId: alpha.organizationId, name: 'Beta' })
  );
  const founderAlpha = membershipId(alpha.id, founder);
  const founderBeta = membershipId(beta.id, founder);
  // The target belongs to Beta only (as MEMBER), never to Alpha.
  await inviteAndAccept({
    inviterProfileId: founder,
    inviteeProfileId: target,
    workspaceId: beta.id,
    roleKey: 'MEMBER'
  });
  const targetBeta = membershipId(beta.id, target);

  const beforeAdd = currentSeq();
  await asProfile(founder, () => addOrganizationAdmin(alpha.organizationId, { userId: target }));
  const targetAlpha = membershipId(alpha.id, target);

  const addChanges = changesAfter(beforeAdd);
  assert.equal(addChanges.length, 3);
  // Workspaces are visited in storage order; within each, pin the sequence.
  assert.deepEqual(
    addChanges.filter(row => row.workspaceId === alpha.id),
    [
      change({
        entityType: 'workspace_user',
        entityId: targetAlpha,
        operation: 'insert',
        entityRevision: 1,
        workspaceId: alpha.id,
        actor: targetAlpha
      }),
      change({
        entityType: 'role_assignment',
        entityId: targetAlpha,
        operation: 'update',
        workspaceId: alpha.id,
        changedFields: ['role_key'],
        actor: founderAlpha
      })
    ]
  );
  assert.deepEqual(
    addChanges.filter(row => row.workspaceId === beta.id),
    [
      change({
        entityType: 'role_assignment',
        entityId: targetBeta,
        operation: 'update',
        workspaceId: beta.id,
        changedFields: ['role_key'],
        actor: founderBeta
      })
    ]
  );
  assert.deepEqual(membershipRow(targetAlpha), {
    member_key: `auth:${target}`,
    status: 'active',
    metadata_json: '{}',
    revision: 1,
    deleted_at: null
  });
  assert.deepEqual(roleRows(alpha.id, targetAlpha), [
    { roleKey: 'ADMIN', assignedBy: founderAlpha, deleted: false }
  ]);
  assert.deepEqual(roleRows(beta.id, targetBeta), [
    { roleKey: 'MEMBER', assignedBy: founderBeta, deleted: true },
    { roleKey: 'ADMIN', assignedBy: founderBeta, deleted: false }
  ]);

  // Adding an existing sole ADMIN again is a no-op: no rows, no changes.
  const beforeRepeat = currentSeq();
  await asProfile(founder, () => addOrganizationAdmin(alpha.organizationId, { userId: target }));
  assert.deepEqual(changesAfter(beforeRepeat), []);

  const beforeRemove = currentSeq();
  await asProfile(founder, () => removeOrganizationAdmin(alpha.organizationId, { userId: target }));
  const removeChanges = changesAfter(beforeRemove);
  assert.equal(removeChanges.length, 2);
  assert.deepEqual(
    removeChanges.filter(row => row.workspaceId === alpha.id),
    [
      change({
        entityType: 'role_assignment',
        entityId: targetAlpha,
        operation: 'update',
        workspaceId: alpha.id,
        changedFields: ['role_key'],
        actor: founderAlpha
      })
    ]
  );
  assert.deepEqual(
    removeChanges.filter(row => row.workspaceId === beta.id),
    [
      change({
        entityType: 'role_assignment',
        entityId: targetBeta,
        operation: 'update',
        workspaceId: beta.id,
        changedFields: ['role_key'],
        actor: founderBeta
      })
    ]
  );
  assert.deepEqual(roleRows(alpha.id, targetAlpha), [
    { roleKey: 'ADMIN', assignedBy: founderAlpha, deleted: true },
    { roleKey: 'MEMBER', assignedBy: targetAlpha, deleted: false }
  ]);
  assert.deepEqual(
    roleRows(beta.id, targetBeta).filter(row => !row.deleted),
    [{ roleKey: 'MEMBER', assignedBy: targetBeta, deleted: false }]
  );
});

test('updateWorkspaceMemberRole replaces the roles with one, assigned by and attributed to the acting member', async () => {
  const founder = insertProfile();
  const member = insertProfile();
  const alpha = await onboard(founder, 'member-role');
  const founderMember = membershipId(alpha.id, founder);
  await inviteAndAccept({
    inviterProfileId: founder,
    inviteeProfileId: member,
    workspaceId: alpha.id,
    roleKey: 'MEMBER'
  });
  const memberId = membershipId(alpha.id, member);

  const before = currentSeq();
  await asProfile(founder, () =>
    updateWorkspaceMemberRole(alpha.id, memberId, { roleKey: ' manager ' })
  );
  assert.deepEqual(changesAfter(before), [
    change({
      entityType: 'role_assignment',
      entityId: memberId,
      operation: 'update',
      workspaceId: alpha.id,
      changedFields: ['role_key'],
      actor: founderMember
    })
  ]);
  assert.deepEqual(roleRows(alpha.id, memberId), [
    { roleKey: 'MEMBER', assignedBy: founderMember, deleted: true },
    { roleKey: 'MANAGER', assignedBy: founderMember, deleted: false }
  ]);

  // Setting the role it already holds alone is a no-op.
  const beforeRepeat = currentSeq();
  await asProfile(founder, () =>
    updateWorkspaceMemberRole(alpha.id, memberId, { roleKey: 'MANAGER' })
  );
  assert.deepEqual(changesAfter(beforeRepeat), []);
  assert.equal(roleRows(alpha.id, memberId).length, 2);

  await assert.rejects(
    asProfile(founder, () => updateWorkspaceMemberRole(alpha.id, memberId, { roleKey: 'owner' })),
    (error: unknown) => {
      assert.equal((error as { status?: number }).status, 400);
      assert.equal((error as Error).message, 'Unknown role: OWNER');
      return true;
    }
  );
  await assert.rejects(
    asProfile(founder, () =>
      inviteWorkspaceMember(alpha.id, { email: 'nobody@overlord.local', roleKey: 'guest' })
    ),
    (error: unknown) => {
      assert.equal((error as { status?: number }).status, 400);
      assert.equal((error as Error).message, 'Unknown role: GUEST');
      return true;
    }
  );
});

test('a membership with no role is repaired to a self-assigned ADMIN on resolution, without a change row', async () => {
  const founder = insertProfile();
  const legacy = insertProfile();
  const alpha = await onboard(founder, 'legacy-repair');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspace_users
       (id, workspace_id, profile_id, member_key, status, metadata_json,
        created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, 'active', '{}', ?, ?, 1)`
  ).run('legacy-membership', alpha.id, legacy, `auth:${legacy}`, now, now);

  const before = currentSeq();
  const resolved = await ensureWorkspaceUser(legacy, alpha.id);
  assert.equal(resolved?.workspaceUserId, 'legacy-membership');
  assert.deepEqual(changesAfter(before), []);
  assert.deepEqual(roleRows(alpha.id, 'legacy-membership'), [
    { roleKey: 'ADMIN', assignedBy: 'legacy-membership', deleted: false }
  ]);

  // Resolution never re-grants once any role exists.
  await ensureWorkspaceUser(legacy, alpha.id);
  assert.equal(roleRows(alpha.id, 'legacy-membership').length, 1);
});

test('creation paths keep their validation order and statuses for invalid input', async () => {
  const founder = insertProfile();
  const alpha = await onboard(founder, 'validation');
  const rejects = (fn: () => Promise<unknown>, status: number, message: string) =>
    assert.rejects(fn, (error: { status?: number; message?: string }) => {
      assert.equal(error.status, status);
      assert.equal(error.message, message);
      return true;
    });

  // Onboarding checks the existing membership before it validates any name.
  await rejects(
    () => asProfile(founder, () => createOrganizationOnboarding({ organizationName: '  ' })),
    409,
    'Onboarding is only available before your first workspace membership'
  );
  const fresh = insertProfile();
  await rejects(
    () => asProfile(fresh, () => createOrganizationOnboarding({ organizationName: '  ' })),
    400,
    'Organization name is required'
  );

  // createWorkspace rejects a blank organizationId and a blank name.
  await rejects(
    () =>
      asProfile(founder, () =>
        createWorkspace({ organizationId: alpha.organizationId, name: ' ' })
      ),
    400,
    'Workspace name is required'
  );
  await rejects(
    () => asProfile(founder, () => createWorkspace({ organizationId: ' ', name: 'Beta' })),
    400,
    'organizationId is required'
  );
});
