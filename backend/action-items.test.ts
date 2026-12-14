import type { ActionItemsView } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * Human Action Items (ADR 0131): Protocol `action-items` lists open human actions and open
 * question or choice requests across the caller's projects in one order; `resolve-items`
 * reports a stale (superseded) row per item instead of failing the batch; `restore-items`
 * is the Undo; `answer-request` answers through the REST resolve path, with its revision
 * compare-and-set and `request_not_deliverable` refusal.
 */

const scratch = process.env.OVERLORD_TMPDIR ?? path.join(import.meta.dirname, '../.overlord/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = mkdtempSync(path.join(scratch, 'ovld-action-items-'));
const { bootstrapIntegrationTestDb, seedDelivery } = await import('./test-helpers.ts');
const { operatorWorkspaceUserId } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});

const dbModule = await import('./db.ts');
const { db } = dbModule;
const client = dbModule.requireDatabaseClient();
const { createProject, createProjectResource, createMission } = await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { answerDeliveryTiming } = await import('./agent-request-routes.ts');
const { buildDeliveryReport } = await import('../packages/core/service/delivery-report.ts');
const { attachSession, askQuestion } = await import('../packages/core/service/protocol.ts');
const { launchObjective } = await import('./execution/launch.ts');
const { createIsolatedCheckout } = await import('../packages/core/service/test-checkout.ts');
const { ensureCallerDeviceTarget } = await import('../packages/core/service/execution-targets.ts');
const { recordRunnerHeartbeat } =
  await import('../packages/core/service/execution-target-runners.ts');

// The answer's delivery attempt has no runner here; withdraw it quickly.
answerDeliveryTiming.waitMs = 50;

type HumanAction = {
  action: string;
  category: string;
  blocking?: boolean;
  reason?: string;
  command?: string;
  verify?: string;
  link?: string;
};

function deliver(
  mission: { id: string; workspaceId: string },
  projectId: string,
  objectiveId: string,
  humanActions: HumanAction[],
  deliveredAt: string
): string {
  const summary = 'Delivered.';
  const report = buildDeliveryReport({
    summary,
    deliveryReport: {
      schemaVersion: 1,
      agentReport: {
        humanActions,
        knownRisks: ['A risk that must never be listed.'],
        deferredWork: [
          {
            title: 'A suggestion that must never be listed',
            change: 'Change it.',
            location: 'somewhere.ts',
            doneWhen: 'It is changed.'
          }
        ]
      }
    }
  });
  return seedDelivery(db, {
    workspaceId: mission.workspaceId,
    projectId,
    missionId: mission.id,
    objectiveId,
    summary,
    payload: { deliveryReport: report },
    deliveredAt
  });
}

async function operatorCtx() {
  return await dbModule.buildWebappServiceContextForWorkspace(
    'local-workspace',
    client,
    operatorWorkspaceUserId
  );
}

/** An attached session that asked; with `latch`, a launched run whose answer can be routed. */
async function askedRequest(
  projectId: string,
  {
    latch,
    question,
    options
  }: {
    latch: boolean;
    question: string;
    options?: Array<{ optionId: string; label: string; kind: string }>;
  }
) {
  const ctx = await operatorCtx();
  const mission = await createMission({ projectId, firstObjective: question });
  const objectiveId = mission.objectives[0]!.id;
  let executionRequestId: string | undefined;
  if (latch) {
    const target = await ensureCallerDeviceTarget({ ctx });
    await recordRunnerHeartbeat({
      ctx,
      executionTargetId: target.executionTargetId,
      runnerInstanceId: 'action-items-runner',
      relation: 'native'
    });
    await createProjectResource(projectId, {
      directoryPath: createIsolatedCheckout('action-items-'),
      executionTargetId: target.executionTargetId,
      isPrimary: true
    });
    const request = await launchObjective(objectiveId, { agent: 'claude' });
    await client.run(
      `UPDATE execution_requests SET status = 'launched', metadata_json = ? WHERE id = ?`,
      [
        JSON.stringify({
          providerSession: {
            provider: 'latch',
            providerSessionId: `session-${crypto.randomUUID()}`,
            sessionName: 'action-items',
            executionTargetId: target.executionTargetId,
            agentSessionId: null,
            createdAt: new Date().toISOString(),
            lastObservedState: 'running'
          }
        }),
        request.id
      ]
    );
    executionRequestId = request.id;
  }
  const attached = await attachSession({
    ctx: { ...ctx, source: 'protocol' },
    missionId: mission.id,
    objectiveId,
    ...(executionRequestId ? { executionRequestId } : {}),
    agentIdentifier: 'claude'
  });
  await askQuestion({
    ctx: { ...ctx, source: 'protocol' },
    missionId: mission.id,
    sessionKey: attached.sessionKey,
    question,
    options: options ?? [],
    // Options without free text make a choice; free text alone, a question.
    allowsFreeText: !options || options.length === 0
  });
  const row = await client.get<{ id: string; revision: number }>(
    `SELECT id, revision FROM agent_requests WHERE mission_id = ? AND deleted_at IS NULL`,
    [mission.id]
  );
  assert.ok(row);
  return { mission, objectiveId, requestId: row.id, revision: Number(row.revision) };
}

function actionItems(flags: Record<string, string> = {}): Promise<ActionItemsView> {
  return runProtocolSubcommand('action-items', { flags }) as Promise<ActionItemsView>;
}

type ResolveResult = {
  closed: Array<{ id: string; status: string }>;
  skipped: Array<{ id: string; problem: string; currentStatus?: string }>;
};

function resolve(entries: unknown): Promise<ResolveResult> {
  return runProtocolSubcommand('resolve-items', {
    flags: { '--close-items-json': JSON.stringify(entries) }
  }) as Promise<ResolveResult>;
}

type RestoreResult = {
  restored: Array<{ id: string; status: string; changed: boolean }>;
  skipped: Array<{ id: string; problem: string }>;
};

function restore(ids: string[]): Promise<RestoreResult> {
  return runProtocolSubcommand('restore-items', {
    flags: { '--item-ids-json': JSON.stringify(ids) }
  }) as Promise<RestoreResult>;
}

async function rejects(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    const failure = error as { status?: number; code?: string };
    assert.equal(failure.status, status, `status ${String(failure.status)}`);
    assert.equal(failure.code, code);
    return true;
  });
}

// ---- fixtures ---------------------------------------------------------------

const alpha = await createProject({ name: 'Action Alpha', color: '#123456' });
const beta = await createProject({ name: 'Action Beta', color: '#654321' });

const alphaMission = await createMission({ projectId: alpha.id, firstObjective: 'Alpha work' });
const alphaObjective = alphaMission.objectives[0]!;
deliver(
  alphaMission,
  alpha.id,
  alphaObjective.id,
  [
    {
      action: 'Install Node 24 on the build runner',
      category: 'environment',
      reason: 'The native SQLite module is built for the Node 24 ABI.',
      command: 'nvm install 24'
    },
    {
      action: 'Run the pending migration on production',
      category: 'database',
      blocking: true,
      verify: 'The migration ledger lists the new entry.',
      link: 'https://example.com/runbook'
    }
  ],
  '2026-12-09T08:00:00.000Z'
);

const betaMission = await createMission({ projectId: beta.id, firstObjective: 'Beta work' });
const betaObjective = betaMission.objectives[0]!;
deliver(
  betaMission,
  beta.id,
  betaObjective.id,
  [
    { action: 'Allow the ChatGPT connector redirect', category: 'external_service' },
    { action: 'Set the feature flag and redeploy', category: 'deployment', blocking: true }
  ],
  '2026-12-09T09:00:00.000Z'
);

const choice = await askedRequest(beta.id, {
  latch: false,
  question: 'Which source should order the review section?',
  options: [
    { optionId: 'feed', label: 'Change feed', kind: 'choice' },
    { optionId: 'position', label: 'Board position', kind: 'choice' }
  ]
});

// ---- action-items ---------------------------------------------------------------

test('action-items lists blocking actions, then questions, then the rest, newest first', async () => {
  const view = await actionItems();
  assert.equal(view.kind, 'human_action_items');
  assert.equal(view.scope.kind, 'all');
  assert.deepEqual(
    view.items.map(item => item.text),
    [
      'Set the feature flag and redeploy',
      'Run the pending migration on production',
      'Which source should order the review section?',
      'Allow the ChatGPT connector redirect',
      'Install Node 24 on the build runner'
    ]
  );
  assert.deepEqual(view.counts, { all: 5, blocking: 2, questions: 1 });
  assert.equal(view.requestsIncluded, true);
  assert.ok(
    view.items.every(item => !/never be listed/.test(item.text)),
    'risks and suggestions stay out'
  );

  const migration = view.items[1]!;
  assert.equal(migration.kind, 'human_action');
  assert.equal(migration.category, 'database');
  assert.equal(migration.blocking, true);
  assert.equal(migration.verify, 'The migration ledger lists the new entry.');
  assert.equal(migration.link, 'https://example.com/runbook');
  assert.equal(migration.project.name, 'Action Alpha');
  assert.equal(migration.mission.displayId, alphaMission.displayId);
  assert.equal(migration.objective?.key, alphaObjective.displayKey);
  assert.equal(migration.reportedAt, '2026-12-09T08:00:00.000Z');
  assert.ok(migration.mission.route.includes(alphaMission.id));

  const node = view.items[4]!;
  assert.equal(node.reason, 'The native SQLite module is built for the Node 24 ABI.');
  assert.equal(node.command, 'nvm install 24');

  const asked = view.items[2]!;
  assert.equal(asked.kind, 'choice');
  assert.equal(asked.category, null);
  assert.deepEqual(asked.options, [
    { optionId: 'feed', label: 'Change feed' },
    { optionId: 'position', label: 'Board position' }
  ]);
  assert.equal(asked.answerable, false, 'no session can receive an answer');
  assert.ok(asked.notAnswerableReason);
});

test('action-items scopes to one project or mission and filters with whole-scope counts', async () => {
  const project = await actionItems({ '--project-id': 'Action Alpha' });
  assert.equal(project.scope.kind, 'project');
  assert.equal(project.scope.label, 'Action Alpha');
  assert.deepEqual(
    project.items.map(item => item.text),
    ['Run the pending migration on production', 'Install Node 24 on the build runner']
  );

  const mission = await actionItems({ '--mission-id': betaMission.displayId });
  assert.equal(mission.scope.kind, 'mission');
  assert.equal(mission.items.length, 2);

  const blocking = await actionItems({ '--filter': 'blocking' });
  assert.equal(blocking.total, 2);
  assert.deepEqual(blocking.counts, { all: 5, blocking: 2, questions: 1 });
  assert.ok(blocking.items.every(item => item.blocking));

  const questions = await actionItems({ '--filter': 'questions' });
  assert.deepEqual(
    questions.items.map(item => item.id),
    [choice.requestId]
  );

  const page = await actionItems({ '--limit': '2' });
  assert.equal(page.items.length, 2);
  assert.equal(page.nextOffset, 2);
  const next = await actionItems({ '--limit': '2', '--offset': '2' });
  assert.equal(next.items[0]!.text, 'Which source should order the review section?');

  await rejects(actionItems({ '--filter': 'risks' }), 400, 'invalid_input');
});

test('action-items refuses an unknown project and a mission outside the named project', async () => {
  await assert.rejects(actionItems({ '--project-id': 'No Such Project' }), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 404);
    return true;
  });
  await rejects(
    actionItems({ '--mission-id': betaMission.displayId, '--project-id': alpha.id }),
    404,
    'mission_not_found'
  );
});

// ---- resolve, stale and undo -------------------------------------------------------

test('resolve-items reports a stale item per row and Undo reopens a closed one', async () => {
  const before = await actionItems({ '--project-id': alpha.id });
  const node = before.items.find(item => item.text.startsWith('Install Node'))!;
  const migration = before.items.find(item => item.text.startsWith('Run the pending'))!;

  // A newer delivery of the same objective replaces the migration item.
  const staleMission = await createMission({ projectId: alpha.id, firstObjective: 'Stale' });
  const staleObjective = staleMission.objectives[0]!;
  deliver(
    staleMission,
    alpha.id,
    staleObjective.id,
    [{ action: 'Regenerate the connector tool catalog', category: 'codegen' }],
    '2026-12-09T07:00:00.000Z'
  );
  const staleItem = (await actionItems({ '--mission-id': staleMission.id })).items[0]!;
  deliver(
    staleMission,
    alpha.id,
    staleObjective.id,
    [{ action: 'Something newer', category: 'other' }],
    '2026-12-09T07:30:00.000Z'
  );

  const result = await resolve([
    { id: node.id, status: 'done', reason: 'Installed.' },
    { id: staleItem.id, status: 'done', reason: 'Done.' },
    { id: 'no-such-item', status: 'dismissed', reason: 'Gone.' }
  ]);
  assert.deepEqual(
    result.closed.map(entry => [entry.id, entry.status]),
    [[node.id, 'done']]
  );
  assert.deepEqual(
    result.skipped.map(entry => [entry.id, entry.problem]),
    [
      [staleItem.id, 'superseded'],
      ['no-such-item', 'not_found']
    ]
  );

  const again = await resolve([{ id: node.id, status: 'dismissed', reason: 'Twice.' }]);
  assert.deepEqual(
    again.skipped.map(entry => entry.problem),
    ['not_open']
  );

  const closed = await actionItems({ '--project-id': alpha.id });
  assert.ok(!closed.items.some(item => item.id === node.id), 'a closed item leaves the list');
  assert.ok(closed.items.some(item => item.id === migration.id));

  const undone = await restore([node.id, staleItem.id, node.id]);
  assert.deepEqual(
    undone.restored.map(entry => [entry.id, entry.status, entry.changed]),
    [[node.id, 'open', true]]
  );
  assert.deepEqual(
    undone.skipped.map(entry => [entry.id, entry.problem]),
    [
      [staleItem.id, 'superseded'],
      [node.id, 'duplicate']
    ]
  );
  const reopened = await actionItems({ '--project-id': alpha.id });
  assert.ok(
    reopened.items.some(item => item.id === node.id),
    'Undo puts it back'
  );

  const unchanged = await restore([node.id]);
  assert.deepEqual(
    unchanged.restored.map(entry => entry.changed),
    [false]
  );
});

// ---- answer-request -----------------------------------------------------------

test('answer-request refuses a request whose session cannot receive the answer', async () => {
  await rejects(
    runProtocolSubcommand('answer-request', {
      flags: {
        '--request-id': choice.requestId,
        '--expected-revision': String(choice.revision),
        '--option-id': 'feed'
      }
    }),
    409,
    'request_not_deliverable'
  );
  const still = await actionItems({ '--filter': 'questions' });
  assert.ok(
    still.items.some(item => item.id === choice.requestId),
    'nothing was answered'
  );
});

test('answer-request answers a choice once, refusing a stale revision and an unknown option', async () => {
  const asked = await askedRequest(beta.id, {
    latch: true,
    question: 'Ship on Friday?',
    options: [
      { optionId: 'yes', label: 'Yes', kind: 'choice' },
      { optionId: 'no', label: 'No', kind: 'choice' }
    ]
  });
  const listed = (await actionItems({ '--mission-id': asked.mission.id })).items[0]!;
  assert.equal(listed.answerable, true);
  assert.equal(listed.revision, asked.revision);

  const answer = (flags: Record<string, string>) =>
    runProtocolSubcommand('answer-request', {
      flags: { '--request-id': asked.requestId, ...flags }
    });

  await rejects(
    answer({ '--expected-revision': String(asked.revision + 7), '--option-id': 'yes' }),
    409,
    'agent_request_conflict'
  );
  await rejects(
    answer({ '--expected-revision': String(asked.revision), '--option-id': 'maybe' }),
    400,
    'invalid_resolution'
  );
  await rejects(answer({ '--option-id': 'yes' }), 400, 'invalid_input');

  const result = (await answer({
    '--expected-revision': String(asked.revision),
    '--option-id': 'yes'
  })) as { resolved: boolean; request: { status: string; revision: number } };
  assert.equal(result.resolved, true);
  assert.equal(result.request.status, 'resolved');

  const after = await actionItems({ '--mission-id': asked.mission.id });
  assert.equal(after.items.length, 0, 'an answered request leaves the list');

  // Answered: the session no longer waits on it, so a second answer is refused before any write.
  await rejects(
    answer({ '--expected-revision': String(asked.revision), '--option-id': 'no' }),
    409,
    'request_not_deliverable'
  );
});

test('answer-request sends a typed answer only where the request allows free text', async () => {
  const asked = await askedRequest(beta.id, {
    latch: true,
    question: 'What should the flag be called?'
  });
  const listed = (await actionItems({ '--mission-id': asked.mission.id })).items[0]!;
  assert.equal(listed.kind, 'question');
  assert.equal(listed.allowsFreeText, true);
  const result = (await runProtocolSubcommand('answer-request', {
    flags: {
      '--request-id': asked.requestId,
      '--expected-revision': String(asked.revision),
      '--text': 'OVERLORD_MCP_APPS'
    }
  })) as { resolved: boolean };
  assert.equal(result.resolved, true);
});

test('a project-scoped token is refused, and the reader still narrows to its projects', async () => {
  await dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveTokenAuth({
      workspaceUserId: operatorWorkspaceUserId,
      tokenId: 'action-items-token',
      scopeGrants: null,
      projectIds: [beta.id]
    });
    await rejects(actionItems(), 404, undefined as unknown as string);
  });

  // Defence in depth: a context that carries a token's projects reads only those.
  const { readWorkspaceActionItems } = await import('../packages/core/service/action-items.ts');
  const ctx = await operatorCtx();
  const narrowed = await readWorkspaceActionItems(
    { ...ctx, allowedProjectIds: [beta.id] },
    {},
    { includeRequests: true }
  );
  assert.ok(narrowed.items.length > 0);
  assert.ok(narrowed.items.every(item => item.project.id === beta.id));
  const none = await readWorkspaceActionItems(
    { ...ctx, allowedProjectIds: [] },
    {},
    { includeRequests: true }
  );
  assert.equal(none.items.length, 0);
});
