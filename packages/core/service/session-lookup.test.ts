import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { listAnnouncements } from './announcements.js';
import { readDeliverySummaryContext } from './delivery-summary-publication.js';
import { ServiceError } from './errors.js';
import { createMissionWithObjectives } from './missions.js';
import { addProjectResource, createProject } from './projects.js';
import {
  attachSession,
  closeAgentMissionItems,
  deliverSession,
  heartbeatSession,
  readAgentMissionItems,
  readAgentProjectItems
} from './protocol.js';
import { readReportDraft } from './report-draft.js';
import { resolveSessionByKey } from './session-lookup.js';
import { createSeededServiceContext } from './test-helpers.js';

/**
 * Every session-key check goes through `resolveSessionByKey` (coo:1486). Each
 * caller is pinned here for a live, an ended, a missing and a mismatched key.
 */

const GENERIC = 'Invalid or expired session key';
const MISSING_KEY = 'sess_not_a_real_key';

async function setup({ deliver = false, connectionMethod = 'cli' } = {}) {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  const project = await createProject({ ctx, name: 'Session Lookup' });
  await addProjectResource({
    ctx,
    projectId: project.id,
    resourceKey: 'primary',
    directoryPath: '/tmp/session-lookup',
    isPrimary: true
  });
  const { mission, objectives } = await createMissionWithObjectives({
    ctx,
    projectId: project.id,
    objectives: [{ instructions: 'First' }, { instructions: 'Second' }]
  });
  const other = await createMissionWithObjectives({
    ctx,
    projectId: project.id,
    objectives: [{ instructions: 'Elsewhere' }]
  });
  await db.run(`UPDATE objectives SET state = 'submitted' WHERE id = ?`, [objectives[0]!.id]);
  const { sessionKey } = await attachSession({
    ctx,
    missionId: mission.id,
    objectiveId: objectives[0]!.id,
    connectionMethod
  });
  const delivered = deliver
    ? await deliverSession({ ctx, missionId: mission.id, sessionKey, summary: 'Done.' })
    : null;
  return {
    db,
    ctx,
    mission,
    otherMission: other.mission,
    first: objectives[0]!,
    second: objectives[1]!,
    sessionKey,
    delivered
  };
}

function refused(message: string | RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof ServiceError, String(error));
    assert.equal(error.code, 'invalid_session');
    assert.equal(error.status, 401);
    if (typeof message === 'string') assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  };
}

async function refusalMessage(promise: Promise<unknown>): Promise<string> {
  let message = '';
  await assert.rejects(promise, (error: unknown) => {
    message = (error as ServiceError).message;
    return true;
  });
  return message;
}

describe('protocol session commands', () => {
  it('accept a live key and refuse a missing or foreign-mission one', async () => {
    const { db, ctx, mission, otherMission, sessionKey } = await setup();
    await heartbeatSession({ ctx, missionId: mission.id, sessionKey });
    await readAgentMissionItems({ ctx, missionId: mission.id, sessionKey });
    await assert.rejects(
      heartbeatSession({ ctx, missionId: mission.id, sessionKey: MISSING_KEY }),
      refused(GENERIC)
    );
    await assert.rejects(
      heartbeatSession({ ctx, missionId: otherMission.id, sessionKey }),
      refused('Session key does not match mission')
    );
    await assert.rejects(
      closeAgentMissionItems({
        ctx,
        missionId: otherMission.id,
        sessionKey,
        closeItems: [{ id: 'item', status: 'done', reason: 'x' }]
      }),
      refused('Session key does not match mission')
    );
    await assert.rejects(
      readAgentProjectItems({ ctx, missionId: otherMission.id, sessionKey }),
      refused('Discovery requires a live matching attached session')
    );
    await assert.rejects(
      attachSession({ ctx, missionId: otherMission.id, existingSessionKey: sessionKey }),
      refused('Session key belongs to a different mission')
    );
    await db.close();
  });

  it('refuses a key of another objective on attach', async () => {
    const { db, ctx, mission, second, sessionKey } = await setup();
    await assert.rejects(
      attachSession({
        ctx,
        missionId: mission.id,
        objectiveId: second.id,
        existingSessionKey: sessionKey
      }),
      (error: unknown) =>
        error instanceof ServiceError && error.code === 'session_objective_mismatch'
    );
    await db.close();
  });

  it('answers a key that ended at delivery with the recovery hint', async () => {
    const { db, ctx, mission, otherMission, first, sessionKey } = await setup({ deliver: true });
    await assert.rejects(
      heartbeatSession({ ctx, missionId: mission.id, sessionKey }),
      refused(
        new RegExp(
          `^This protocol session ended at delivery\\..*resume-follow-up --mission-id ${mission.displayId} --objective-id ${first.displayId.replace('.', '\\.')}`
        )
      )
    );
    await assert.rejects(
      heartbeatSession({ ctx, missionId: otherMission.id, sessionKey }),
      refused(GENERIC)
    );
    await db.close();
  });
});

describe('announcement board', () => {
  it('accepts a live key and refuses a missing or mismatched one', async () => {
    const { db, ctx, mission, otherMission, first, second, sessionKey } = await setup();
    const board = await listAnnouncements(ctx, {
      sessionKey,
      missionRef: mission.displayId,
      objectiveRef: first.displayId,
      targetBranch: 'main'
    });
    assert.equal(board.total, 0);
    await assert.rejects(
      listAnnouncements(ctx, { sessionKey: MISSING_KEY, targetBranch: 'main' }),
      refused(GENERIC)
    );
    await assert.rejects(
      listAnnouncements(ctx, {
        sessionKey,
        missionRef: otherMission.displayId,
        targetBranch: 'main'
      }),
      refused('Session key does not match mission')
    );
    for (const objectiveRef of [second.displayId, `${mission.displayId}.zzzz`]) {
      await assert.rejects(
        listAnnouncements(ctx, { sessionKey, objectiveRef, targetBranch: 'main' }),
        refused('Objective does not match session')
      );
    }
    await db.close();
  });

  it('gives the protocol error and recovery hint for a key that ended at delivery', async () => {
    const { db, ctx, mission, otherMission, first, second, sessionKey } = await setup({
      deliver: true
    });
    const protocol = await refusalMessage(
      heartbeatSession({ ctx, missionId: mission.id, sessionKey })
    );
    assert.match(protocol, /ended at delivery/);
    for (const refs of [
      {},
      { missionRef: mission.displayId, objectiveRef: first.displayId }
    ] as const) {
      await assert.rejects(
        listAnnouncements(ctx, { sessionKey, ...refs, targetBranch: 'main' }),
        refused(protocol)
      );
    }
    await assert.rejects(
      listAnnouncements(ctx, { sessionKey, connectionMethod: 'mcp', targetBranch: 'main' }),
      refused(/ask them to start follow-up work from Overlord/)
    );
    for (const refs of [
      { missionRef: otherMission.displayId },
      { missionRef: 'coo:999999' },
      { objectiveRef: second.displayId }
    ]) {
      await assert.rejects(
        listAnnouncements(ctx, { sessionKey, ...refs, targetBranch: 'main' }),
        refused(GENERIC)
      );
    }
    await db.close();
  });

  it('gives the generic error for a key that ended without delivering', async () => {
    const { db, ctx, sessionKey } = await setup({ deliver: true });
    await db.run(`UPDATE agent_sessions SET delivery_state = 'not_delivered'`);
    await assert.rejects(
      listAnnouncements(ctx, { sessionKey, targetBranch: 'main' }),
      refused(GENERIC)
    );
    await db.close();
  });

  it('gives no hint once the objective has left complete', async () => {
    const { db, ctx, first, sessionKey } = await setup({ deliver: true });
    await db.run(`UPDATE objectives SET state = 'executing' WHERE id = ?`, [first.id]);
    await assert.rejects(
      listAnnouncements(ctx, { sessionKey, targetBranch: 'main' }),
      refused(GENERIC)
    );
    await db.close();
  });
});

describe('report draft read', () => {
  it('accepts a live or ended key and refuses a missing or foreign-mission one', async () => {
    for (const deliver of [false, true]) {
      const { db, ctx, mission, otherMission, sessionKey } = await setup({ deliver });
      const read = await readReportDraft({ ctx, missionId: mission.id, sessionKey });
      assert.equal(read.revision, 0);
      await assert.rejects(
        readReportDraft({ ctx, missionId: mission.id, sessionKey: MISSING_KEY }),
        refused(GENERIC)
      );
      await assert.rejects(
        readReportDraft({ ctx, missionId: otherMission.id, sessionKey }),
        refused(GENERIC)
      );
      await db.close();
    }
  });
});

describe('delivery summary publication', () => {
  it('accepts only the delivered session of the delivered objective', async () => {
    const { db, ctx, mission, second, sessionKey, delivered } = await setup({ deliver: true });
    const target = { ctx, missionId: mission.id, deliveryId: delivered!.deliveryId };
    const context = await readDeliverySummaryContext({ ...target, sessionKey });
    assert.ok(context);
    await assert.rejects(
      readDeliverySummaryContext({ ...target, sessionKey: MISSING_KEY }),
      refused(GENERIC)
    );
    await db.run(`UPDATE objectives SET state = 'submitted' WHERE id = ?`, [second.id]);
    const live = await attachSession({ ctx, missionId: mission.id, objectiveId: second.id });
    await assert.rejects(
      readDeliverySummaryContext({ ...target, sessionKey: live.sessionKey }),
      refused(GENERIC)
    );
    await db.close();
  });
});

describe('resolveSessionByKey', () => {
  it('returns an ended session only when the caller allows it', async () => {
    const { db, ctx, sessionKey } = await setup({ deliver: true });
    const session = await resolveSessionByKey(ctx, sessionKey, { includeEnded: true });
    assert.equal(session.delivery_state, 'delivered');
    await assert.rejects(resolveSessionByKey(ctx, sessionKey), refused(/ended at delivery/));
    await db.close();
  });
});
