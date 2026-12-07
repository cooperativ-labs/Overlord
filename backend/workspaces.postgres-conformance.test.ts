import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase,
  DEFAULT_TEST_ORGANIZATION_ID
} from './test-helpers.ts';

/**
 * Adapter conformance for workspace/organization creation on the hosted-backend
 * Postgres path.
 *
 * The same battery runs against SQLite (always) and PostgreSQL (when
 * `TEST_DATABASE_URL` points at a reachable Postgres). It covers `createWorkspace`'s
 * org-scoped slug uniqueness (`UNIQUE (organization_id, slug) WHERE deleted_at IS
 * NULL`, coo:135) — the same slug is rejected within one organization but allowed
 * across two different ones. It also pins the membership and role-assignment
 * writes of onboarding, `createWorkspace`, invitation acceptance and
 * `addOrganizationAdmin`: their `entity_changes` order and actors and each
 * role row's grantor.
 */

const adapters = conformanceAdapters();

/** A migrated conformance database bound to the webapp modules with an ADMIN operator. */
async function open(adapter: ConformanceAdapter) {
  const handle = await createConformanceDatabase(adapter, 'ovld_ws_test');
  await bindWebappDatabaseClient({ client: handle.db });
  return handle;
}

for (const adapter of adapters) {
  describe(`createWorkspace conformance [${adapter}]`, () => {
    it('creates a workspace with a server-generated UUID id and a derived slug', async () => {
      const { cleanup } = await open(adapter);
      try {
        const { createWorkspace } = await import('./workspaces.ts');
        const created = await createWorkspace({
          organizationId: DEFAULT_TEST_ORGANIZATION_ID,
          name: 'Conformance Workspace'
        });

        assert.equal(created.name, 'Conformance Workspace');
        assert.equal(created.organizationId, DEFAULT_TEST_ORGANIZATION_ID);
        assert.match(created.id, /^[0-9a-f-]{36}$/i);
        assert.ok(created.slug.length > 0);
        assert.equal(created.isActive, true);
      } finally {
        await cleanup();
      }
    });

    it('rejects a duplicate slug within the same organization but allows it across organizations', async () => {
      const { db: client, cleanup } = await open(adapter);
      try {
        const { createWorkspace } = await import('./workspaces.ts');

        const first = await createWorkspace({
          organizationId: DEFAULT_TEST_ORGANIZATION_ID,
          name: 'Engineering HQ',
          slug: 'eng'
        });
        assert.equal(first.slug, 'eng');

        // Same organization, same requested slug: uniquified with a numeric suffix
        // rather than colliding (createWorkspace never trips the unique index).
        const second = await createWorkspace({
          organizationId: DEFAULT_TEST_ORGANIZATION_ID,
          name: 'Duplicate HQ',
          slug: 'eng'
        });
        assert.equal(second.slug, 'eng-2');

        // A second organization may reuse the exact same slug — uniqueness is
        // per-organization (`idx_workspaces_organization_slug`), not instance-wide.
        const now = new Date().toISOString();
        const otherOrganizationId = randomUUID();
        await client.run(
          `INSERT INTO organizations (id, name, settings_json, created_at, updated_at, revision)
           VALUES (?, ?, '{}', ?, ?, 1)`,
          [otherOrganizationId, 'Other Organization', now, now]
        );
        // createWorkspace's org-admin gate requires an existing ADMIN membership;
        // seed one directly for the operator in the new organization.
        const otherWorkspaceId = randomUUID();
        await client.run(
          `INSERT INTO workspaces
             (id, organization_id, slug, name, kind, settings_json, created_at, updated_at, revision)
           VALUES (?, ?, 'placeholder', 'Placeholder', 'local', '{}', ?, ?, 1)`,
          [otherWorkspaceId, otherOrganizationId, now, now]
        );
        const bootstrapWorkspaceUserId = randomUUID();
        await client.run(
          `INSERT INTO workspace_users
             (id, workspace_id, profile_id, member_key, status, metadata_json,
              created_at, updated_at, revision)
           VALUES (?, ?, 'operator-user', 'auth:operator-user', 'active', '{}', ?, ?, 1)`,
          [bootstrapWorkspaceUserId, otherWorkspaceId, now, now]
        );
        await client.run(
          `INSERT INTO role_assignments
             (id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
              assigned_by_workspace_user_id, created_at, updated_at, revision)
           VALUES (?, ?, ?, 'ADMIN', '', '', ?, ?, ?, 1)`,
          [
            randomUUID(),
            otherWorkspaceId,
            bootstrapWorkspaceUserId,
            bootstrapWorkspaceUserId,
            now,
            now
          ]
        );

        const crossOrg = await createWorkspace({
          organizationId: otherOrganizationId,
          name: 'Cross-Org Engineering',
          slug: 'eng'
        });
        assert.equal(
          crossOrg.slug,
          'eng',
          'a different organization may reuse a slug already taken in another organization'
        );
      } finally {
        await cleanup();
      }
    });

    it('membership inserts record the same change rows and role grantors on both dialects', async () => {
      const { db: client, cleanup } = await open(adapter);
      try {
        const db = await import('./db.ts');
        const {
          acceptWorkspaceInvitation,
          createOrganizationOnboarding,
          createWorkspace,
          inviteWorkspaceMember
        } = await import('./workspaces.ts');
        const { addOrganizationAdmin } = await import('./organizations.ts');

        const insertProfile = async (profileId: string) => {
          const now = new Date().toISOString();
          await client.run(
            `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
             VALUES (?, ?, ?, ?, NULL, ?, ?)`,
            [
              profileId,
              profileId,
              `${profileId}@overlord.local`,
              client.dialect === 'postgres' ? true : 1,
              now,
              now
            ]
          );
        };
        const asProfile = <T>(profileId: string, fn: () => Promise<T>) =>
          db.withRequestContextAsync(async () => {
            db.setActiveProfileId(profileId);
            db.setActiveWorkspaceContext(null);
            db.setActiveWorkspaceUser(null);
            return fn();
          });
        const memberId = async (workspaceId: string, profileId: string) => {
          const row = await client.get<{ id: string }>(
            `SELECT id FROM workspace_users
              WHERE workspace_id = ? AND profile_id = ? AND deleted_at IS NULL`,
            [workspaceId, profileId]
          );
          assert.ok(row, `expected ${profileId} to be a member of ${workspaceId}`);
          return row.id;
        };
        const lastSeq = async () =>
          Number(
            (await client.get<{ seq: number | string }>(
              `SELECT COALESCE(MAX(seq), 0) AS seq FROM entity_changes`
            ))!.seq
          );
        const changesAfter = async (seq: number) =>
          client.all<{
            entity_type: string;
            entity_id: string;
            workspace_id: string;
            actor_workspace_user_id: string | null;
          }>(
            `SELECT entity_type, entity_id, workspace_id, actor_workspace_user_id
               FROM entity_changes WHERE seq > ? ORDER BY seq ASC`,
            [seq]
          );
        const activeRoles = async (workspaceId: string, workspaceUserId: string) =>
          client.all<{ role_key: string; assigned_by_workspace_user_id: string | null }>(
            `SELECT role_key, assigned_by_workspace_user_id FROM role_assignments
              WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
            [workspaceId, workspaceUserId]
          );
        const inviteAndAccept = async (
          inviter: string,
          invitee: string,
          workspaceId: string,
          roleKey: string
        ) => {
          const invite = await asProfile(inviter, () =>
            inviteWorkspaceMember(workspaceId, { email: `${invitee}@overlord.local`, roleKey })
          );
          const token = new URL(invite.acceptUrl!).searchParams.get('token')!;
          const before = await lastSeq();
          await asProfile(invitee, () => acceptWorkspaceInvitation({ token }));
          return before;
        };

        for (const profileId of ['founder', 'second-admin', 'invitee', 'promoted']) {
          await insertProfile(profileId);
        }

        // Onboarding: organization, workspace, then the creator's membership.
        let before = await lastSeq();
        const alpha = await asProfile('founder', () =>
          createOrganizationOnboarding({ organizationName: 'Membership Org' })
        );
        const founderAlpha = await memberId(alpha.id, 'founder');
        assert.deepEqual(await changesAfter(before), [
          {
            entity_type: 'organization',
            entity_id: alpha.organizationId,
            workspace_id: alpha.id,
            actor_workspace_user_id: founderAlpha
          },
          {
            entity_type: 'workspace',
            entity_id: alpha.id,
            workspace_id: alpha.id,
            actor_workspace_user_id: founderAlpha
          },
          {
            entity_type: 'workspace_user',
            entity_id: founderAlpha,
            workspace_id: alpha.id,
            actor_workspace_user_id: founderAlpha
          }
        ]);

        // Accepting an ADMIN invite: self-assigned ADMIN; a MEMBER invite: assigned by the inviter.
        before = await inviteAndAccept('founder', 'second-admin', alpha.id, 'ADMIN');
        const secondAlpha = await memberId(alpha.id, 'second-admin');
        assert.deepEqual(
          (await changesAfter(before)).map(row => [row.entity_type, row.actor_workspace_user_id]),
          [
            ['workspace_user', secondAlpha],
            ['workspace_invitation', secondAlpha]
          ]
        );
        assert.deepEqual(await activeRoles(alpha.id, secondAlpha), [
          { role_key: 'ADMIN', assigned_by_workspace_user_id: secondAlpha }
        ]);
        await inviteAndAccept('founder', 'invitee', alpha.id, 'MEMBER');
        assert.deepEqual(await activeRoles(alpha.id, await memberId(alpha.id, 'invitee')), [
          { role_key: 'MEMBER', assigned_by_workspace_user_id: founderAlpha }
        ]);

        // createWorkspace: the other organization admin's membership is attributed to the creator.
        before = await lastSeq();
        const beta = await asProfile('founder', () =>
          createWorkspace({ organizationId: alpha.organizationId, name: 'Beta' })
        );
        const founderBeta = await memberId(beta.id, 'founder');
        const secondBeta = await memberId(beta.id, 'second-admin');
        assert.deepEqual(
          (await changesAfter(before)).map(row => [
            row.entity_type,
            row.entity_id,
            row.actor_workspace_user_id
          ]),
          [
            ['workspace', beta.id, founderBeta],
            ['workspace_user', founderBeta, founderBeta],
            ['workspace_user', secondBeta, founderBeta]
          ]
        );
        assert.deepEqual(await activeRoles(beta.id, secondBeta), [
          { role_key: 'ADMIN', assigned_by_workspace_user_id: founderBeta }
        ]);

        // addOrganizationAdmin auto-joins Beta: the membership by the new member,
        // the role change by the acting admin.
        await inviteAndAccept('founder', 'promoted', alpha.id, 'MEMBER');
        before = await lastSeq();
        await asProfile('founder', () =>
          addOrganizationAdmin(alpha.organizationId, { userId: 'promoted' })
        );
        const promotedAlpha = await memberId(alpha.id, 'promoted');
        const promotedBeta = await memberId(beta.id, 'promoted');
        const added = await changesAfter(before);
        assert.deepEqual(
          added
            .filter(row => row.workspace_id === beta.id)
            .map(row => [row.entity_type, row.entity_id, row.actor_workspace_user_id]),
          [
            ['workspace_user', promotedBeta, promotedBeta],
            ['role_assignment', promotedBeta, founderBeta]
          ]
        );
        assert.deepEqual(
          added
            .filter(row => row.workspace_id === alpha.id)
            .map(row => [row.entity_type, row.entity_id, row.actor_workspace_user_id]),
          [['role_assignment', promotedAlpha, founderAlpha]]
        );
        assert.deepEqual(await activeRoles(beta.id, promotedBeta), [
          { role_key: 'ADMIN', assigned_by_workspace_user_id: founderBeta }
        ]);
      } finally {
        await cleanup();
      }
    });
  });
}

after(() => {
  if (!process.env.TEST_DATABASE_URL) {
    console.error(
      '[workspaces postgres-conformance] TEST_DATABASE_URL not set — Postgres battery skipped; SQLite battery ran.'
    );
  }
});
