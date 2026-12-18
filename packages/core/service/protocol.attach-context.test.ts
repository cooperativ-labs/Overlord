import assert from 'node:assert/strict';
import { test } from 'node:test';

import { protocolAttachResponseSchema } from '../../contract/src/generated/api.js';

import { listAnnouncements } from './announcements.js';
import { ServiceError } from './errors.js';
import { createMissionWithObjectives } from './missions.js';
import { addProjectResource, createProject } from './projects.js';
import {
  attachSession,
  deliverSession,
  loadMissionContext,
  resumeFollowUp,
  updateSession
} from './protocol.js';
import { createSeededServiceContext } from './test-helpers.js';
import { newId } from './util.js';

test('compact attach preserves mission order, real state and full inspection reads', async () => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const project = await createProject({ ctx, name: 'Compact Context' });
    const text = 'Completed instruction. '.repeat(60).trim();
    const future = 'Still planned. '.repeat(60).trim();
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [
        { instructions: future },
        { instructions: 'Execute current task' },
        { instructions: text },
        { instructions: 'Blank soon' },
        { instructions: future }
      ]
    });
    await db.run("UPDATE objectives SET state = 'complete' WHERE id = ?", [objectives[2]!.id]);
    await db.run("UPDATE objectives SET instruction_text = '' WHERE id = ?", [objectives[3]!.id]);
    for (const connectionMethod of ['cli', 'mcp']) {
      const attached = await attachSession({
        ctx,
        missionId: mission.id,
        objectiveId: objectives[1]!.id,
        connectionMethod
      });
      assert.equal(protocolAttachResponseSchema.safeParse(attached).success, true);
      assert.equal(Object.keys(attached)[0], 'agentInstructions');
      for (const key of ['history', 'previousObjectives', 'futureObjectives']) {
        assert.equal(key in attached, false, key);
      }
      assert.deepEqual(
        attached.objectives.map(o => [o.displayId, o.state]),
        [
          [objectives[0]!.displayId, 'draft'],
          [objectives[2]!.displayId, 'complete'],
          [objectives[4]!.displayId, 'draft']
        ]
      );
      assert.deepEqual(Object.keys(attached.objectives[0]!), ['displayId', 'state', 'objective']);
      assert.equal(attached.objectives[0]!.objective, future);
      assert.equal(attached.objectives[2]!.objective, future);
      assert.ok(attached.objectives[1]!.objective.length <= 600);
      assert.ok(attached.objectives[1]!.objective.endsWith('… [truncated]'));
      assert.match(attached.agentInstructions, /`directives`/);
      assert.match(attached.agentInstructions, /`objectives`/);
      assert.match(attached.agentInstructions, /use `OVERLORD_TMPDIR` for task scratch files/);
      assert.match(
        attached.agentInstructions,
        /create and use `\.overlord\/tmp\/` at the checkout root/
      );
    }
    const full = await loadMissionContext({
      ctx,
      missionId: mission.id,
      objectiveId: objectives[2]!.id
    });
    assert.equal(full.objective.objective, text);
    assert.ok(Array.isArray(full.history));
    assert.equal(full.previousObjectives[0]!.objective, future);
  } finally {
    await db.close();
  }
});

test('fresh follow-up sessions receive the latest current-objective directions before the event limit', async () => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const project = await createProject({ ctx, name: 'Follow-up Directions' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Current' }, { instructions: 'Sibling' }]
    });
    await db.run("UPDATE objectives SET state = 'complete' WHERE id = ?", [objectives[1]!.id]);
    const first = await attachSession({
      ctx,
      missionId: mission.id,
      objectiveId: objectives[0]!.id
    });
    await deliverSession({
      ctx,
      missionId: mission.id,
      sessionKey: first.sessionKey,
      summary: 'Delivered.'
    });
    const add = async (index: number, type: string, objectiveId: string | null) => {
      await db.run(
        `INSERT INTO mission_events
        (id, workspace_id, project_id, mission_id, objective_id, type, phase, summary, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'execute', ?, 'cli', ?)`,
        [
          newId(),
          ctx.workspace.id,
          project.id,
          mission.id,
          objectiveId,
          type,
          `Direction ${index}`,
          new Date(Date.UTC(2026, 10, 17, 12, 0, index)).toISOString()
        ]
      );
    };
    // More than the legacy 100-event window of execute updates, plus newer irrelevant rows.
    for (let i = 0; i < 110; i++) await add(i, 'update', objectives[0]!.id);
    const types = ['user_follow_up', 'decision', 'discussion_summary'];
    for (let i = 110; i < 122; i++) await add(i, types[i % 3]!, objectives[0]!.id);
    await add(122, 'user_follow_up', objectives[1]!.id);
    await add(123, 'decision', null);
    await add(124, 'update', objectives[0]!.id);
    for (const connectionMethod of ['cli', 'mcp']) {
      const resumed = await resumeFollowUp({
        ctx,
        missionId: mission.id,
        objectiveId: objectives[0]!.id,
        connectionMethod
      });
      assert.deepEqual(
        resumed.directives.map(d => d.summary),
        Array.from({ length: 10 }, (_, i) => `Direction ${121 - i}`)
      );
      assert.ok(
        resumed.directives.every(d => d.objectiveId === objectives[0]!.id && types.includes(d.type))
      );
      assert.equal('history' in resumed, false);
      assert.ok(resumed.missionSummary);
      assert.match(resumed.agentInstructions, /use `OVERLORD_TMPDIR` for task scratch files/);
      const attached = await attachSession({
        ctx,
        missionId: mission.id,
        existingSessionKey: resumed.sessionKey,
        connectionMethod
      });
      assert.equal('history' in attached, false);
      assert.deepEqual(attached.directives, resumed.directives);
      await deliverSession({
        ctx,
        missionId: mission.id,
        sessionKey: resumed.sessionKey,
        summary: 'Follow-up delivered.'
      });
      if (connectionMethod === 'mcp') {
        await assert.rejects(
          updateSession({
            ctx,
            missionId: mission.id,
            sessionKey: resumed.sessionKey,
            summary: 'Attempt to update after delivery.'
          }),
          (error: unknown) =>
            error instanceof ServiceError &&
            error.code === 'invalid_session' &&
            error.message.includes('ask them to start follow-up work from Overlord') &&
            !error.message.includes('ovld protocol')
        );
      }
    }
  } finally {
    await db.close();
  }
});

test('fixed five-objective attach fixture fits 12000 response / 6500 instruction character budgets', async t => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const project = await createProject({ ctx, name: 'Size Budget' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: Array.from({ length: 5 }, (_, i) => ({
        instructions: `Task ${i}. ` + 'Details. '.repeat(i === 2 ? 10 : 150)
      }))
    });
    await db.run("UPDATE objectives SET state = 'complete' WHERE id IN (?, ?)", [
      objectives[0]!.id,
      objectives[4]!.id
    ]);
    for (const connectionMethod of ['cli', 'mcp']) {
      const attached = await attachSession({
        ctx,
        missionId: mission.id,
        objectiveId: objectives[2]!.id,
        connectionMethod
      });
      const cue = attached.agentInstructions
        .split('\n')
        .filter(line => line.includes('suggest follow-up beyond the current objective'));
      assert.equal(cue.length, 1);
      const surfaces =
        connectionMethod === 'mcp'
          ? ['overlord_update_session', 'overlord_deliver_session']
          : ['ovld protocol update --help', 'ovld protocol deliver --help'];
      for (const surface of surfaces) assert.ok(cue[0]!.includes(surface), surface);
      assert.doesNotMatch(attached.agentInstructions, /In change, state the observed problem/);
      const responseSize = JSON.stringify(attached).length;
      const instructionSize = attached.agentInstructions.length;
      t.diagnostic(
        `${connectionMethod}: response ${responseSize}, instructions ${instructionSize} characters`
      );
      assert.ok(responseSize <= 12000, `response: ${responseSize}`);
      assert.ok(instructionSize <= 6500, `instructions: ${instructionSize}`);
    }
  } finally {
    await db.close();
  }
});

const BOARD_ACTIONS = ['list', 'post', 'show', 'reply', 'update', 'flag-claim'];

function assertBoardGuidance(instructions: string, connectionMethod: string, label: string) {
  assert.match(instructions, /## Contract announcement board/, label);
  const mcp = connectionMethod === 'mcp';
  for (const action of BOARD_ACTIONS) {
    const name = mcp
      ? `overlord_announcement_${action.replace('-', '_')}`
      : `ovld protocol announcement-${action}`;
    assert.ok(instructions.includes(name), `${label}: ${name}`);
  }
  if (mcp) assert.doesNotMatch(instructions, /\bovld\b|--[a-z]/, label);
  else assert.doesNotMatch(instructions, /overlord_announcement_/, label);
  for (const rule of [
    /early/,
    /Before finalizing, list again/,
    /Describe expected decisions even when the repository has no ADRs/,
    /version file \(and field when needed\) or ADR directory relative to the repository root/,
    /concrete conflict, question or answer/,
    /decisive target-commit evidence immediately retires that reservation/,
    /observation is uncertain/,
    /Clarify contradictory decisions in the thread/,
    /raise one blocking question/,
    /Reference the question in the thread/,
    /Pause dependent work and continue independent work/
  ]) {
    assert.match(instructions, rule, label);
  }
  assert.ok(
    instructions.includes(mcp ? 'ask it in this conversation' : '`ovld protocol ask`'),
    label
  );
}

test('attach and resume-follow-up give board guidance in each connection wording', async () => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const project = await createProject({ ctx, name: 'Board Guidance' });
    await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: '/tmp/board-guidance-app',
      resourceKey: 'app',
      isPrimary: true
    });
    for (const connectionMethod of ['cli', 'mcp']) {
      const { mission, objectives } = await createMissionWithObjectives({
        ctx,
        projectId: project.id,
        objectives: [{ instructions: `Change the contract over ${connectionMethod}` }]
      });
      const target = { ctx, missionId: mission.id, objectiveId: objectives[0]!.id };
      const attached = await attachSession({ ...target, connectionMethod });
      assertBoardGuidance(attached.agentInstructions, connectionMethod, 'attach');
      assert.match(attached.agentInstructions, /Board resource: `app`, selected automatically/);
      const reattached = await attachSession({
        ctx,
        missionId: mission.id,
        existingSessionKey: attached.sessionKey,
        connectionMethod
      });
      assertBoardGuidance(reattached.agentInstructions, connectionMethod, 'reattach');
      const read = await loadMissionContext(target);
      assert.doesNotMatch(read.agentInstructions, /announcement/);
      await deliverSession({
        ctx,
        missionId: mission.id,
        sessionKey: attached.sessionKey,
        summary: 'Delivered.'
      });
      const resumed = await resumeFollowUp({ ...target, connectionMethod });
      assertBoardGuidance(resumed.agentInstructions, connectionMethod, 'resume-follow-up');
    }
  } finally {
    await db.close();
  }
});

test('board guidance names the resource to select and is absent without one', async () => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const bare = await createProject({ ctx, name: 'No Resources' });
    const linked = await createProject({ ctx, name: 'Two Resources' });
    for (const [key, isPrimary] of [
      ['web', true],
      ['api', false]
    ] as const) {
      await addProjectResource({
        ctx,
        projectId: linked.id,
        directoryPath: `/tmp/board-guidance-${key}`,
        resourceKey: key,
        isPrimary
      });
    }
    for (const connectionMethod of ['cli', 'mcp']) {
      const attach = async (projectId: string) => {
        const { mission, objectives } = await createMissionWithObjectives({
          ctx,
          projectId,
          objectives: [{ instructions: 'Work' }]
        });
        return await attachSession({
          ctx,
          missionId: mission.id,
          objectiveId: objectives[0]!.id,
          connectionMethod
        });
      };
      assert.doesNotMatch((await attach(bare.id)).agentInstructions, /announcement/);
      const { agentInstructions } = await attach(linked.id);
      assert.ok(
        agentInstructions.includes(
          connectionMethod === 'mcp' ? '`resourceKey: "<key>"`' : '`--resource-key <key>`'
        )
      );
      assert.match(agentInstructions, /This project links several boards.*`web`, `api`\./);
    }
  } finally {
    await db.close();
  }
});

test('a stale objective resource requires an explicit board even when only one remains', async () => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  try {
    const project = await createProject({ ctx, name: 'Renamed Board' });
    const resource = await addProjectResource({
      ctx,
      projectId: project.id,
      directoryPath: '/tmp/board-guidance-renamed',
      resourceKey: 'renamed'
    });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Work' }]
    });
    const objectiveId = objectives[0]!.id;
    await db.run('UPDATE objectives SET resource_key = ? WHERE id = ?', ['old', objectiveId]);

    for (const connectionMethod of ['cli', 'mcp']) {
      const { sessionKey, agentInstructions } = await attachSession({
        ctx,
        missionId: mission.id,
        objectiveId,
        connectionMethod
      });
      assert.match(agentInstructions, /objective's board resource `old` is no longer linked/);
      assert.doesNotMatch(agentInstructions, /selected automatically/);
      assert.ok(
        agentInstructions.includes(
          connectionMethod === 'mcp' ? '`resourceKey: "renamed"`' : '`--resource-key renamed`'
        )
      );

      const input = { sessionKey, targetBranch: 'main' };
      await assert.rejects(listAnnouncements(ctx, input), {
        code: 'announcement_resource_not_found',
        status: 404
      });
      const listed = await listAnnouncements(ctx, { ...input, resourceKey: 'renamed' });
      const row = await db.get<{ workspace_resource_id: string }>(
        'SELECT workspace_resource_id FROM project_resources WHERE id = ?',
        [resource.id]
      );
      assert.ok(row?.workspace_resource_id);
      assert.equal(listed.board.workspaceResourceId, row.workspace_resource_id);
      assert.equal(listed.board.resourceKey, 'renamed');
    }
  } finally {
    await db.close();
  }
});
