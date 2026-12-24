import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const tempDir = mkdtempSync(path.join('/tmp', 'ovld-protocol-auto-advance-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const bootstrap = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});
const { serviceDatabaseClient, setAuthorizedWorkspacesContext, withRequestContextAsync } =
  await import('./db.ts');
const { createTestWorkspaceContext } = await import('./test-helpers.ts');
const { getActiveWorkspace } = createTestWorkspaceContext(await import('./db.ts'));

const { createProject, listObjectives, updateObjective } = await import('./repository.ts');
const { ApiError } = await import('./errors.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');

async function asAuthenticatedOperator<T>(fn: () => Promise<T>): Promise<T> {
  return withRequestContextAsync(async () => {
    setAuthorizedWorkspacesContext({
      organizationId: 'test-organization',
      workspaces: [
        {
          workspaceId: getActiveWorkspace().id,
          workspaceUserId: bootstrap.operatorWorkspaceUserId,
          roleKeys: ['ADMIN'],
          workspace: getActiveWorkspace()
        }
      ]
    });
    return fn();
  });
}

type CreatedMission = {
  mission: { id: string };
  objectives: Array<{ id: string; displayId: string; autoAdvance: boolean; objective: string }>;
};

test('protocol mission creation requires explicit project intent', async () => {
  await assert.rejects(
    runProtocolSubcommand('create', {
      flags: { '--objective-instructions': 'Do not submit this to an inferred inbox' }
    }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      error.message.includes('--project-id or --unassigned-to-project')
  );
});

test('protocol creates an inbox item only with explicit unassigned-project intent', async () => {
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--unassigned-to-project': true,
      '--objective-instructions': 'Capture this deliberately outside a project'
    }
  })) as { unassigned: boolean; inboxItem: { objectives: string[] } };

  assert.equal(result.unassigned, true);
  assert.deepEqual(result.inboxItem.objectives, ['Capture this deliberately outside a project']);
});

test('protocol titles an untitled unassigned capture by the default title rule', async () => {
  const instructions = '## Capture the follow-up\n\nWith the detail underneath.';
  const result = (await runProtocolSubcommand('create', {
    flags: { '--unassigned-to-project': true, '--objective-instructions': instructions }
  })) as { inboxItem: { title: string; objectives: string[] } };

  assert.equal(result.inboxItem.title, 'Capture the follow-up');
  assert.deepEqual(result.inboxItem.objectives, [instructions]);
});

test('protocol rejects the retired --inbox alias', async () => {
  await assert.rejects(
    runProtocolSubcommand('create', {
      flags: { '--inbox': true, '--objective-instructions': 'The alias is retired' }
    }),
    (error: unknown) =>
      error instanceof ApiError && error.status === 400 && error.code === 'invalid_input'
  );
});

test('protocol rejects conflicting project and unassigned-project intent', async () => {
  const project = await createProject({ name: `Creation intent conflict ${Date.now()}` });
  await assert.rejects(
    runProtocolSubcommand('create', {
      flags: {
        '--project-id': project.id,
        '--unassigned-to-project': true,
        '--objective-instructions': 'This must not choose between a mission and inbox item'
      }
    }),
    (error: unknown) => error instanceof ApiError && error.status === 400
  );
});

test('protocol prompt requires an explicit project instead of discovering one', async () => {
  await assert.rejects(
    runProtocolSubcommand('prompt', {
      flags: { '--objective-instructions': 'Do not attach a project inferred from this checkout' }
    }),
    (error: unknown) =>
      error instanceof ApiError && error.status === 400 && error.message.includes('--project-id')
  );
});

test('protocol create persists --auto-advance on a single objective', async () => {
  const project = await createProject({ name: `Auto advance create ${Date.now()}` });
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-instructions': 'Run the next step automatically',
      '--auto-advance': true
    }
  })) as CreatedMission;

  assert.equal(result.objectives.length, 1);
  assert.equal(result.objectives[0]?.autoAdvance, true);
});

test('protocol add-objectives persists per-item autoAdvance', async () => {
  const project = await createProject({ name: `Auto advance add ${Date.now()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-instructions': 'Existing draft'
    }
  })) as CreatedMission;

  const added = (await runProtocolSubcommand('add-objectives', {
    flags: {
      '--mission-id': created.mission.id,
      '--objectives-json': JSON.stringify([
        { instructions: 'Auto follow-up', autoAdvance: true },
        { instructions: 'Manual follow-up' }
      ])
    }
  })) as CreatedMission['objectives'];

  assert.equal(added[0]?.autoAdvance, true);
  assert.equal(added[1]?.autoAdvance, false);
});

test('protocol add-objectives persists per-item agent and model', async () => {
  const project = await createProject({ name: `Agent model add ${Date.now()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-instructions': 'Existing draft'
    }
  })) as CreatedMission;

  const added = (await runProtocolSubcommand('add-objectives', {
    flags: {
      '--mission-id': created.mission.id,
      '--objectives-json': JSON.stringify([
        { instructions: 'Use Codex', agent: 'codex', model: 'gpt-5.6-terra' }
      ])
    }
  })) as CreatedMission['objectives'];

  const stored = await serviceDatabaseClient().get<{
    assigned_agent: string | null;
    model: string | null;
  }>(`SELECT assigned_agent, model FROM objectives WHERE id = ?`, [added[0]!.id]);
  assert.equal(stored?.assigned_agent, 'codex');
  assert.equal(stored?.model, 'gpt-5.6-terra');
});

test('protocol create persists per-item agent and model on the initial objective', async () => {
  const project = await createProject({ name: `Agent model create ${Date.now()}` });
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([
        { instructions: 'Draft with Codex', agent: 'codex', model: 'gpt-5.6-terra' },
        { instructions: 'Future with Claude', agent: 'claude' }
      ])
    }
  })) as CreatedMission;

  const first = await serviceDatabaseClient().get<{
    assigned_agent: string | null;
    model: string | null;
  }>(`SELECT assigned_agent, model FROM objectives WHERE id = ?`, [result.objectives[0]!.id]);
  assert.equal(first?.assigned_agent, 'codex');
  assert.equal(first?.model, 'gpt-5.6-terra');

  const second = await serviceDatabaseClient().get<{
    assigned_agent: string | null;
    model: string | null;
  }>(`SELECT assigned_agent, model FROM objectives WHERE id = ?`, [result.objectives[1]!.id]);
  assert.equal(second?.assigned_agent, 'claude');
  assert.equal(second?.model, null);
});

test('protocol create assigns an agent to the single --objective form', async () => {
  const project = await createProject({ name: `Objective agent flag ${Date.now()}` });
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-instructions': 'One objective, already assigned',
      '--objective-agent': 'codex',
      '--objective-model': 'gpt-5.6-terra'
    }
  })) as CreatedMission;

  assert.equal(result.objectives.length, 1);
  const stored = await serviceDatabaseClient().get<{
    assigned_agent: string | null;
    model: string | null;
  }>(`SELECT assigned_agent, model FROM objectives WHERE id = ?`, [result.objectives[0]!.id]);
  assert.equal(stored?.assigned_agent, 'codex');
  assert.equal(stored?.model, 'gpt-5.6-terra');
});

test('--objective-agent seeds only the items that name no agent of their own', async () => {
  const project = await createProject({ name: `Objective agent default ${Date.now()}` });
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-agent': 'claude',
      '--objectives-json': JSON.stringify([
        { instructions: 'Inherits the flag' },
        { instructions: 'Keeps its own', agent: 'codex' }
      ])
    }
  })) as CreatedMission;

  const rows = await Promise.all(
    result.objectives.map(objective =>
      serviceDatabaseClient().get<{ assigned_agent: string | null }>(
        `SELECT assigned_agent FROM objectives WHERE id = ?`,
        [objective.id]
      )
    )
  );
  assert.equal(rows[0]?.assigned_agent, 'claude');
  assert.equal(rows[1]?.assigned_agent, 'codex');
});

test('protocol create rejects an objective model with no agent', async () => {
  const project = await createProject({ name: `Objective model no agent ${Date.now()}` });
  await assert.rejects(
    runProtocolSubcommand('create', {
      flags: {
        '--project-id': project.id,
        '--objective-instructions': 'Model without an agent',
        '--objective-model': 'gpt-5.6-terra'
      }
    }),
    (error: unknown) => error instanceof ApiError && error.status === 400
  );
});

test('agent queue commands keep legacy auto-advance work in mission-local queue order', async () => {
  const project = await createProject({ name: `Run Queue protocol ${Date.now()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([
        { instructions: 'First queued objective', autoAdvance: true },
        { instructions: 'Second queued objective', autoAdvance: true }
      ])
    }
  })) as CreatedMission;
  const [first, second] = created.objectives;
  assert.ok(first);
  assert.ok(second);

  const initial = (await runProtocolSubcommand('run-queue', {
    flags: { '--project-id': project.id }
  })) as { queues: Array<{ entries: Array<{ id: string; objectiveId: string }> }> };
  assert.deepEqual(
    initial.queues.flatMap(queue => queue.entries).map(entry => entry.objectiveId),
    [first.id, second.id]
  );

  const moved = (await runProtocolSubcommand('queue-objective', {
    flags: { '--objective-id': second.displayId, '--front': true }
  })) as { objectiveId: string };
  assert.equal(moved.objectiveId, second.id);

  const reordered = (await runProtocolSubcommand('run-queue', {
    flags: { '--project-id': project.id }
  })) as { queues: Array<{ entries: Array<{ objectiveId: string }> }> };
  assert.deepEqual(
    reordered.queues.flatMap(queue => queue.entries).map(entry => entry.objectiveId),
    [second.id, first.id]
  );

  const dequeued = (await runProtocolSubcommand('dequeue-objective', {
    flags: { '--objective-id': second.displayId }
  })) as { removed: boolean; objectiveId: string };
  assert.deepEqual(dequeued, { removed: true, objectiveId: second.id });
});

test('protocol update-objective changes membership without writing the legacy mirror', async () => {
  const project = await createProject({ name: `Auto advance update ${Date.now()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objective-instructions': 'Existing draft'
    }
  })) as CreatedMission;
  const objectiveId = created.objectives[0]?.id;
  assert.ok(objectiveId);
  assert.equal(created.objectives[0]?.autoAdvance, false);

  const enabled = (await asAuthenticatedOperator(() =>
    runProtocolSubcommand('update-objective', {
      flags: {
        '--objective-id': objectiveId,
        '--auto-advance': true
      }
    })
  )) as { id: string; autoAdvance: boolean };
  assert.equal(enabled.autoAdvance, true);
  const db = serviceDatabaseClient();
  assert.deepEqual(
    await db.get('SELECT auto_advance FROM objectives WHERE id = ?', [objectiveId]),
    {
      auto_advance: 0
    }
  );
  await db.run('UPDATE objectives SET auto_advance = 1 WHERE id = ?', [objectiveId]);

  const disabled = (await asAuthenticatedOperator(() =>
    runProtocolSubcommand('update-objective', {
      flags: {
        '--objective-id': objectiveId,
        '--no-auto-advance': true
      }
    })
  )) as { id: string; autoAdvance: boolean };
  assert.equal(disabled.autoAdvance, false);
  assert.deepEqual(
    await db.get('SELECT auto_advance FROM objectives WHERE id = ?', [objectiveId]),
    {
      auto_advance: 1
    }
  );
  const objectives = await listObjectives(created.mission.id);
  assert.equal(objectives.find(objective => objective.id === objectiveId)?.autoAdvance, false);
});

test('protocol update-objective edits instruction text on draft and future objectives', async () => {
  const project = await createProject({ name: `Instruction update ${Date.now()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([
        { instructions: 'Draft slot' },
        { instructions: 'Future slot' }
      ])
    }
  })) as CreatedMission;

  const draftId = created.objectives[0]?.id;
  const futureId = created.objectives[1]?.id;
  assert.ok(draftId);
  assert.ok(futureId);

  const draftUpdated = (await asAuthenticatedOperator(() =>
    runProtocolSubcommand('update-objective', {
      flags: {
        '--objective-id': draftId,
        '--instruction-text': 'Revised draft instructions'
      }
    })
  )) as { instructionText: string };
  assert.equal(draftUpdated.instructionText, 'Revised draft instructions');

  const futureUpdated = (await asAuthenticatedOperator(() =>
    runProtocolSubcommand('update-objective', {
      flags: {
        '--objective-id': futureId,
        '--instruction-text': 'Revised future instructions'
      }
    })
  )) as { instructionText: string };
  assert.equal(futureUpdated.instructionText, 'Revised future instructions');

  await asAuthenticatedOperator(() => updateObjective(draftId, { state: 'submitted' }));
  await assert.rejects(
    () =>
      asAuthenticatedOperator(() =>
        runProtocolSubcommand('update-objective', {
          flags: {
            '--objective-id': draftId,
            '--instruction-text': 'Too late'
          }
        })
      ),
    (error: unknown) => error instanceof ApiError && error.status === 400
  );
});
