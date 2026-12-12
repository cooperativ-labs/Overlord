import type { ObjectiveDto, ProtocolRequestBody } from '@overlord/contract';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';

import { runProtocolCommand } from '../cli/src/commands/protocol.ts';
import type { CliRuntime } from '../cli/src/runtime.ts';

const scratch = process.env.OVERLORD_TMPDIR ?? path.join(import.meta.dirname, '../.overlord/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = mkdtempSync(path.join(scratch, 'ovld-objective-resource-update-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const { db } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'overlord.sqlite')
});
const { createMission, createProject, createProjectResource, getMissionDetail, updateObjective } =
  await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { launchObjective } = await import('./execution/launch.ts');
const { ApiError } = await import('./errors.ts');
const { dispatchMcpRequest } = await import('../mcp/server.ts');

after(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

async function fixture(name: string) {
  const project = await createProject({ name });
  for (const resourceKey of ['primary', 'chat-kit']) {
    const directoryPath = mkdtempSync(path.join(tempDir, resourceKey + '-'));
    await createProjectResource(project.id, {
      resourceKey,
      directoryPath,
      executionTargetId: null,
      isPrimary: resourceKey === 'primary'
    });
  }
  const mission = await createMission({ projectId: project.id, firstObjective: 'Do the work' });
  return { mission, objective: mission.objectives[0]! };
}

async function cliUpdate(t: TestContext, objectiveId: string, ...resource: string[]) {
  const unexpected = async () => {
    throw new Error('Unexpected CLI request');
  };
  const runtime: CliRuntime = {
    backend: {
      baseUrl: 'http://127.0.0.1:4310',
      health: async () => ({ ok: true }),
      get: unexpected,
      getBytes: unexpected,
      async post<T>({ path, body }: { path: string; body?: unknown }) {
        assert.equal(path, '/api/protocol/update-objective');
        return (await runProtocolSubcommand('update-objective', body as ProtocolRequestBody)) as T;
      },
      postRaw: unexpected,
      patch: unexpected,
      delete: unexpected
    }
  };
  const output = t.mock.method(process.stdout, 'write', () => true);
  try {
    await runProtocolCommand({
      runtime,
      subcommand: 'update-objective',
      args: ['--objective-id', objectiveId, '--resource', ...resource]
    });
    return JSON.parse(String(output.mock.calls[0]?.arguments[0])) as ObjectiveDto;
  } finally {
    output.mock.restore();
  }
}

async function mcpUpdate(objectiveId: string, resourceKey: string) {
  const response = await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'overlord_update_objective', arguments: { objectiveId, resourceKey } }
  });
  assert.ok(response?.result);
  return response.result as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
}

function isResourceError(status: number, code: string, message: RegExp) {
  return (error: unknown) =>
    error instanceof ApiError &&
    error.status === status &&
    error.code === code &&
    message.test(error.message);
}

test('CLI changes or clears a draft resource and rejects an unlinked or missing key', async t => {
  const { mission, objective } = await fixture('CLI objective resource');
  const update = (...resource: string[]) => cliUpdate(t, objective.displayId!, ...resource);
  const saved = await update(' chat-kit ');
  assert.equal(saved.resourceKey, 'chat-kit');
  await assert.rejects(
    update('unlinked'),
    isResourceError(409, 'objective_resource_not_linked', /unlinked.*"chat-kit", "primary"/)
  );
  await assert.rejects(update(), isResourceError(400, 'invalid_input', /explicit empty string/));
  assert.equal((await getMissionDetail(mission.id)).objectives[0]?.resourceKey, 'chat-kit');
  assert.equal((await update('')).resourceKey, null);
});

test('hosted MCP accepts a resource-only update and reports the linked keys on refusal', async () => {
  const { mission, objective } = await fixture('MCP objective resource');
  const update = (key: string) => mcpUpdate(objective.displayId!, key);
  const saved = await update('chat-kit');
  assert.ok(!saved.isError, saved.content[0]?.text);
  assert.equal(JSON.parse(saved.content[0]!.text).resourceKey, 'chat-kit');
  const refused = await update('unlinked');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /unlinked.*"chat-kit", "primary"/);
  assert.equal((await getMissionDetail(mission.id)).objectives[0]?.resourceKey, 'chat-kit');
  const cleared = await update('');
  assert.ok(!cleared.isError, cleared.content[0]?.text);
  assert.equal(JSON.parse(cleared.content[0]!.text).resourceKey, null);
});

test('a submitted objective is editable until a request takes its resource', async () => {
  const { objective } = await fixture('Submitted objective resource');
  await updateObjective(objective.id, { state: 'submitted' });
  const update = () =>
    runProtocolSubcommand('update-objective', {
      flags: { '--objective-id': objective.displayId!, '--resource': 'chat-kit' }
    }) as Promise<ObjectiveDto>;
  const saved = await update();
  assert.equal(saved.resourceKey, 'chat-kit');
  const request = await launchObjective(objective.id, { agent: 'codex' });
  const checkout = db
    .prepare('SELECT resolved_working_directory FROM execution_requests WHERE id = ?')
    .pluck()
    .get(request.id);
  assert.match(String(checkout), /chat-kit-/);
  await assert.rejects(
    update(),
    isResourceError(409, 'objective_resource_not_editable', /execution request/)
  );
});

test('agent resource updates reject launched or completed states before writing other fields', async () => {
  const { mission, objective } = await fixture('Started objective resource');
  for (const state of ['launching', 'executing', 'pending_delivery', 'complete'] as const) {
    await updateObjective(objective.id, { state });
    await assert.rejects(
      runProtocolSubcommand('update-objective', {
        flags: {
          '--objective-id': objective.displayId!,
          '--title': 'A failed update',
          '--resource': 'chat-kit'
        }
      }),
      isResourceError(409, 'objective_resource_not_editable', new RegExp(state))
    );
    const current = (await getMissionDetail(mission.id)).objectives[0]!;
    assert.equal(current.resourceKey, null);
    assert.notEqual(current.title, 'A failed update');
  }
  assert.equal(
    (await updateObjective(objective.id, { resourceKey: 'chat-kit' })).resourceKey,
    'chat-kit'
  );
});

test(
  'a concurrent PostgreSQL launch and edit agree on the resource',
  {
    skip: !process.env.TEST_DATABASE_URL
  },
  async t => {
    const { bindWebappDatabaseClient, createConformanceDatabase } =
      await import('./test-helpers.ts');
    const { db: client, cleanup } = await createConformanceDatabase(
      'postgres',
      'objective_resource'
    );
    t.after(cleanup);
    await bindWebappDatabaseClient({ client });
    const { mission, objective } = await fixture('Concurrent launch and resource update');
    await updateObjective(objective.id, { state: 'submitted' });
    const [edit, launch] = await Promise.allSettled([
      runProtocolSubcommand('update-objective', {
        flags: { '--objective-id': objective.displayId!, '--resource': 'chat-kit' }
      }),
      launchObjective(objective.id, { agent: 'codex' })
    ]);
    if (launch.status === 'rejected') throw launch.reason;
    const request = await client.get<{ resolved_working_directory: string }>(
      'SELECT resolved_working_directory FROM execution_requests WHERE id = ?',
      [launch.value.id]
    );
    const saved = (await getMissionDetail(mission.id)).objectives[0]!;
    if (edit.status === 'fulfilled') {
      assert.equal(saved.resourceKey, 'chat-kit');
      assert.match(request!.resolved_working_directory, /chat-kit-/);
    } else {
      assert.ok(
        isResourceError(409, 'objective_resource_not_editable', /execution request/)(edit.reason)
      );
      assert.equal(saved.resourceKey, null);
      assert.match(request!.resolved_working_directory, /primary-/);
    }
  }
);
