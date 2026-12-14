import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ServiceError } from './errors.js';
import { createExecutionRequest } from './execution-requests.js';
import { createMissionWithObjectives, insertObjective } from './missions.js';
import { createProject } from './projects.js';
import { attachSession, deliverSession } from './protocol.js';
import { createIsolatedCheckout } from './test-checkout.js';
import { createSeededServiceContext } from './test-helpers.js';

describe('protocol attach pinning', () => {
  it('records the new executor and reported model through delivery', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Executing Agent' });
    const {
      mission,
      objectives: [planned]
    } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [
        { instructions: 'Execute', agent: 'chatgpt', model: 'planned', reasoningEffort: 'high' }
      ]
    });
    const attached = await attachSession({
      ctx,
      missionId: mission.id,
      agentIdentifier: 'codex',
      modelIdentifier: 'reported',
      objectiveId: planned!.id
    });
    assert.equal(attached.objective.assignedAgent, 'codex');
    assert.equal(attached.objective.model, 'reported');
    assert.equal(attached.objective.reasoningEffort, null);
    const change = await db.get<{ changed_fields_json: string }>(
      `SELECT changed_fields_json FROM entity_changes
        WHERE entity_id = ? AND operation = 'update' ORDER BY entity_revision DESC LIMIT 1`,
      [planned!.id]
    );
    const fields = JSON.parse(change!.changed_fields_json) as string[];
    for (const field of ['assigned_agent', 'model', 'reasoning_effort']) {
      assert.ok(fields.includes(field), field);
    }
    await deliverSession({
      ctx,
      missionId: mission.id,
      sessionKey: attached.sessionKey,
      summary: 'Complete'
    });
    const completed = await db.get(
      `SELECT state, assigned_agent, model FROM objectives WHERE id = ?`,
      [planned!.id]
    );
    assert.deepEqual(completed, { state: 'complete', assigned_agent: 'codex', model: 'reported' });
    await db.close();
  });

  it('keeps the assignment on unidentified attachments and when reusing an older session', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Unidentified Attach' });
    const { mission } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [
        { instructions: 'Execute', agent: 'claude', model: 'planned', reasoningEffort: 'high' }
      ]
    });
    const first = await attachSession({ ctx, missionId: mission.id, agentIdentifier: 'claude' });
    assert.equal(first.objective.model, 'planned');
    assert.equal(first.objective.reasoningEffort, 'high');
    const anonymous = await attachSession({
      ctx,
      missionId: mission.id,
      agentIdentifier: 'hosted-mcp',
      connectionMethod: 'mcp'
    });
    assert.equal(anonymous.objective.assignedAgent, 'claude');
    assert.equal(anonymous.objective.model, 'planned');
    const latest = await attachSession({ ctx, missionId: mission.id, agentIdentifier: 'codex' });
    assert.equal(latest.objective.assignedAgent, 'codex');
    assert.equal(latest.objective.model, null);
    const reused = await attachSession({
      ctx,
      missionId: mission.id,
      existingSessionKey: first.sessionKey,
      agentIdentifier: 'claude'
    });
    assert.equal(reused.objective.assignedAgent, 'codex');
    await db.close();
  });

  it('pins to --objective-id even when rediscovery would pick the draft', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Pin Objective Id' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'First draft' }, { instructions: 'Second draft' }]
    });
    const first = objectives[0]!;
    const second = objectives[1]!;
    assert.equal(first.state, 'draft');
    assert.equal(second.state, 'draft');

    const rediscovered = await attachSession({
      ctx,
      missionId: mission.displayId,
      agentIdentifier: 'cursor'
    });
    assert.equal(rediscovered.objective.id, first.id);

    await db.close();
  });

  it('attach with --objective-id of the later objective never selects the draft', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Pin Later Objective' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Keep me draft' }, { instructions: 'Pin me' }]
    });
    const first = objectives[0]!;
    const second = objectives[1]!;

    const attached = await attachSession({
      ctx,
      missionId: mission.displayId,
      agentIdentifier: 'cursor',
      objectiveId: second.displayId
    });

    assert.equal(attached.objective.id, second.id);
    assert.notEqual(attached.objective.id, first.id);
    assert.match(attached.agentInstructions, /--objective-id/);
    assert.ok(attached.agentInstructions.includes(second.displayId));
    assert.doesNotMatch(attached.agentInstructions, /informational only/);

    await db.close();
  });

  it('pins via execution request when --objective-id is omitted', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Pin Execution Request' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Draft stays' }]
    });
    const first = objectives[0]!;
    const second = await insertObjective({
      ctx,
      missionId: mission.id,
      instructionText: 'Queued second'
    });
    await ctx.db.run(`UPDATE objectives SET state = 'submitted' WHERE id = ?`, [second.id]);

    const request = await createExecutionRequest({
      ctx,
      missionId: mission.id,
      objectiveId: second.id,
      requestedAgent: 'cursor',
      requestedSource: 'test',
      workingDirectory: createIsolatedCheckout('ovld-attach-pin-')
    });
    await db.run(`UPDATE execution_requests SET status = 'launching' WHERE id = ?`, [request.id]);

    const attached = await attachSession({
      ctx,
      missionId: mission.displayId,
      executionRequestId: request.id
    });

    assert.equal(attached.objective.id, second.id);
    assert.notEqual(attached.objective.id, first.id);
    assert.equal(attached.objective.assignedAgent, 'cursor');

    await db.close();
  });

  it('rejects mismatched --objective-id and execution request', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Pin Mismatch' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'First' }]
    });
    const first = objectives[0]!;
    const second = await insertObjective({
      ctx,
      missionId: mission.id,
      instructionText: 'Second'
    });
    await ctx.db.run(`UPDATE objectives SET state = 'submitted' WHERE id = ?`, [second.id]);

    const request = await createExecutionRequest({
      ctx,
      missionId: mission.id,
      objectiveId: second.id,
      requestedAgent: 'cursor',
      requestedSource: 'test',
      workingDirectory: createIsolatedCheckout('ovld-attach-mismatch-')
    });

    await assert.rejects(
      () =>
        attachSession({
          ctx,
          missionId: mission.displayId,
          agentIdentifier: 'cursor',
          objectiveId: first.id,
          executionRequestId: request.id
        }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.status === 409 &&
        error.code === 'execution_request_mismatch'
    );

    await db.close();
  });

  it('rejects a pinned attach that reuses another objective’s session key', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Pin Session Mismatch' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Objective A' }, { instructions: 'Objective B' }]
    });
    const first = objectives[0]!;
    const second = objectives[1]!;

    const sessionA = await attachSession({
      ctx,
      missionId: mission.displayId,
      agentIdentifier: 'cursor',
      objectiveId: first.displayId
    });

    await assert.rejects(
      () =>
        attachSession({
          ctx,
          missionId: mission.displayId,
          agentIdentifier: 'cursor',
          objectiveId: second.displayId,
          existingSessionKey: sessionA.sessionKey
        }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.status === 409 &&
        error.code === 'session_objective_mismatch'
    );

    await db.close();
  });

  it('unpinned re-attach keeps the existing session’s objective', async () => {
    const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
    const project = await createProject({ ctx, name: 'Unpin Reattach' });
    const { mission, objectives } = await createMissionWithObjectives({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Stay on me' }, { instructions: 'Later draft' }]
    });
    const first = objectives[0]!;
    const second = objectives[1]!;

    const sessionA = await attachSession({
      ctx,
      missionId: mission.displayId,
      agentIdentifier: 'cursor',
      objectiveId: first.displayId
    });

    const reattached = await attachSession({
      ctx,
      missionId: mission.displayId,
      agentIdentifier: 'cursor',
      existingSessionKey: sessionA.sessionKey
    });

    assert.equal(reattached.objective.id, first.id);
    assert.notEqual(reattached.objective.id, second.id);
    assert.equal(reattached.sessionKey, sessionA.sessionKey);

    await db.close();
  });
});
