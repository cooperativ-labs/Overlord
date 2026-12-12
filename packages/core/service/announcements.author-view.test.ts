import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import {
  flagAnnouncementClaim,
  listAnnouncements,
  postAnnouncement,
  replyToAnnouncement,
  showAnnouncement
} from './announcements.js';
import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { createMissionWithObjectives } from './missions.js';
import { createProject } from './projects.js';
import { attachSession } from './protocol.js';
import { createSeededServiceContext } from './test-helpers.js';
import { createWorkspaceResource } from './workspace-resources.js';

/**
 * The announcement author, the reply author, the retirement reporter and the
 * holder named by a claim conflict are all the same attribution of an
 * objective and its session. This pins the exact output, key order included,
 * at each of the four places.
 */

async function attachObjective(ctx: ServiceContext, projectId: string, title: string) {
  const { mission, objectives } = await createMissionWithObjectives({
    ctx,
    projectId,
    objectives: [{ instructions: `${title} instructions`, title }]
  });
  const objective = objectives[0]!;
  const attached = await attachSession({
    ctx,
    missionId: mission.displayId,
    objectiveId: objective.id,
    agentIdentifier: 'codex',
    connectionMethod: 'cli'
  });
  const session = await ctx.db.get<{ id: string }>(
    `SELECT id FROM agent_sessions WHERE objective_id = ?`,
    [objective.id]
  );
  return {
    sessionKey: attached.sessionKey,
    view: {
      objectiveId: objective.id,
      objectiveDisplayId: `${mission.displayId}.${objective.displayKey}`,
      objectiveTitle: title as string | null,
      missionDisplayId: mission.displayId,
      sessionId: session!.id
    }
  };
}

for (const titled of [true, false]) {
  test(`attributes an objective ${titled ? 'with' : 'without'} a title identically everywhere`, async () => {
    const { db, ctx } = await createSeededServiceContext();
    try {
      const project = await createProject({ ctx, name: 'Author view' });
      const now = new Date().toISOString();
      const workspaceResourceId = await createWorkspaceResource(db, {
        workspaceId: ctx.workspace.id,
        label: 'app',
        now
      });
      await db.run(
        `INSERT INTO project_resources
           (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
            created_at, updated_at, workspace_resource_id)
         VALUES (?, ?, ?, 'app', 'app', 1, 'read_write', 'active', ?, ?, ?)`,
        [randomUUID(), ctx.workspace.id, project.id, now, now, workspaceResourceId]
      );
      const agent = await attachObjective(ctx, project.id, 'Attributed objective');
      const peer = await attachObjective(ctx, project.id, 'Peer objective');
      if (!titled) {
        await db.run(`UPDATE objectives SET title = NULL WHERE id = ?`, [agent.view.objectiveId]);
        agent.view.objectiveTitle = null;
      }
      const expected = JSON.stringify(agent.view);
      const post = (sessionKey: string, version: string) =>
        postAnnouncement(ctx, {
          sessionKey,
          targetBranch: 'main',
          rule: 'Rule',
          expectedChange: 'Change',
          versionClaims: [{ path: 'VERSION', version }]
        });

      // 1. Announcement author, from post, list and show.
      const posted = (await post(agent.sessionKey, '2.0.0')).announcement;
      assert.equal(JSON.stringify(posted.author), expected);
      const listed = await listAnnouncements(ctx, {
        sessionKey: peer.sessionKey,
        targetBranch: 'main'
      });
      assert.equal(JSON.stringify(listed.announcements[0]!.author), expected);

      // 2. Reply author, from reply and from the thread.
      const reply = await replyToAnnouncement(ctx, {
        sessionKey: agent.sessionKey,
        announcementId: posted.announcementId,
        body: 'A note'
      });
      assert.equal(JSON.stringify(reply.reply.author), expected);
      const shown = await showAnnouncement(ctx, {
        sessionKey: peer.sessionKey,
        announcementId: posted.announcementId
      });
      assert.equal(JSON.stringify(shown.announcement.author), expected);
      assert.equal(JSON.stringify(shown.thread.replies[0]!.author), expected);

      // 3. Claim conflict: the holder's display ID and title only.
      await assert.rejects(post(peer.sessionKey, '2.0.0'), (error: unknown) => {
        assert.ok(error instanceof ServiceError, String(error));
        assert.equal(error.code, 'announcement_claim_conflict');
        assert.equal(
          JSON.stringify(error.details),
          JSON.stringify({
            conflicts: [
              {
                kind: 'version',
                path: 'VERSION',
                field: null,
                value: '2.0.0',
                announcementId: posted.announcementId,
                claimId: posted.claims[0]!.claimId,
                objectiveDisplayId: agent.view.objectiveDisplayId,
                objectiveTitle: agent.view.objectiveTitle
              }
            ]
          })
        );
        return true;
      });

      // 4. Retirement reporter, from the flag and from the claim afterwards.
      const peerPost = (await post(peer.sessionKey, '1.0.0')).announcement;
      const flagged = await flagAnnouncementClaim(ctx, {
        sessionKey: agent.sessionKey,
        claimId: peerPost.claims[0]!.claimId,
        expectedRevision: 1,
        targetCommit: 'a'.repeat(40),
        reason: 'stale',
        evidencePath: 'VERSION',
        observedVersion: '1.0.0',
        convention: 'semver_per_change'
      });
      assert.equal(JSON.stringify(flagged.claim.retirement!.reportedBy), expected);
      const retired = await showAnnouncement(ctx, {
        sessionKey: peer.sessionKey,
        announcementId: peerPost.announcementId
      });
      assert.equal(
        JSON.stringify(retired.announcement.claims[0]!.retirement!.reportedBy),
        expected
      );
    } finally {
      await db.close();
    }
  });
}
