import type {
  MissionCard,
  MissionCardBatch,
  MissionCardsView,
  ProjectMissionsView
} from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * missions.status_entered_at (write paths and backfill) and the mission card / project
 * mission projections behind the MCP render tools (ADR 0130).
 */

const tempDir = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR || tmpdir(), 'mission-cards-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const { db } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'test.sqlite')
});
const dbModule = await import('./db.ts');
const { createProject, createMission, listProjectStatuses, reorderBoardColumn, updateMission } =
  await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { moveMissionToExecute, moveMissionToReview } =
  await import('../packages/core/service/missions.ts');

const OLD = '2020-01-01T00:00:00.000Z';

function enteredAt(missionId: string): string | null {
  return (
    db.prepare('SELECT status_entered_at FROM missions WHERE id = ?').get(missionId) as {
      status_entered_at: string | null;
    }
  ).status_entered_at;
}

function age(missionId: string, at = OLD): void {
  db.prepare('UPDATE missions SET status_entered_at = ? WHERE id = ?').run(at, missionId);
}

async function serviceCtx() {
  return await dbModule.buildWebappServiceContextForWorkspace('local-workspace');
}

async function statusesOf(projectId: string) {
  const statuses = await listProjectStatuses(projectId);
  const byType = (type: string) => {
    const status = statuses.find(entry => entry.type === type);
    assert.ok(status, `project has a ${type} status`);
    return status;
  };
  return { statuses, byType };
}

test('every status write stamps status_entered_at, and a no-op re-save does not', async () => {
  const project = await createProject({ name: 'Entered at writes' });
  const { byType } = await statusesOf(project.id);
  const mission = await createMission({ projectId: project.id, firstObjective: 'Work' });
  assert.ok(enteredAt(mission.id), 'insert stamps the creation time');

  // PATCH with a new status.
  age(mission.id);
  await updateMission(mission.id, { statusId: byType('execute').id });
  assert.notEqual(enteredAt(mission.id), OLD);

  // PATCH re-saving the same status, and a PATCH of another field.
  age(mission.id);
  await updateMission(mission.id, { statusId: byType('execute').id });
  await updateMission(mission.id, { title: 'Renamed' });
  assert.equal(enteredAt(mission.id), OLD);

  // Service move to review, then a repeated move that changes nothing.
  const ctx = await serviceCtx();
  age(mission.id);
  await moveMissionToReview({ ctx, missionId: mission.id });
  const entered = enteredAt(mission.id);
  assert.notEqual(entered, OLD);
  age(mission.id);
  await moveMissionToReview({ ctx, missionId: mission.id });
  assert.equal(enteredAt(mission.id), OLD);

  // Service move back to execute.
  await moveMissionToExecute({ ctx, missionId: mission.id });
  assert.notEqual(enteredAt(mission.id), OLD);

  // Board reorder: moving into another column stamps; reordering within one does not.
  const next = byType('next');
  age(mission.id);
  await reorderBoardColumn(project.id, { statusId: next.id, orderedMissionIds: [mission.id] });
  assert.notEqual(enteredAt(mission.id), OLD);
  age(mission.id);
  await reorderBoardColumn(project.id, { statusId: next.id, orderedMissionIds: [mission.id] });
  assert.equal(enteredAt(mission.id), OLD);
});

test('moving a mission to another project restamps the time it entered its status', async () => {
  const source = await createProject({ name: 'Entered at source' });
  const target = await createProject({ name: 'Entered at target' });
  const mission = await createMission({ projectId: source.id, firstObjective: 'Work' });
  age(mission.id);
  await updateMission(mission.id, { projectId: target.id });
  assert.notEqual(enteredAt(mission.id), OLD);
});

test('the backfill uses the newest status change, else the insert, else updated_at', async () => {
  const project = await createProject({ name: 'Backfill' });
  const changed = await createMission({ projectId: project.id, firstObjective: 'A' });
  const insertedOnly = await createMission({ projectId: project.id, firstObjective: 'B' });
  const noFeed = await createMission({ projectId: project.id, firstObjective: 'C' });
  const ids = [changed.id, insertedOnly.id, noFeed.id];
  const marks = ids.map(() => '?').join(', ');
  db.prepare(`DELETE FROM entity_changes WHERE entity_id IN (${marks})`).run(...ids);
  db.prepare(`UPDATE missions SET status_entered_at = NULL WHERE id IN (${marks})`).run(...ids);
  db.prepare(`UPDATE missions SET updated_at = ? WHERE id = ?`).run(
    '2026-03-03T03:03:03.000Z',
    noFeed.id
  );
  const insert = db.prepare(
    `INSERT INTO entity_changes (id, workspace_id, project_id, mission_id, entity_type, entity_id,
       operation, changed_fields_json, source, occurred_at)
     VALUES (?, 'local-workspace', ?, ?, 'mission', ?, ?, ?, 'test', ?)`
  );
  const feed: Array<[string, string, string, string]> = [
    [changed.id, 'insert', '[]', '2026-01-01T00:00:00.000Z'],
    [changed.id, 'update', '["status_id","status_type"]', '2026-02-01T00:00:00.000Z'],
    [
      changed.id,
      'update',
      '["status_type","status_id","board_position"]',
      '2026-02-05T00:00:00.000Z'
    ],
    [changed.id, 'update', '["title"]', '2026-02-09T00:00:00.000Z'],
    [insertedOnly.id, 'insert', '[]', '2026-01-02T00:00:00.000Z'],
    [insertedOnly.id, 'update', '["board_position"]', '2026-01-09T00:00:00.000Z']
  ];
  feed.forEach(([id, operation, fields, at], index) =>
    insert.run(`backfill-${index}`, project.id, id, id, operation, fields, at)
  );

  const migration = readFileSync(
    new URL(
      '../database/sqlite/migrations/20261209120000_mission_status_entered_at.sql',
      import.meta.url
    ),
    'utf8'
  );
  const update = migration.slice(migration.indexOf('UPDATE missions'));
  db.exec(update);

  assert.equal(enteredAt(changed.id), '2026-02-05T00:00:00.000Z');
  assert.equal(enteredAt(insertedOnly.id), '2026-01-02T00:00:00.000Z');
  assert.equal(enteredAt(noFeed.id), '2026-03-03T03:03:03.000Z');
});

test('project missions: review newest first with a full total, then execute and next in board order', async () => {
  const project = await createProject({ name: 'Sections' });
  const { byType } = await statusesOf(project.id);
  const review = byType('review');
  const execute = byType('execute');
  const next = byType('next');
  const done = byType('complete');

  const reviewIds: string[] = [];
  for (let index = 0; index < 7; index += 1) {
    const mission = await createMission({
      projectId: project.id,
      title: `Review ${index}`,
      firstObjective: 'R'
    });
    await updateMission(mission.id, { statusId: review.id });
    // Entered review on day index: the highest index is the newest.
    age(mission.id, `2026-05-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`);
    reviewIds.push(mission.id);
  }
  const executeIds: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const mission = await createMission({
      projectId: project.id,
      title: `Execute ${index}`,
      firstObjective: 'E'
    });
    executeIds.push(mission.id);
  }
  await reorderBoardColumn(project.id, {
    statusId: execute.id,
    orderedMissionIds: [executeIds[2]!, executeIds[0]!, executeIds[1]!]
  });
  const nextMission = await createMission({
    projectId: project.id,
    title: 'Next',
    firstObjective: 'N'
  });
  await updateMission(nextMission.id, { statusId: next.id });
  const doneMission = await createMission({
    projectId: project.id,
    title: 'Done',
    firstObjective: 'D'
  });
  await updateMission(doneMission.id, { statusId: done.id });

  const view = (await runProtocolSubcommand('project-missions', {
    flags: { '--project-id': project.id }
  })) as ProjectMissionsView;
  assert.equal(view.kind, 'project_missions');
  assert.deepEqual(
    view.sections.map(section => section.key),
    ['review', 'execute', 'next']
  );
  const [reviewSection, executeSection, nextSection] = view.sections;
  assert.equal(reviewSection!.total, 7);
  assert.deepEqual(
    reviewSection!.missions.map(card => card.id),
    [...reviewIds].reverse().slice(0, 5)
  );
  assert.equal(reviewSection!.nextOffset, 5);
  assert.deepEqual(
    executeSection!.missions.map(card => card.id),
    [executeIds[2], executeIds[0], executeIds[1]]
  );
  assert.equal(executeSection!.nextOffset, null);
  assert.deepEqual(
    nextSection!.missions.map(card => card.id),
    [nextMission.id]
  );
  const excludedComplete = view.excluded.find(entry => entry.type === 'complete');
  assert.equal(excludedComplete?.total, 1);
  assert.ok(
    view.sections.every(section => section.missions.every(card => card.id !== doneMission.id))
  );

  const page = (await runProtocolSubcommand('project-missions', {
    flags: { '--project-id': project.id, '--section': 'review', '--offset': '5' }
  })) as ProjectMissionsView;
  assert.equal(page.sections.length, 1);
  assert.deepEqual(
    page.sections[0]!.missions.map(card => card.id),
    [reviewIds[1], reviewIds[0]]
  );
  assert.equal(page.sections[0]!.nextOffset, null);

  await assert.rejects(
    runProtocolSubcommand('project-missions', {
      flags: { '--project-id': project.id, '--offset': '5' }
    })
  );
});

test('a mission card counts progress from objective states, never from status', async () => {
  const project = await createProject({ name: 'Card' });
  const { byType } = await statusesOf(project.id);
  const mission = await createMission({
    projectId: project.id,
    title: 'Card mission',
    objectives: [
      { instructions: 'First step\nwith detail' },
      { instructions: 'Second step' },
      { instructions: 'Third step' }
    ]
  });
  await updateMission(mission.id, { statusId: byType('complete').id });
  const [first] = mission.objectives;
  db.prepare(`UPDATE objectives SET state = 'complete' WHERE id = ?`).run(first!.id);

  const { card } = (await runProtocolSubcommand('mission-card', {
    flags: { '--mission-id': mission.id }
  })) as { card: MissionCard };
  assert.equal(card.status.type, 'complete');
  assert.deepEqual(card.progress, { completed: 1, total: 3 });
  assert.deepEqual(
    card.objectives.map(objective => objective.label),
    ['First step', 'Second step', 'Third step']
  );
  assert.equal(card.route, `/projects/${project.id}/missions/${mission.id}`);
  assert.ok(!('instructionText' in (card.objectives[0] as object)));
});

test('mission-cards reads several references at once and names the unreadable ones', async () => {
  const project = await createProject({ name: 'Batch' });
  const first = await createMission({ projectId: project.id, firstObjective: 'One' });
  const second = await createMission({ projectId: project.id, firstObjective: 'Two' });
  const read = (refs: unknown) =>
    runProtocolSubcommand('mission-cards', {
      flags: { '--mission-ids-json': JSON.stringify(refs) }
    }) as Promise<MissionCardBatch>;

  const batch = await read([second.displayId, 'coo:999999', first.id, second.displayId]);
  assert.equal(batch.kind, 'mission_card_batch');
  assert.deepEqual(
    batch.cards.map(card => card.id),
    [second.id, first.id]
  );
  assert.deepEqual(batch.missing, [{ ref: 'coo:999999', reason: 'Mission not found: coo:999999' }]);
  const { card } = (await runProtocolSubcommand('mission-card', {
    flags: { '--mission-id': first.id }
  })) as { card: MissionCard };
  assert.deepEqual(batch.cards[1], card);

  const view = (await runProtocolSubcommand('mission-cards', {
    flags: { '--view': 'cards', '--mission-ids-file': '-' },
    fileInputs: { '--mission-ids-file': JSON.stringify([second.displayId, 'coo:999999', first.id]) }
  })) as MissionCardsView;
  assert.deepEqual(view, {
    ...batch,
    kind: 'mission_cards',
    source: 'ids',
    query: null,
    totalMatched: null,
    generatedAt: view.generatedAt
  });

  for (const refs of [[], [''], 'coo:1', Array.from({ length: 26 }, (_, i) => `coo:${i}`)]) {
    await assert.rejects(read(refs), /JSON array/);
  }
});

test('mission-cards across two workspaces returns the cards the single reads return', async () => {
  const { DEFAULT_TEST_ORGANIZATION_ID } = await import('./test-helpers.ts');
  const { createWorkspace } = await import('./workspaces.ts');
  const primary = await createProject({ name: 'Batch primary workspace' });
  const primaryMission = await createMission({ projectId: primary.id, firstObjective: 'Here' });
  const secondary = await createWorkspace({
    organizationId: DEFAULT_TEST_ORGANIZATION_ID,
    name: 'Batch secondary workspace'
  });
  const other = await createProject({ name: 'Batch other workspace', workspaceId: secondary.id });
  const otherMission = await createMission({ projectId: other.id, firstObjective: 'There' });
  await dbModule.setActiveWorkspace(primaryMission.workspaceId);
  assert.notEqual(otherMission.workspaceId, primaryMission.workspaceId);

  const refs = [otherMission.displayId, primaryMission.id];
  const batch = (await runProtocolSubcommand('mission-cards', {
    flags: { '--mission-ids-json': JSON.stringify(refs) }
  })) as MissionCardBatch;
  assert.deepEqual(batch.missing, []);
  const singles: MissionCard[] = [];
  for (const ref of refs) {
    const { card } = (await runProtocolSubcommand('mission-card', {
      flags: { '--mission-id': ref }
    })) as { card: MissionCard };
    singles.push(card);
  }
  assert.deepEqual(batch.cards, singles);
});

test('mission-cards query applies ranked filters and keeps the count before limiting', async () => {
  const project = await createProject({ name: 'Cards search' });
  const { byType } = await statusesOf(project.id);
  for (const suffix of ['Alpha', 'Beta', 'Gamma']) {
    const mission = await createMission({
      projectId: project.id,
      firstObjective: `Cobalt ${suffix}`
    });
    await updateMission(mission.id, {
      title: `Cobalt ${suffix}`,
      statusId: byType(suffix === 'Gamma' ? 'review' : 'execute').id
    });
  }
  const flags = {
    '--project-id': project.id,
    '--query': 'Cobalt',
    '--status': 'execute',
    '--limit': '1'
  };
  const ranked = (await runProtocolSubcommand('search', { flags })) as {
    results: Array<{ id: string }>;
  };
  const view = (await runProtocolSubcommand('mission-cards', {
    flags: { ...flags, '--view': 'cards', '--query': ' Cobalt ' }
  })) as MissionCardsView;
  assert.equal(view.kind, 'mission_cards');
  assert.equal(view.source, 'search');
  assert.equal(view.query, 'Cobalt');
  assert.equal(view.totalMatched, 2);
  assert.deepEqual(
    view.cards.map(card => card.id),
    ranked.results.map(result => result.id)
  );
  assert.equal(view.cards[0]?.url, null);
  assert.deepEqual(view.missing, []);

  for (const invalid of [
    { ...flags },
    { ...flags, '--view': 'unknown' },
    { ...flags, '--view': 'cards', '--limit': '26' },
    { ...flags, '--view': 'cards', '--query': ' ' },
    { ...flags, '--view': 'cards', '--mission-ids-json': '["coo:1"]' }
  ]) {
    await assert.rejects(runProtocolSubcommand('mission-cards', { flags: invalid }), {
      status: 400
    });
  }
});
