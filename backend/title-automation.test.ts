import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = mkdtempSync(path.join(tmpdir(), 'overlord-default-title-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });
delete process.env.OPENROUTER_API_KEY;

const { requireDatabaseClient } = await import('./db.ts');
const repo = await import('./repository.ts');
const { generateMissionTitleNow } = await import('./automation/title-automation.ts');

const project = await repo.createProject({ name: 'Default titles' });

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function titleRow(table: 'missions' | 'objectives', id: string) {
  const columns = table === 'objectives' ? 'title, title_source' : 'title';
  const row = await requireDatabaseClient().get<{ title: string; title_source?: string }>(
    `SELECT ${columns} FROM ${table} WHERE id = ?`,
    [id]
  );
  assert.ok(row);
  return { ...row };
}

// Within the model threshold, so the later title step is the local fallback.
const SHORT = `## Fix the flaky login test\n${'and keep the retries '.repeat(3)}`.trim();
const WIDE = `${'word '.repeat(19)}end`; // one line, over 80 and at most 100 characters

test('the mission title fallback returns the title the mission was created with', async () => {
  for (const [instruction, expected] of [
    [SHORT, 'Fix the flaky login test'],
    [WIDE, `${WIDE.slice(0, 77)}...`]
  ] as const) {
    const mission = await repo.createMission({
      projectId: project.id,
      firstObjective: instruction
    });
    assert.equal((await titleRow('missions', mission.id)).title, expected);

    const fallback = await generateMissionTitleNow({
      missionId: mission.id,
      projectId: project.id,
      instructionText: instruction
    });

    assert.equal(fallback, expected);
    assert.equal((await titleRow('missions', mission.id)).title, expected);
  }
});

test('an instruction edit retitles by the same rule that titled the objective', async () => {
  const mission = await repo.createMission({ projectId: project.id, firstObjective: 'Plan it' });
  const objective = await repo.createObjective({ missionId: mission.id, instructionText: SHORT });
  assert.deepEqual(await titleRow('objectives', objective.id), {
    title: 'Fix the flaky login test',
    title_source: 'generated'
  });

  await repo.updateObjective(objective.id, { instructionText: `${SHORT}\nOne more detail.` });

  assert.deepEqual(await titleRow('objectives', objective.id), {
    title: 'Fix the flaky login test',
    title_source: 'generated'
  });
});

test('an objective titled under an old rule keeps its title and source', async () => {
  const mission = await repo.createMission({ projectId: project.id, firstObjective: 'Plan it' });
  // The whole-text fallback and the unstripped heading are what older builds stored.
  for (const [oldTitle, source] of [
    [SHORT, 'generated'],
    ['## Fix the flaky login test', 'generated'],
    ['## Fix the flaky login test', 'agent'],
    ['A name a person chose', 'user']
  ] as const) {
    const objective = await repo.createObjective({ missionId: mission.id, instructionText: SHORT });
    await requireDatabaseClient().run(
      'UPDATE objectives SET title = ?, title_source = ? WHERE id = ?',
      [oldTitle, source, objective.id]
    );

    await repo.updateObjective(objective.id, { instructionText: SHORT });
    await repo.updateObjective(objective.id, { state: 'submitted' });

    assert.deepEqual(await titleRow('objectives', objective.id), {
      title: oldTitle,
      title_source: source
    });
  }
});
