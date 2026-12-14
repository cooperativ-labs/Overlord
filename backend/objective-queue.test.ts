import type { ObjectiveQueueView } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * Objective Queue (ADR 0132): Protocol `objective-queue` reads queued executions in order with
 * each objective's settings, revision and the workspace catalog; `update-objective` checks
 * model and effort against the catalog and honours `--expected-revision`; a dispatched entry
 * reports the settings its run uses; a stale whole-queue reorder answers with the live order.
 */

const scratch = process.env.OVERLORD_TMPDIR ?? path.join(import.meta.dirname, '../.overlord/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = mkdtempSync(path.join(scratch, 'ovld-objective-queue-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });

const dbModule = await import('./db.ts');
const client = dbModule.requireDatabaseClient();
const { createProject } = await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { readEffectiveAgentCatalog } = await import('./agent-catalog.ts');
const { ServiceError } = await import('../packages/core/service/errors.ts');
const { renderObjectiveQueue } = await import('../mcp/render-queue.ts');

type Created = { objectives: Array<{ id: string; displayId: string }> };
type Objective = {
  id: string;
  revision: number;
  assignedAgent: string | null;
  model: string | null;
  reasoningEffort: string | null;
};

const catalog = await readEffectiveAgentCatalog(client, 'local-workspace');
// Pick a catalog agent with a model that has reasoning levels, and one with none, from the
// real catalog so the test follows catalog changes instead of hardcoding ids.
const leveled = catalog.agents
  .flatMap(agent => agent.models.map(model => ({ agent, model })))
  .find(({ model }) => model.reasoningOptions.length > 0);
assert.ok(leveled, 'the bundled catalog has a model with reasoning levels');
const agentKey = leveled.agent.key;
const modelId = leveled.model.id;
const level = leveled.model.reasoningOptions[0]!;

async function queued(count: number) {
  const project = await createProject({ name: `Objective queue ${Date.now()} ${Math.random()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        Array.from({ length: count }, (_, index) => ({
          instructions: `Queued objective ${index + 1}`,
          autoAdvance: true,
          agent: agentKey,
          model: modelId,
          reasoningEffort: level
        }))
      )
    }
  })) as Created;
  return { project, objectives: created.objectives };
}

async function view(projectId: string): Promise<ObjectiveQueueView> {
  return (await runProtocolSubcommand('objective-queue', {
    flags: { '--project-id': projectId }
  })) as ObjectiveQueueView;
}

async function update(flags: Record<string, string>): Promise<Objective> {
  return (await runProtocolSubcommand('update-objective', { flags })) as Objective;
}

async function rejectsWith(run: () => Promise<unknown>, code: string, status: number) {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ServiceError, `expected ServiceError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    return true;
  });
}

test('objective-queue lists entries in order with settings, revision and the catalog', async () => {
  const { project, objectives } = await queued(3);
  const result = await view(project.id);
  assert.equal(result.kind, 'objective_queue');
  assert.deepEqual(result.scope, { kind: 'project', label: project.name, projectId: project.id });
  assert.equal(result.total, 3);
  const queue = result.queues[0]!;
  assert.equal(queue.canEditSettings, true);
  assert.equal(queue.canManageQueue, true);
  assert.deepEqual(
    queue.entries.map(entry => entry.objective.id),
    objectives.map(objective => objective.id)
  );
  const first = queue.entries[0]!;
  assert.deepEqual(first.settings, { agent: agentKey, model: modelId, reasoningEffort: level });
  assert.equal(first.runSettings, null);
  assert.ok(first.objective.revision >= 1);
  const workspaceCatalog = result.catalogs[queue.project.workspaceId];
  assert.ok(workspaceCatalog?.agents.some(agent => agent.key === agentKey));
  const agent = workspaceCatalog!.agents.find(candidate => candidate.key === agentKey)!;
  assert.ok(agent.models.some(model => model.id === modelId));
  assert.equal(typeof agent.reasoningLabel, 'string');

  const all = (await runProtocolSubcommand('objective-queue', { flags: {} })) as ObjectiveQueueView;
  assert.equal(all.scope.kind, 'all');
  assert.ok(all.queues.some(group => group.project.id === project.id));
});

test('objective-queue answers 404 for an unknown project', async () => {
  await assert.rejects(view('No Such Project'), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 404);
    return true;
  });
});

test('update-objective refuses a model or level the catalog does not offer', async () => {
  const { project, objectives } = await queued(1);
  const objectiveId = objectives[0]!.id;
  const revision = (await view(project.id)).queues[0]!.entries[0]!.objective.revision;
  await rejectsWith(
    () =>
      update({
        '--objective-id': objectiveId,
        '--objective-agent': agentKey,
        '--objective-model': 'no-such-model'
      }),
    'unknown_model',
    400
  );
  await rejectsWith(
    () =>
      update({
        '--objective-id': objectiveId,
        '--objective-agent': agentKey,
        '--objective-model': modelId,
        '--objective-reasoning-effort': 'no-such-level'
      }),
    'unsupported_reasoning_effort',
    400
  );
  const levelless = leveled.agent.models.find(model => model.reasoningOptions.length === 0);
  if (levelless) {
    await rejectsWith(
      () =>
        update({
          '--objective-id': objectiveId,
          '--objective-agent': agentKey,
          '--objective-model': levelless.id,
          '--objective-reasoning-effort': level
        }),
      'unsupported_reasoning_effort',
      400
    );
  }
  // Nothing was written by the refusals.
  const unchanged = (await view(project.id)).queues[0]!.entries[0]!;
  assert.deepEqual(unchanged.settings, { agent: agentKey, model: modelId, reasoningEffort: level });
  assert.equal(unchanged.objective.revision, revision);

  // A valid selection is stored as sent; an agent the catalog does not list is not validated.
  const stored = await update({
    '--objective-id': objectiveId,
    '--objective-agent': agentKey,
    '--objective-model': modelId,
    '--objective-reasoning-effort': level
  });
  assert.equal(stored.model, modelId);
  assert.equal(stored.reasoningEffort, level);
  const custom = await update({
    '--objective-id': objectiveId,
    '--objective-agent': 'custom-agent',
    '--objective-model': 'anything'
  });
  assert.equal(custom.assignedAgent, 'custom-agent');
  assert.equal(custom.model, 'anything');
});

test('update-objective with a stale expected revision answers objective_conflict and writes nothing', async () => {
  const { project, objectives } = await queued(1);
  const objectiveId = objectives[0]!.id;
  const before = (await view(project.id)).queues[0]!.entries[0]!;
  const revision = before.objective.revision;

  const first = await update({
    '--objective-id': objectiveId,
    '--objective-agent': agentKey,
    '--objective-model': modelId,
    '--expected-revision': String(revision)
  });
  assert.equal(first.revision, revision + 1);
  assert.equal(first.reasoningEffort, null, 'an agent write clears the effort it did not send');

  await assert.rejects(
    () =>
      update({
        '--objective-id': objectiveId,
        '--objective-agent': agentKey,
        '--objective-model': modelId,
        '--objective-reasoning-effort': level,
        '--expected-revision': String(revision)
      }),
    (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.code, 'objective_conflict');
      assert.equal(error.status, 409);
      assert.deepEqual(error.details, {
        revision: revision + 1,
        assignedAgent: agentKey,
        model: modelId,
        reasoningEffort: null
      });
      return true;
    }
  );
  const after = (await view(project.id)).queues[0]!.entries[0]!;
  assert.equal(after.objective.revision, revision + 1);
  assert.equal(after.settings.reasoningEffort, null);

  await assert.rejects(
    () =>
      update({
        '--objective-id': objectiveId,
        '--objective-agent': agentKey,
        '--expected-revision': '0'
      }),
    /expected-revision/
  );
});

test('a dispatched entry reports the settings its run uses', async () => {
  const { project, objectives } = await queued(2);
  const result = await view(project.id);
  const entry = result.queues[0]!.entries[0]!;
  const objective = objectives[0]!;
  const mission = await client.get<{ mission_id: string; workspace_id: string }>(
    'SELECT mission_id, workspace_id FROM objectives WHERE id = ?',
    [objective.id]
  );
  const requestId = crypto.randomUUID();
  const now = new Date().toISOString();
  await client.run(
    `INSERT INTO execution_requests
      (id, workspace_id, project_id, mission_id, objective_id, requested_source, status,
       launch_mode, launch_flags_json, metadata_json, requested_agent, requested_model,
       requested_reasoning_effort, idempotency_key, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, 'run_queue', 'queued', 'run', '{}', '{}', ?, ?, ?, ?, ?, ?, 1)`,
    [
      requestId,
      mission!.workspace_id,
      project.id,
      mission!.mission_id,
      objective.id,
      'snapshot-agent',
      'snapshot-model',
      'snapshot-level',
      `objective-queue-test:${requestId}`,
      now,
      now
    ]
  );
  await client.run(
    `UPDATE run_queue_entries SET state = 'dispatched', execution_request_id = ? WHERE id = ?`,
    [requestId, entry.entryId]
  );

  const dispatched = (await view(project.id)).queues[0]!.entries[0]!;
  assert.equal(dispatched.state, 'dispatched');
  assert.deepEqual(dispatched.runSettings, {
    agent: 'snapshot-agent',
    model: 'snapshot-model',
    reasoningEffort: 'snapshot-level'
  });
  assert.deepEqual(dispatched.settings, {
    agent: agentKey,
    model: modelId,
    reasoningEffort: level
  });

  // The render tool's text names what the run uses.
  const rendered = await renderObjectiveQueue(
    { projectId: project.id },
    { webBaseUrl: 'https://overlord.example' },
    runProtocolSubcommand
  );
  assert.match(rendered.text, /This run uses: snapshot-agent · snapshot-model · Snapshot-level/);
  assert.match(rendered.text, /Agent catalog:/);
  const structured = rendered.structuredContent as unknown as ObjectiveQueueView;
  assert.ok(structured.queues[0]!.entries[0]!.mission.url?.startsWith('https://overlord.example/'));
});

test('a stale whole-queue reorder answers invalid_run_queue_order with the live order', async () => {
  const { project, objectives } = await queued(2);
  const before = await view(project.id);
  const queue = before.queues[0]!;
  const staleOrder = queue.entries.map(entry => entry.objective.displayId).reverse();
  const mission = await client.get<{ mission_id: string }>(
    'SELECT mission_id FROM objectives WHERE id = ?',
    [objectives[0]!.id]
  );

  // Someone else queues another objective in the same queue before the move lands.
  await runProtocolSubcommand('add-objectives', {
    flags: {
      '--mission-id': mission!.mission_id,
      '--objectives-json': JSON.stringify([
        { instructions: 'Queued meanwhile', autoAdvance: true, agent: agentKey }
      ])
    }
  });
  const live = (await view(project.id)).queues[0]!;
  assert.equal(live.queueId, queue.queueId);
  assert.equal(live.entries.length, 3);

  await assert.rejects(
    () =>
      runProtocolSubcommand('reorder-run-queue', {
        flags: {
          '--project-id': project.id,
          '--queue': queue.queueId,
          '--ordered-entries-json': JSON.stringify(staleOrder)
        }
      }),
    (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.equal(error.code, 'invalid_run_queue_order');
      assert.deepEqual(
        (error.details as { currentOrder: string[] }).currentOrder,
        live.entries.map(entry => entry.objective.displayId)
      );
      return true;
    }
  );
  // Nothing moved.
  assert.deepEqual(
    (await view(project.id)).queues[0]!.entries.map(entry => entry.objective.id),
    live.entries.map(entry => entry.objective.id)
  );
});
