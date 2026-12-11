import {
  bindBool,
  createPostgresSessionClient,
  createSqliteClient,
  type DatabaseClient,
  migratePostgres,
  openInMemoryDatabase
} from '@overlord/database';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { createServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { findPrimaryProjectResource } from './projects.js';
import { seedServiceOperator } from './test-helpers.js';
import {
  assignNewProjectResourceIdentity,
  bindVerifiedProviderRepository,
  ensureProjectResourceWorkspaceResource,
  githubRepositoryFullNameFromUrl,
  linkProjectResourceToWorkspaceResource,
  listWorkspaceResourceProjectLinks
} from './workspace-resources.js';

/**
 * Workspace resource identity (coo:1478) on both adapters: Postgres runs when
 * `TEST_DATABASE_URL` is set (`yarn test:conformance`), SQLite always.
 */

const WS_A = 'local-workspace';
const WS_B = 'other-workspace';
const ISO = (): string => new Date().toISOString();

type Handle = { client: DatabaseClient; teardown: () => Promise<void> };
type Factory = { label: string; create: () => Promise<Handle> };

async function seedWorkspaces(client: DatabaseClient): Promise<void> {
  await seedServiceOperator({ db: client, workspaceId: WS_A });
  await seedServiceOperator({
    db: client,
    workspaceId: WS_B,
    profileId: 'other-user',
    workspaceUserId: 'other-workspace-user'
  });
}

const factories: Factory[] = [
  {
    label: 'sqlite',
    create: async () => {
      const client = createSqliteClient(openInMemoryDatabase());
      await seedWorkspaces(client);
      return { client, teardown: () => client.close() };
    }
  }
];
const connectionString = process.env.TEST_DATABASE_URL?.trim();
if (connectionString) {
  factories.push({
    label: 'postgres',
    create: async () => {
      const pg = await import('pg');
      const Pool = (pg.default ?? pg).Pool;
      const schema = `ovld_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const scoped = new Pool({ connectionString });
      const session = await scoped.connect();
      await session.query(`SET search_path TO ${schema}`);
      const client = createPostgresSessionClient(session);
      await migratePostgres(client);
      await seedWorkspaces(client);
      return {
        client,
        teardown: async () => {
          session.release();
          await scoped.end();
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        }
      };
    }
  });
}

async function insertProject(client: DatabaseClient, workspaceId: string): Promise<string> {
  const id = `proj_${randomUUID()}`;
  const now = ISO();
  await client.run(
    `INSERT INTO projects (id, workspace_id, slug, name, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    [id, workspaceId, `slug-${id}`, 'Project', now, now]
  );
  return id;
}

async function insertTarget(client: DatabaseClient, workspaceId: string): Promise<string> {
  const deviceId = `dev_${randomUUID()}`;
  const targetId = `tgt_${randomUUID()}`;
  const now = ISO();
  await client.run(
    `INSERT INTO devices
       (id, workspace_id, fingerprint, label, platform, status, metadata_json, created_at, updated_at, revision)
     VALUES (?, ?, ?, 'Device', 'darwin', 'active', '{}', ?, ?, 1)`,
    [deviceId, workspaceId, `fp-${deviceId}`, now, now]
  );
  await client.run(
    `INSERT INTO execution_targets
       (id, workspace_id, device_id, type, label, status, created_at, updated_at)
     VALUES (?, ?, ?, 'local', 'Target', 'active', ?, ?)`,
    [targetId, workspaceId, deviceId, now, now]
  );
  return targetId;
}

type SourceInput = { targetId: string; path: string } | { url: string };

/** Insert a resource the way the REST and service writers do, identity included. */
async function insertResource(
  client: DatabaseClient,
  {
    workspaceId,
    projectId,
    key,
    label = key,
    isPrimary = true,
    sources,
    assignIdentity = true
  }: {
    workspaceId: string;
    projectId: string;
    key: string;
    label?: string;
    isPrimary?: boolean;
    sources: SourceInput[];
    assignIdentity?: boolean;
  }
): Promise<string> {
  const id = randomUUID();
  const now = ISO();
  await client.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'read_write', 'active', ?, ?)`,
    [id, workspaceId, projectId, key, label, bindBool(client.dialect, isPrimary), now, now]
  );
  for (const source of sources) {
    const isLocal = 'path' in source;
    await client.run(
      `INSERT INTO project_resource_sources
         (id, workspace_id, project_id, resource_id, execution_target_id, source_kind,
          descriptor_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        workspaceId,
        projectId,
        id,
        isLocal ? source.targetId : null,
        isLocal ? 'local_checkout' : 'git',
        JSON.stringify(isLocal ? { path: source.path } : { url: source.url }),
        now,
        now
      ]
    );
  }
  if (assignIdentity) {
    await assignNewProjectResourceIdentity(client, { workspaceId, projectResourceId: id, now });
  }
  return id;
}

async function identityOf(client: DatabaseClient, resourceId: string): Promise<string | null> {
  const row = await client.get<{ workspace_resource_id: string | null }>(
    `SELECT workspace_resource_id FROM project_resources WHERE id = ?`,
    [resourceId]
  );
  return row?.workspace_resource_id ?? null;
}

async function isRetired(client: DatabaseClient, workspaceResourceId: string): Promise<boolean> {
  const row = await client.get<{ deleted_at: unknown }>(
    `SELECT deleted_at FROM workspace_resources WHERE id = ?`,
    [workspaceResourceId]
  );
  return row?.deleted_at !== null && row?.deleted_at !== undefined;
}

async function rejectsWithCode(promise: Promise<unknown>, code: string, status: number) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ServiceError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}

for (const factory of factories) {
  describe(`workspace resource identity [${factory.label}]`, () => {
    it('gives every new resource its own identity, never matching labels, keys or paths', async () => {
      const { client, teardown } = await factory.create();
      try {
        const target = await insertTarget(client, WS_A);
        const sameShape = { key: 'overlord', label: 'Overlord' };
        const first = await insertResource(client, {
          workspaceId: WS_A,
          projectId: await insertProject(client, WS_A),
          ...sameShape,
          sources: [{ targetId: target, path: '/work/overlord' }]
        });
        const second = await insertResource(client, {
          workspaceId: WS_A,
          projectId: await insertProject(client, WS_A),
          ...sameShape,
          sources: [{ targetId: target, path: '/work/overlord' }]
        });
        const firstIdentity = await identityOf(client, first);
        const secondIdentity = await identityOf(client, second);
        assert.ok(firstIdentity && secondIdentity);
        assert.notEqual(firstIdentity, secondIdentity);
      } finally {
        await teardown();
      }
    });

    it('shares one identity across linked projects on different targets and keeps keys, sources and resolution', async () => {
      const { client, teardown } = await factory.create();
      try {
        const laptop = await insertTarget(client, WS_A);
        const server = await insertTarget(client, WS_A);
        const projectA = await insertProject(client, WS_A);
        const projectB = await insertProject(client, WS_A);
        // One resource checked out on two targets is still one identity.
        const resourceA = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectA,
          key: 'app',
          sources: [
            { targetId: laptop, path: '/laptop/app' },
            { targetId: server, path: '/srv/app' }
          ]
        });
        const resourceB = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectB,
          key: 'mobile-backend',
          sources: [{ targetId: server, path: '/srv/other-checkout' }]
        });
        const shared = (await identityOf(client, resourceA))!;
        const leaving = (await identityOf(client, resourceB))!;
        const before = await client.get<{ revision: number }>(
          `SELECT revision FROM project_resources WHERE id = ?`,
          [resourceB]
        );

        const result = await linkProjectResourceToWorkspaceResource(client, {
          workspaceId: WS_A,
          projectResourceId: resourceB,
          workspaceResourceId: shared
        });
        assert.deepEqual(result, {
          workspaceResourceId: shared,
          previousWorkspaceResourceId: leaving,
          changed: true
        });
        assert.equal(await identityOf(client, resourceB), shared);
        assert.equal(await isRetired(client, leaving), true, 'the unlinked identity is retired');

        const row = await client.get<{ resource_key: string; revision: number }>(
          `SELECT resource_key, revision FROM project_resources WHERE id = ?`,
          [resourceB]
        );
        assert.equal(row?.resource_key, 'mobile-backend', 'project key preserved');
        assert.equal(Number(row?.revision), Number(before?.revision) + 1);
        const links = await listWorkspaceResourceProjectLinks(client, {
          workspaceId: WS_A,
          workspaceResourceId: shared
        });
        assert.deepEqual(
          links.map(link => link.projectId).sort(),
          [projectA, projectB].sort(),
          'both projects reach the shared identity'
        );

        // Target resolution reads each project's own sources, unchanged.
        const ctx = await createServiceContext({ db: client, source: 'cli' });
        const onLaptop = await findPrimaryProjectResource({
          ctx,
          projectId: projectA,
          executionTargetId: laptop
        });
        const onServer = await findPrimaryProjectResource({
          ctx,
          projectId: projectA,
          executionTargetId: server
        });
        const projectBOnServer = await findPrimaryProjectResource({
          ctx,
          projectId: projectB,
          executionTargetId: server
        });
        assert.equal(onLaptop?.path, '/laptop/app');
        assert.equal(onServer?.path, '/srv/app');
        assert.equal(projectBOnServer?.path, '/srv/other-checkout');
        assert.equal(projectBOnServer?.resourceKey, 'mobile-backend');

        // Relinking to the current identity changes nothing.
        const again = await linkProjectResourceToWorkspaceResource(client, {
          workspaceId: WS_A,
          projectResourceId: resourceB,
          workspaceResourceId: shared
        });
        assert.equal(again.changed, false);
      } finally {
        await teardown();
      }
    });

    it('links one resource per project to an identity', async () => {
      const { client, teardown } = await factory.create();
      try {
        const target = await insertTarget(client, WS_A);
        const projectId = await insertProject(client, WS_A);
        const primary = await insertResource(client, {
          workspaceId: WS_A,
          projectId,
          key: 'app',
          sources: [{ targetId: target, path: '/app' }]
        });
        const docs = await insertResource(client, {
          workspaceId: WS_A,
          projectId,
          key: 'docs',
          isPrimary: false,
          sources: [{ targetId: target, path: '/docs' }]
        });
        await rejectsWithCode(
          linkProjectResourceToWorkspaceResource(client, {
            workspaceId: WS_A,
            projectResourceId: docs,
            workspaceResourceId: (await identityOf(client, primary))!
          }),
          'workspace_resource_already_linked',
          409
        );
      } finally {
        await teardown();
      }
    });

    it('isolates identities by workspace', async () => {
      const { client, teardown } = await factory.create();
      try {
        const targetA = await insertTarget(client, WS_A);
        const targetB = await insertTarget(client, WS_B);
        const resourceA = await insertResource(client, {
          workspaceId: WS_A,
          projectId: await insertProject(client, WS_A),
          key: 'app',
          sources: [{ targetId: targetA, path: '/app' }]
        });
        const resourceB = await insertResource(client, {
          workspaceId: WS_B,
          projectId: await insertProject(client, WS_B),
          key: 'app',
          sources: [{ targetId: targetB, path: '/app' }]
        });
        const foreign = (await identityOf(client, resourceB))!;

        await rejectsWithCode(
          linkProjectResourceToWorkspaceResource(client, {
            workspaceId: WS_A,
            projectResourceId: resourceA,
            workspaceResourceId: foreign
          }),
          'workspace_resource_not_found',
          404
        );
        // Naming the foreign workspace does not reach a resource of this one.
        await rejectsWithCode(
          linkProjectResourceToWorkspaceResource(client, {
            workspaceId: WS_B,
            projectResourceId: resourceA,
            workspaceResourceId: foreign
          }),
          'project_resource_not_found',
          404
        );
        assert.deepEqual(
          await listWorkspaceResourceProjectLinks(client, {
            workspaceId: WS_A,
            workspaceResourceId: foreign
          }),
          []
        );
        // The schema itself refuses a cross-workspace link.
        await assert.rejects(
          client.run(`UPDATE project_resources SET workspace_resource_id = ? WHERE id = ?`, [
            foreign,
            resourceA
          ])
        );
        // A verified repository in another workspace is a different identity.
        await bindVerifiedProviderRepository(client, {
          workspaceId: WS_B,
          projectResourceId: resourceB,
          repository: { provider: 'github', repositoryId: '1001' }
        });
        const bound = await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceA,
          repository: { provider: 'github', repositoryId: '1001' }
        });
        assert.equal(bound.outcome, 'recorded');
        assert.notEqual(await identityOf(client, resourceA), foreign);
      } finally {
        await teardown();
      }
    });

    it('matches a verified provider repository and refuses to merge different ones', async () => {
      const { client, teardown } = await factory.create();
      try {
        const projectA = await insertProject(client, WS_A);
        const projectB = await insertProject(client, WS_A);
        const projectC = await insertProject(client, WS_A);
        const repoUrl = 'https://github.com/acme/app.git';
        const resourceA = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectA,
          key: 'app',
          sources: [{ url: repoUrl }]
        });
        const resourceB = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectB,
          key: 'upstream',
          sources: [{ url: 'git@github.com:acme/app.git' }]
        });
        const resourceC = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectC,
          key: 'other',
          sources: [{ url: 'https://github.com/acme/other' }]
        });

        const recorded = await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceA,
          repository: { provider: 'github', repositoryId: '42' }
        });
        assert.equal(recorded.outcome, 'recorded');
        const shared = (await identityOf(client, resourceA))!;
        assert.equal(recorded.workspaceResourceId, shared);

        const leaving = (await identityOf(client, resourceB))!;
        const linked = await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceB,
          repository: { provider: 'github', repositoryId: '42' }
        });
        assert.deepEqual(linked, { workspaceResourceId: shared, outcome: 'linked' });
        assert.equal(await isRetired(client, leaving), true);

        const repeat = await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceB,
          repository: { provider: 'github', repositoryId: '42' }
        });
        assert.equal(repeat.outcome, 'unchanged');

        // A different verified repository never merges, explicitly or not.
        await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceC,
          repository: { provider: 'github', repositoryId: '77' }
        });
        await rejectsWithCode(
          linkProjectResourceToWorkspaceResource(client, {
            workspaceId: WS_A,
            projectResourceId: resourceC,
            workspaceResourceId: shared
          }),
          'workspace_resource_repository_mismatch',
          409
        );
        const ignored = await bindVerifiedProviderRepository(client, {
          workspaceId: WS_A,
          projectResourceId: resourceA,
          repository: { provider: 'github', repositoryId: '9999' }
        });
        assert.deepEqual(ignored, { workspaceResourceId: shared, outcome: 'unchanged' });

        // Explicitly linking a verified resource onto an unverified identity
        // carries the repository over once its old identity retires.
        const projectD = await insertProject(client, WS_A);
        const resourceD = await insertResource(client, {
          workspaceId: WS_A,
          projectId: projectD,
          key: 'plain',
          sources: [{ url: 'https://example.com/plain.git' }]
        });
        const plain = (await identityOf(client, resourceD))!;
        const otherIdentity = (await identityOf(client, resourceC))!;
        await linkProjectResourceToWorkspaceResource(client, {
          workspaceId: WS_A,
          projectResourceId: resourceC,
          workspaceResourceId: plain
        });
        assert.equal(await isRetired(client, otherIdentity), true);
        const carried = await client.get<{ provider: string; provider_repository_id: string }>(
          `SELECT provider, provider_repository_id FROM workspace_resources WHERE id = ?`,
          [plain]
        );
        assert.deepEqual({ ...carried }, { provider: 'github', provider_repository_id: '77' });
      } finally {
        await teardown();
      }
    });

    it('assigns an identity lazily to rows written without one', async () => {
      const { client, teardown } = await factory.create();
      try {
        const target = await insertTarget(client, WS_A);
        const resourceId = await insertResource(client, {
          workspaceId: WS_A,
          projectId: await insertProject(client, WS_A),
          key: 'legacy',
          sources: [{ targetId: target, path: '/legacy' }],
          assignIdentity: false
        });
        assert.equal(await identityOf(client, resourceId), null);
        const before = await client.get<{ revision: number }>(
          `SELECT revision FROM project_resources WHERE id = ?`,
          [resourceId]
        );
        const assigned = await ensureProjectResourceWorkspaceResource(client, {
          workspaceId: WS_A,
          projectResourceId: resourceId
        });
        assert.equal(await identityOf(client, resourceId), assigned);
        assert.equal(
          await ensureProjectResourceWorkspaceResource(client, {
            workspaceId: WS_A,
            projectResourceId: resourceId
          }),
          assigned,
          'idempotent'
        );
        const after = await client.get<{ revision: number }>(
          `SELECT revision FROM project_resources WHERE id = ?`,
          [resourceId]
        );
        assert.equal(Number(after?.revision), Number(before?.revision), 'bookkeeping only');
      } finally {
        await teardown();
      }
    });
  });
}

describe('githubRepositoryFullNameFromUrl', () => {
  it('reads GitHub HTTPS and SSH URLs and nothing else', () => {
    assert.equal(githubRepositoryFullNameFromUrl('https://github.com/Acme/App.git'), 'acme/app');
    assert.equal(githubRepositoryFullNameFromUrl('https://github.com/acme/app'), 'acme/app');
    assert.equal(
      githubRepositoryFullNameFromUrl('https://x-access-token@github.com/acme/app.git'),
      'acme/app'
    );
    assert.equal(githubRepositoryFullNameFromUrl('git@github.com:acme/app.git'), 'acme/app');
    assert.equal(githubRepositoryFullNameFromUrl('ssh://git@github.com/acme/app'), 'acme/app');
    assert.equal(githubRepositoryFullNameFromUrl('https://gitlab.com/acme/app.git'), null);
    assert.equal(githubRepositoryFullNameFromUrl('https://github.com/acme'), null);
    assert.equal(githubRepositoryFullNameFromUrl('/work/acme/app'), null);
  });
});
