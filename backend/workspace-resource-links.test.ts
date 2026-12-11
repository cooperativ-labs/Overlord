import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

import { listenForTest, type TestServer } from './http/test-app-fixture.ts';
import { createIntegrationTestDb } from './test-helpers.ts';

/**
 * Workspace resource identity on the REST surface (coo:1478): every project
 * resource reports its `workspaceResourceId`; sharing one across projects is an
 * explicit link (create or update) or a verified GitHub repository match, and
 * an explicit link may only join an identity the caller can already read.
 */

process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4327';

const harness = await createIntegrationTestDb('overlord-workspace-resource-links-');
const { db, tempDir } = harness;
const dbModule = await import('./db.ts');
const {
  createProject,
  createProjectResource,
  createUserToken,
  listProjectResources,
  updateProjectResource
} = await import('./repository.ts');
const { app } = await import('./app.ts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let server: TestServer;
let secret = '';

before(async () => {
  secret = (await createUserToken({ label: 'workspace-resource-links' })).secret;
  server = await listenForTest(app);
});

after(async () => {
  await server.close();
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function rejectsWith(promise: Promise<unknown>, status: number, code?: string) {
  await assert.rejects(promise, (error: unknown) => {
    const failure = error as { status?: number; code?: string };
    assert.equal(failure.status, status, String(error));
    if (code) assert.equal(failure.code, code);
    return true;
  });
}

function call(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${server.baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

function linkGitHub(projectId: string, repoId: string, fullName: string) {
  const stamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO ext_github_project_links
       (id, workspace_id, project_id, github_repo_id, full_name, default_branch, metadata_json,
        created_at, updated_at, revision)
     SELECT ?, workspace_id, id, ?, ?, 'main', '{}', ?, ?, 1 FROM projects WHERE id = ?`
  ).run(crypto.randomUUID(), repoId, fullName, stamp, stamp, projectId);
}

describe('workspace resource links over REST', () => {
  it('gives new resources distinct identities and shares one only through an explicit link', async () => {
    const projectA = await createProject({ name: 'Identity A' });
    const projectB = await createProject({ name: 'Identity B' });
    const resourceA = await createProjectResource(projectA.id, {
      sourceUrl: 'https://example.com/acme/app.git',
      resourceKey: 'app'
    });
    const resourceB = await createProjectResource(projectB.id, {
      sourceUrl: 'https://example.com/acme/app.git',
      resourceKey: 'app'
    });
    assert.match(String(resourceA.workspaceResourceId), UUID);
    assert.notEqual(
      resourceA.workspaceResourceId,
      resourceB.workspaceResourceId,
      'same URL and key do not merge'
    );

    const relinked = await updateProjectResource(projectB.id, resourceB.id, {
      workspaceResourceId: resourceA.workspaceResourceId
    });
    assert.equal(relinked.workspaceResourceId, resourceA.workspaceResourceId);
    assert.equal(relinked.resourceKey, 'app');
    assert.equal(relinked.revision, resourceB.revision + 1);
    assert.deepEqual(
      relinked.sources.map(source => source.descriptor),
      resourceB.sources.map(source => source.descriptor),
      'sources unchanged'
    );
    const listed = await listProjectResources(projectB.id);
    assert.equal(listed[0]?.workspaceResourceId, resourceA.workspaceResourceId);

    // A third project joins on create, under its own key.
    const projectC = await createProject({ name: 'Identity C' });
    const resourceC = await createProjectResource(projectC.id, {
      sourceUrl: 'https://example.com/acme/app.git',
      resourceKey: 'upstream',
      workspaceResourceId: resourceA.workspaceResourceId
    });
    assert.equal(resourceC.workspaceResourceId, resourceA.workspaceResourceId);
    assert.equal(resourceC.resourceKey, 'upstream');

    // One resource per project per identity.
    await rejectsWith(
      createProjectResource(projectA.id, {
        sourceUrl: 'https://example.com/acme/docs.git',
        resourceKey: 'docs',
        isPrimary: false,
        workspaceResourceId: resourceA.workspaceResourceId
      }),
      409,
      'workspace_resource_already_linked'
    );
    await rejectsWith(
      updateProjectResource(projectC.id, resourceC.id, {
        workspaceResourceId: crypto.randomUUID()
      }),
      404,
      'workspace_resource_not_found'
    );
  });

  it('refuses to link an identity whose projects the token cannot read', async () => {
    const owner = await createProject({ name: 'Private owner' });
    const ownerResource = await createProjectResource(owner.id, {
      sourceUrl: 'https://example.com/acme/private.git'
    });
    const scoped = await createProject({ name: 'Scoped caller' });

    await dbModule.withRequestContextAsync(async () => {
      dbModule.setActiveTokenAuth({
        workspaceUserId: dbModule.getActorWorkspaceUserId(),
        tokenId: 'workspace-resource-scoped-token',
        scopeGrants: ['project:read', 'project:update'],
        projectIds: [scoped.id]
      });
      await rejectsWith(
        createProjectResource(scoped.id, {
          sourceUrl: 'https://example.com/acme/private.git',
          workspaceResourceId: ownerResource.workspaceResourceId
        }),
        404,
        'workspace_resource_not_found'
      );
    });
    // Nothing was written by the refused request.
    assert.deepEqual(await listProjectResources(scoped.id), []);

    await dbModule.withRequestContextAsync(async () => {
      dbModule.setActiveTokenAuth({
        workspaceUserId: dbModule.getActorWorkspaceUserId(),
        tokenId: 'workspace-resource-both-token',
        scopeGrants: ['project:read', 'project:update'],
        projectIds: [scoped.id, owner.id]
      });
      const joined = await createProjectResource(scoped.id, {
        sourceUrl: 'https://example.com/acme/private.git',
        workspaceResourceId: ownerResource.workspaceResourceId
      });
      assert.equal(joined.workspaceResourceId, ownerResource.workspaceResourceId);
    });
  });

  it('matches resources whose git source is a verified GitHub repository', async () => {
    const first = await createProject({ name: 'GitHub first' });
    const second = await createProject({ name: 'GitHub second' });
    const unrelated = await createProject({ name: 'GitHub unrelated' });
    linkGitHub(first.id, '555', 'acme/shared');
    linkGitHub(second.id, '555', 'acme/shared');
    linkGitHub(unrelated.id, '556', 'acme/other');

    const a = await createProjectResource(first.id, {
      sourceUrl: 'https://github.com/acme/shared.git'
    });
    const b = await createProjectResource(second.id, {
      sourceUrl: 'git@github.com:Acme/Shared.git',
      resourceKey: 'shared-upstream'
    });
    // The link names a different repository than this source: no match.
    const c = await createProjectResource(unrelated.id, {
      sourceUrl: 'https://github.com/acme/shared.git'
    });
    assert.equal(b.workspaceResourceId, a.workspaceResourceId);
    assert.equal(b.resourceKey, 'shared-upstream');
    assert.notEqual(c.workspaceResourceId, a.workspaceResourceId);

    const identity = db
      .prepare(`SELECT provider, provider_repository_id FROM workspace_resources WHERE id = ?`)
      .get(a.workspaceResourceId) as { provider: string; provider_repository_id: string };
    assert.deepEqual({ ...identity }, { provider: 'github', provider_repository_id: '555' });
  });

  it('accepts and reports the identity over HTTP', async () => {
    const left = await createProject({ name: 'HTTP left' });
    const right = await createProject({ name: 'HTTP right' });
    const created = await call('POST', `/api/projects/${left.id}/resources`, {
      sourceUrl: 'https://example.com/acme/http.git'
    });
    assert.equal(created.status, 200);
    const leftResource = (await created.json()) as { workspaceResourceId: string };
    assert.match(leftResource.workspaceResourceId, UUID);

    const joined = await call('POST', `/api/projects/${right.id}/resources`, {
      sourceUrl: 'https://example.com/acme/http.git',
      workspaceResourceId: leftResource.workspaceResourceId
    });
    assert.equal(joined.status, 200);
    const rightResource = (await joined.json()) as { id: string; workspaceResourceId: string };
    assert.equal(rightResource.workspaceResourceId, leftResource.workspaceResourceId);

    const unchanged = await call(
      'PATCH',
      `/api/projects/${right.id}/resources/${rightResource.id}`,
      {
        workspaceResourceId: null
      }
    );
    assert.equal(unchanged.status, 200);
    assert.equal(
      ((await unchanged.json()) as { workspaceResourceId: string }).workspaceResourceId,
      leftResource.workspaceResourceId
    );

    const missing = await call('PATCH', `/api/projects/${right.id}/resources/${rightResource.id}`, {
      workspaceResourceId: crypto.randomUUID()
    });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, 'workspace_resource_not_found');

    const listed = await call('GET', `/api/projects/${right.id}/resources`);
    assert.equal(listed.status, 200);
    const [first] = (await listed.json()) as Array<{ workspaceResourceId: string }>;
    assert.equal(first?.workspaceResourceId, leftResource.workspaceResourceId);
  });
});
