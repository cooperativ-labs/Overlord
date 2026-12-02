import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * Session-less item triage (ADR 0121): `list-items` reads the live open items
 * of a project or mission and `resolve-items` closes them as the caller's own
 * decision, neither needing an attached session.
 */

const scratch = process.env.OVERLORD_TMPDIR ?? path.join(import.meta.dirname, '../.overlord/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = mkdtempSync(path.join(scratch, 'ovld-item-triage-'));
const { bootstrapIntegrationTestDb, seedDelivery } = await import('./test-helpers.ts');
const { operatorWorkspaceUserId } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});

const dbModule = await import('./db.ts');
const { db } = dbModule;
const { createProject, createMission } = await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { ApiError } = await import('./errors.ts');
const { buildDeliveryReport } = await import('../packages/core/service/delivery-report.ts');

type ListResult = {
  responseShapeVersion: number;
  projectId: string;
  missionId: string | null;
  total: number;
  items: Array<{
    id: string;
    kind: string;
    text: string;
    detail: Record<string, unknown>;
    blocking: boolean | null;
    mission: { id: string; displayId: string; title: string };
    objective: { id: string; displayId: string | null };
  }>;
  nextOffset: number | null;
  truncated: boolean;
};

type ResolveResult = {
  responseShapeVersion: number;
  closed: Array<{ id: string; kind: string; status: string; reason: string | null }>;
  skipped: Array<{ id: string; problem: string; currentStatus?: string; message: string }>;
};

async function seededMission(projectId: string, name: string) {
  const mission = await createMission({ projectId, firstObjective: `${name} work` });
  const objective = mission.objectives[0]!;
  const summary = 'Delivered.';
  const report = buildDeliveryReport({
    summary,
    deliveryReport: {
      schemaVersion: 1,
      agentReport: {
        humanActions: [
          {
            action: `Apply the ${name} migration.`,
            category: 'database',
            blocking: true
          }
        ],
        knownRisks: [`${name} exports may time out.`],
        deferredWork: [
          {
            title: `Stream the ${name} export`,
            change: 'Stream rows instead of buffering 100% of them.',
            location: 'backend/exporter.ts',
            doneWhen: 'Memory stays flat on large exports.'
          }
        ]
      }
    }
  });
  const deliveryId = seedDelivery(db, {
    workspaceId: mission.workspaceId,
    projectId,
    missionId: mission.id,
    objectiveId: objective.id,
    summary,
    payload: { deliveryReport: report },
    deliveredAt: new Date().toISOString()
  });
  return { mission, objective, deliveryId };
}

const project = await createProject({ name: 'Item Triage', color: '#123456' });
const first = await seededMission(project.id, 'alpha');
const second = await seededMission(project.id, 'beta');

function list(flags: Record<string, string>): Promise<ListResult> {
  return runProtocolSubcommand('list-items', { flags }) as Promise<ListResult>;
}

function resolve(entries: unknown): Promise<ResolveResult> {
  return runProtocolSubcommand('resolve-items', {
    flags: { '--close-items-json': JSON.stringify(entries) }
  }) as Promise<ResolveResult>;
}

test('list-items reads a whole project without a session, blocking actions first', async () => {
  const result = await list({ '--project-id': project.id });
  assert.equal(result.responseShapeVersion, 1);
  assert.equal(result.projectId, project.id);
  assert.equal(result.missionId, null);
  assert.equal(result.total, 6);
  assert.equal(result.items.length, 6);
  assert.deepEqual(
    result.items.slice(0, 2).map(item => item.kind),
    ['human_action', 'human_action'],
    'blocking human actions come first'
  );
  const action = result.items[0]!;
  assert.equal(action.blocking, true);
  const suggestion = result.items.find(item => item.kind === 'suggestion')!;
  assert.equal(suggestion.detail.location, 'backend/exporter.ts');
  assert.ok(suggestion.objective.displayId?.startsWith(suggestion.mission.displayId + '.'));
  assert.equal(new Set(result.items.map(item => item.mission.id)).size, 2);
});

test('list-items filters by mission, kind and text, and pages', async () => {
  const byMission = await list({ '--mission-id': first.mission.displayId });
  assert.equal(byMission.missionId, first.mission.id);
  assert.equal(byMission.total, 3);

  const actions = await list({ '--project-id': project.id, '--kind': 'human_action' });
  assert.deepEqual(
    actions.items.map(item => item.kind),
    ['human_action', 'human_action']
  );

  const beta = await list({ '--project-id': project.id, '--query': 'BETA migration' });
  assert.equal(beta.total, 1);
  assert.match(beta.items[0]!.text, /beta migration/);

  const inDetail = await list({ '--project-id': project.id, '--query': 'memory stays flat' });
  assert.equal(inDetail.total, 2, 'the query also matches suggestion detail');

  const literal = await list({ '--project-id': project.id, '--query': '100%' });
  assert.equal(literal.total, 2, 'LIKE wildcards are matched literally');
  const noWildcard = await list({ '--project-id': project.id, '--query': '%' });
  assert.equal(noWildcard.total, 2);

  const page = await list({ '--project-id': project.id, '--limit': '4' });
  assert.equal(page.items.length, 4);
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 4);
  const rest = await list({ '--project-id': project.id, '--limit': '4', '--offset': '4' });
  assert.equal(rest.items.length, 2);
  assert.equal(rest.nextOffset, null);
});

test('list-items rejects a missing scope and invalid filters', async () => {
  for (const flags of [
    {},
    { '--project-id': project.id, '--kind': 'bug' },
    { '--project-id': project.id, '--limit': '201' },
    { '--project-id': project.id, '--query': 'x'.repeat(201) }
  ]) {
    await assert.rejects(
      () => list(flags as Record<string, string>),
      (error: unknown) => (error as { status?: number }).status === 400,
      JSON.stringify(flags).slice(0, 80)
    );
  }
});

test('resolve-items closes open items as a person decision and skips the rest', async () => {
  const { items } = await list({ '--mission-id': first.mission.id });
  const risk = items.find(item => item.kind === 'risk')!;
  const suggestion = items.find(item => item.kind === 'suggestion')!;

  const result = await resolve([
    { id: risk.id, status: 'done', reason: 'Exports stream since coo:1300.' },
    { id: suggestion.id, status: 'dismissed', reason: 'Superseded by the export rewrite.' },
    { id: risk.id, status: 'done', reason: 'Repeated.' },
    { id: 'no-such-item', status: 'done', reason: 'Unknown.' }
  ]);
  assert.equal(result.responseShapeVersion, 1);
  assert.deepEqual(
    result.closed.map(entry => [entry.id, entry.status]),
    [
      [risk.id, 'done'],
      [suggestion.id, 'dismissed']
    ]
  );
  assert.deepEqual(
    result.skipped.map(entry => [entry.id, entry.problem]),
    [
      [risk.id, 'duplicate'],
      ['no-such-item', 'not_found']
    ]
  );

  const row = db
    .prepare(
      `SELECT status, status_reason, resolved_by_kind, resolved_by_workspace_user_id
         FROM mission_items WHERE id = ?`
    )
    .get(suggestion.id) as Record<string, string>;
  assert.deepEqual(row, {
    status: 'dismissed',
    status_reason: 'Superseded by the export rewrite.',
    resolved_by_kind: 'person',
    resolved_by_workspace_user_id: operatorWorkspaceUserId
  });
  const change = db
    .prepare(
      `SELECT source FROM entity_changes
        WHERE entity_type = 'mission_item' AND entity_id = ? ORDER BY seq DESC LIMIT 1`
    )
    .get(suggestion.id) as { source: string };
  assert.equal(change.source, 'protocol');

  const after = await list({ '--mission-id': first.mission.id });
  assert.equal(after.total, 1, 'decided items leave the open list');

  const again = await resolve([{ id: risk.id, status: 'dismissed', reason: 'Second opinion.' }]);
  assert.deepEqual(again.closed, []);
  assert.deepEqual(again.skipped, [
    {
      id: risk.id,
      problem: 'not_open',
      currentStatus: 'done',
      message: again.skipped[0]!.message
    }
  ]);
  const kept = db.prepare(`SELECT status FROM mission_items WHERE id = ?`).get(risk.id) as {
    status: string;
  };
  assert.equal(kept.status, 'done', 'an earlier decision is never overwritten');
});

test('resolve-items validates every entry before writing', async () => {
  const { items } = await list({ '--mission-id': second.mission.id });
  const target = items[0]!;
  for (const entries of [
    [],
    [{ id: target.id, status: 'done' }],
    [{ id: target.id, status: 'open', reason: 'x' }],
    [{ id: target.id, status: 'done', reason: 'x'.repeat(281) }],
    Array.from({ length: 51 }, () => ({ id: target.id, status: 'done', reason: 'x' }))
  ]) {
    await assert.rejects(
      () => resolve(entries),
      (error: unknown) => error instanceof ApiError && error.status === 400
    );
  }
  const unchanged = await list({ '--mission-id': second.mission.id });
  assert.equal(unchanged.total, 3);
});

test('resolve-items skips items the caller may not update', async () => {
  const { items } = await list({ '--mission-id': second.mission.id });
  const target = items[0]!;
  await dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveTokenAuth({
      workspaceUserId: operatorWorkspaceUserId,
      tokenId: 'read-only-token',
      scopeGrants: ['mission:read']
    });
    const readable = await list({ '--mission-id': second.mission.id });
    assert.equal(readable.total, 3, 'mission:read is enough to list');
    const result = await resolve([{ id: target.id, status: 'done', reason: 'Applied.' }]);
    assert.deepEqual(result.closed, []);
    assert.equal(result.skipped[0]?.problem, 'forbidden');
  });
  const still = await list({ '--mission-id': second.mission.id });
  assert.equal(still.total, 3);
});

test('project automation tokens are denied both commands', async () => {
  await dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveTokenAuth({
      workspaceUserId: operatorWorkspaceUserId,
      tokenId: 'automation-token',
      scopeGrants: [],
      projectIds: [project.id]
    });
    await assert.rejects(() => list({ '--project-id': project.id }), { status: 404 });
    await assert.rejects(() => resolve([{ id: 'x', status: 'done', reason: 'x' }]), {
      status: 404
    });
  });
});
