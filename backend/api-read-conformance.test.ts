import { apiOperations } from '@overlord/contract/api';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

import { listenForTest, type TestServer } from './http/test-app-fixture.ts';

/**
 * Response conformance for the read surface (ADR 0051): every GET operation of the
 * real app is called with a user token against a small fixture (one project, one
 * mission with an objective), and each answer — success or error — must match its
 * operation in contract/api/openapi.yaml with undocumented members refused. Streams,
 * provider-backed extension routes and the sign-in handoffs are left to their own
 * tests.
 */

process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4327';
// Register every route family, as the route inventory does.
process.env.OVERLORD_MCP_ENABLED = 'true';

const { createIntegrationTestDb, DEFAULT_TEST_ORGANIZATION_ID } = await import('./test-helpers.ts');
const { tempDir } = await createIntegrationTestDb('overlord-api-read-conformance-');
const { createMission, createProject, createUserToken } = await import('./repository.ts');
const { app } = await import('./app.ts');
const { checkResponse, mediaTypeOf } = await import('./http/response-conformance.ts');

const SKIPPED = new Set([
  // Sign-in handoffs drive Better Auth and browser redirects.
  'getAuthDesktopGithub',
  'getAuthDesktopCallback',
  'getAuthBrowserCallback',
  'getAuthCallbackGithubRepository',
  // Event streams stay open; their own tests cover them.
  'getRealtime',
  'getChatThreadsByIdEvents'
]);

let server: TestServer;
let baseUrl = '';
let secret = '';
const ids: Record<string, string> = {};

before(async () => {
  secret = (await createUserToken({ label: 'read-conformance' })).secret;
  const project = await createProject({ name: 'Read Conformance' });
  const mission = await createMission({
    projectId: project.id,
    title: 'Conformance mission',
    firstObjective: 'Check every read'
  });
  ids.projects = project.id;
  ids.missions = mission.id;
  ids.objectives = mission.objectives[0]?.id ?? 'unknown-objective';
  ids.workspaces = project.workspaceId;
  ids.organizations = DEFAULT_TEST_ORGANIZATION_ID;
  server = await listenForTest(app);
  baseUrl = server.baseUrl;
});

const QUERY: Record<string, string> = { after: '0', agent: 'codex' };

function concretePath(template: string): string {
  const segments = template.split('/');
  return segments
    .map((segment, index) => {
      if (!segment.startsWith('{')) return segment;
      return encodeURIComponent(ids[segments[index - 1] ?? ''] ?? 'unknown-id');
    })
    .join('/');
}

function query(operation: (typeof apiOperations)[keyof typeof apiOperations]): string {
  const schema = operation.parameters.query as unknown as {
    shape?: Record<string, { _zod: { def: { type: string } } }>;
  } | null;
  const params = new URLSearchParams();
  for (const [name, member] of Object.entries(schema?.shape ?? {})) {
    if (member._zod.def.type === 'optional') continue;
    params.set(name, name === 'workspaceId' ? (ids.workspaces ?? '') : (QUERY[name] ?? 'x'));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

describe('read surface conformance', () => {
  it('loads the workspace catalog and launch settings from the Local backend', async () => {
    const headers = { authorization: `Bearer ${secret}` };
    const workspaces = await fetch(`${baseUrl}/api/workspaces`, { headers });
    assert.equal(workspaces.status, 200);
    const memberships = (await workspaces.json()) as Array<{ id: string }>;
    assert.ok(memberships.some(workspace => workspace.id === ids.workspaces));

    for (const resource of ['agent-catalog', 'launch-settings']) {
      const response = await fetch(`${baseUrl}/api/workspaces/${ids.workspaces}/${resource}`, {
        headers
      });
      assert.equal(response.status, 200, resource);
      await response.json();
    }
  });

  it('answers every GET operation as the description declares', async () => {
    const problems: string[] = [];
    let checked = 0;
    for (const operation of Object.values(apiOperations)) {
      if (operation.method !== 'GET' || SKIPPED.has(operation.operationId)) continue;
      if (operation.extension !== null) continue;
      const response = await fetch(`${baseUrl}${concretePath(operation.path)}${query(operation)}`, {
        headers: { authorization: `Bearer ${secret}` },
        redirect: 'manual'
      });
      const contentType = mediaTypeOf(response.headers.get('content-type'));
      const body = contentType === 'text/event-stream' ? null : await response.text();
      checked += 1;
      for (const problem of checkResponse(operation, response.status, contentType, body)) {
        problems.push(`${operation.operationId} ${response.status}: ${problem}`);
      }
    }
    assert.ok(checked > 70, `only ${checked} operations checked`);
    assert.deepEqual(problems, []);
  });
});

after(async () => {
  await server.close();
  rmSync(tempDir, { recursive: true, force: true });
});
