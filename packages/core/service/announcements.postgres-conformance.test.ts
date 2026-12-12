import {
  bindBool,
  createPostgresClient,
  createSqliteClient,
  type DatabaseClient,
  migratePostgres,
  openInMemoryDatabase
} from '@overlord/database';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  type AnnouncementView,
  flagAnnouncementClaim,
  listAnnouncements,
  normalizeRepositoryPath,
  postAnnouncement,
  replyToAnnouncement,
  showAnnouncement,
  updateAnnouncement
} from './announcements.js';
import { createServiceContext, type ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { createMissionWithObjectives } from './missions.js';
import { createProject } from './projects.js';
import { attachSession } from './protocol.js';
import { seedServiceOperator } from './test-helpers.js';
import { createWorkspaceResource } from './workspace-resources.js';

/**
 * Announcement board storage and Protocol operations (coo:1478, ADR 0134) on
 * both adapters: Postgres runs when `TEST_DATABASE_URL` is set
 * (`yarn test:conformance`), SQLite always. Postgres uses a connection pool so
 * the concurrency cases really race on separate connections.
 */

const WS_A = 'local-workspace';
const WS_B = 'other-workspace';

type Handle = { client: DatabaseClient; teardown: () => Promise<void> };
type Factory = { label: string; create: () => Promise<Handle> };

async function seedWorkspaces(client: DatabaseClient): Promise<void> {
  await seedServiceOperator({ db: client, workspaceId: WS_A });
  await seedServiceOperator({
    db: client,
    workspaceId: WS_B,
    profileId: 'other-user',
    workspaceUserId: 'other-workspace-user'
  });
}

const factories: Factory[] = [
  {
    label: 'sqlite',
    create: async () => {
      const client = createSqliteClient(openInMemoryDatabase());
      await seedWorkspaces(client);
      return { client, teardown: () => client.close() };
    }
  }
];
const connectionString = process.env.TEST_DATABASE_URL?.trim();
if (connectionString) {
  factories.push({
    label: 'postgres',
    create: async () => {
      const pg = await import('pg');
      const Pool = (pg.default ?? pg).Pool;
      const schema = `ovld_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const pool = new Pool({
        connectionString,
        max: 8,
        options: `-c search_path=${schema},public`
      });
      const client = createPostgresClient(pool, { ownsPool: true });
      await migratePostgres(client);
      await seedWorkspaces(client);
      return {
        client,
        teardown: async () => {
          await client.close();
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        }
      };
    }
  });
} else {
  console.log('SKIP postgres announcement conformance: TEST_DATABASE_URL is not set');
}

async function insertResource(
  ctx: ServiceContext,
  {
    projectId,
    key,
    isPrimary = true,
    workspaceResourceId = null
  }: { projectId: string; key: string; isPrimary?: boolean; workspaceResourceId?: string | null }
): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const identity =
    workspaceResourceId ??
    (await createWorkspaceResource(ctx.db, {
      workspaceId: ctx.workspace.id,
      label: key,
      now
    }));
  await ctx.db.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
        created_at, updated_at, workspace_resource_id)
     VALUES (?, ?, ?, ?, ?, ?, 'read_write', 'active', ?, ?, ?)`,
    [
      id,
      ctx.workspace.id,
      projectId,
      key,
      key,
      bindBool(ctx.db.dialect, isPrimary),
      now,
      now,
      identity
    ]
  );
  return identity;
}

type Agent = {
  sessionKey: string;
  objectiveId: string;
  displayId: string;
  missionDisplayId: string;
};

async function attachAgent(
  ctx: ServiceContext,
  projectId: string,
  title: string,
  connectionMethod: 'cli' | 'mcp' = 'cli'
): Promise<Agent> {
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
    connectionMethod
  });
  return {
    sessionKey: attached.sessionKey,
    objectiveId: objective.id,
    displayId: `${mission.displayId}.${objective.displayKey}`,
    missionDisplayId: mission.displayId
  };
}

async function rejectsWithCode(
  promise: Promise<unknown>,
  code: string,
  status: number
): Promise<ServiceError> {
  let caught: ServiceError | undefined;
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ServiceError, String(error));
    assert.equal(error.code, code, error.message);
    assert.equal(error.status, status);
    caught = error;
    return true;
  });
  return caught!;
}

type Board = {
  ctxA: ServiceContext;
  ctxB: ServiceContext;
  shared: string;
  alpha: Agent;
  beta: Agent;
  gamma: Agent;
  unrelated: Agent;
  foreign: Agent;
};

/**
 * Two projects linked to one repository identity (alpha's and gamma's objectives
 * in project A, beta's in project B), an unrelated project in the same
 * workspace, and a project in another workspace.
 */
async function seedBoard(client: DatabaseClient): Promise<Board> {
  const ctxA = await createServiceContext({ db: client, source: 'protocol' });
  const ctxB: ServiceContext = {
    ...ctxA,
    workspace: { id: WS_B, slug: WS_B, name: 'Other' },
    actorWorkspaceUserId: 'other-workspace-user'
  };
  const projectA = await createProject({ ctx: ctxA, name: `Alpha ${randomUUID()}` });
  const projectB = await createProject({ ctx: ctxA, name: `Beta ${randomUUID()}` });
  const projectC = await createProject({ ctx: ctxA, name: `Unrelated ${randomUUID()}` });
  const projectD = await createProject({ ctx: ctxB, name: `Foreign ${randomUUID()}` });
  const shared = await insertResource(ctxA, { projectId: projectA.id, key: 'app' });
  // Project B calls the same repository `service`; only the explicit link joins them.
  await insertResource(ctxA, {
    projectId: projectB.id,
    key: 'service',
    workspaceResourceId: shared
  });
  // Same key, unrelated repository: never the same board.
  await insertResource(ctxA, { projectId: projectC.id, key: 'app' });
  await insertResource(ctxB, { projectId: projectD.id, key: 'app' });
  return {
    ctxA,
    ctxB,
    shared,
    alpha: await attachAgent(ctxA, projectA.id, 'Alpha contract change'),
    gamma: await attachAgent(ctxA, projectA.id, 'Gamma contract change', 'mcp'),
    beta: await attachAgent(ctxA, projectB.id, 'Beta contract change'),
    unrelated: await attachAgent(ctxA, projectC.id, 'Unrelated change'),
    foreign: await attachAgent(ctxB, projectD.id, 'Foreign change')
  };
}

const VERSION_FILE = 'contract/VERSION';
const ADR_DIR = 'contract/decisions';

function versionClaim(version: string, path = VERSION_FILE, field?: string) {
  return { path, version, ...(field ? { field } : {}) };
}

function adrClaim(number: number | string, path = ADR_DIR) {
  return {
    path,
    number,
    title: `Decision ${number}`,
    expectedDecision: `Adopt decision ${number}`
  };
}

function claimOf(view: AnnouncementView, kind: 'version' | 'adr') {
  const claim = view.claims.find(candidate => candidate.kind === kind);
  assert.ok(claim, `missing ${kind} claim`);
  return claim;
}

const COMMIT = 'a'.repeat(40);
const COMMIT_256 = 'B'.repeat(64);

/** End every session of an objective, as delivery or a stopped agent would. */
async function endSessions(ctx: ServiceContext, agent: Agent): Promise<void> {
  await ctx.db.run(`UPDATE agent_sessions SET ended_at = ? WHERE objective_id = ?`, [
    new Date().toISOString(),
    agent.objectiveId
  ]);
}

/** A replacement session of the same objective. */
async function reattach(ctx: ServiceContext, agent: Agent): Promise<Agent> {
  const attached = await attachSession({
    ctx,
    missionId: agent.missionDisplayId,
    objectiveId: agent.objectiveId,
    agentIdentifier: 'claude',
    connectionMethod: 'cli'
  });
  return { ...agent, sessionKey: attached.sessionKey };
}

describe('repository path normalization', () => {
  it('treats ./, repeated, trailing and backslash separators as one sequence', () => {
    assert.equal(normalizeRepositoryPath('./docs//decisions/', 'p'), 'docs/decisions');
    assert.equal(normalizeRepositoryPath('docs\\decisions', 'p'), 'docs/decisions');
    assert.throws(() => normalizeRepositoryPath('/etc/VERSION', 'p'), /relative/);
    assert.throws(() => normalizeRepositoryPath('C:/repo/VERSION', 'p'), /relative/);
    assert.throws(() => normalizeRepositoryPath('a/../VERSION', 'p'), /\.\./);
  });
});

for (const factory of factories) {
  describe(`announcement board (${factory.label})`, () => {
    it('shares a board across linked projects and isolates everything else', async () => {
      const { client, teardown } = await factory.create();
      try {
        const board = await seedBoard(client);
        const { ctxA, ctxB, alpha, beta, gamma, unrelated, foreign } = board;
        const posted = await postAnnouncement(ctxA, {
          sessionKey: alpha.sessionKey,
          targetBranch: 'refs/heads/main',
          rule: 'protocol.md "Announcement board"',
          expectedChange: 'Add announcement commands',
          expectedDecision: 'Boards are per resource and branch',
          versionClaims: [versionClaim('182.33.0')],
          adrClaims: [adrClaim(134)]
        });
        const view = posted.announcement;
        assert.equal(posted.replayed, false);
        assert.equal(view.revision, 1);
        assert.equal(view.board.targetBranch, 'main');
        assert.equal(view.board.workspaceResourceId, board.shared);
        assert.equal(view.author.objectiveDisplayId, alpha.displayId);
        assert.equal(view.author.objectiveTitle, 'Alpha contract change');
        assert.equal(view.claims.length, 2);
        assert.equal(claimOf(view, 'adr').number, 134);
        assert.match(view.actions.show, /^ovld protocol announcement-show --announcement-id /);
        assert.match(view.actions.update!, /--expected-revision 1$/);

        // Project B reaches the same board through its own key; it sees identity, not ownership.
        const listed = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        assert.equal(listed.total, 1);
        assert.equal(listed.board.resourceKey, 'service');
        const seen = listed.announcements[0]!;
        assert.equal(seen.announcementId, view.announcementId);
        assert.equal(seen.author.objectiveDisplayId, alpha.displayId);
        assert.equal(seen.isOwn, false);
        assert.equal(seen.actions.update, null);
        assert.deepEqual(
          seen.claims.map(claim => claim.claimId).sort(),
          view.claims.map(claim => claim.claimId).sort()
        );

        // An MCP-attached objective gets MCP action names.
        const mcpView = await showAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId: view.announcementId
        });
        assert.match(mcpView.announcement.actions.show, /^overlord_announcement_show /);

        // Another branch is another board.
        const release = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'release'
        });
        assert.equal(release.total, 0);

        // Unrelated resource with the same key, and another workspace: no access, same 404.
        const elsewhere = await listAnnouncements(ctxA, {
          sessionKey: unrelated.sessionKey,
          targetBranch: 'main'
        });
        assert.equal(elsewhere.total, 0);
        await rejectsWithCode(
          showAnnouncement(ctxA, {
            sessionKey: unrelated.sessionKey,
            announcementId: view.announcementId
          }),
          'announcement_not_found',
          404
        );
        await rejectsWithCode(
          showAnnouncement(ctxB, {
            sessionKey: foreign.sessionKey,
            announcementId: view.announcementId
          }),
          'announcement_not_found',
          404
        );
        // A session key from workspace A is unknown in workspace B's context.
        await rejectsWithCode(
          listAnnouncements(ctxB, { sessionKey: alpha.sessionKey, targetBranch: 'main' }),
          'invalid_session',
          401
        );
        // An unrelated board may claim the same values: collisions never cross boards.
        await postAnnouncement(ctxA, {
          sessionKey: unrelated.sessionKey,
          targetBranch: 'main',
          rule: 'Other repository',
          expectedChange: 'Unrelated',
          versionClaims: [versionClaim('182.33.0')]
        });
        // The author must be the session's objective; a mismatched reference is refused.
        await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            objectiveRef: alpha.displayId,
            targetBranch: 'main',
            rule: 'Impersonation',
            expectedChange: 'Post as alpha'
          }),
          'invalid_session',
          401
        );
      } finally {
        await teardown();
      }
    });

    it('detects collisions per board, kind, path, field and value and writes nothing on conflict', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta } = await seedBoard(client);
        const first = await postAnnouncement(ctxA, {
          sessionKey: alpha.sessionKey,
          targetBranch: 'main',
          rule: 'Rule A',
          expectedChange: 'Change A',
          versionClaims: [versionClaim('12.2.0'), versionClaim('3.1.0', 'packages/api/VERSION')],
          adrClaims: [adrClaim(7), adrClaim(8)]
        });
        const firstId = first.announcement.announcementId;

        const conflict = await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            targetBranch: 'main',
            rule: 'Rule B',
            expectedChange: 'Change B',
            // Same sequence after normalization, and a zero-padded ADR number.
            versionClaims: [versionClaim('12.2.0', './contract//VERSION')],
            adrClaims: [adrClaim('0008', 'contract/decisions/'), adrClaim(9)]
          }),
          'announcement_claim_conflict',
          409
        );
        const details = conflict.details as { conflicts: Array<Record<string, unknown>> };
        assert.equal(details.conflicts.length, 2);
        for (const entry of details.conflicts) {
          assert.equal(entry.announcementId, firstId);
          assert.equal(entry.objectiveDisplayId, alpha.displayId);
          assert.ok(entry.claimId);
        }
        // The failed post is atomic: ADR 9 was not reserved and no post exists.
        const afterConflict = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        assert.equal(afterConflict.total, 1);

        // Same value in another file or another field of the same file, and ADR 9.
        const monorepo = await postAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main',
          rule: 'Rule B',
          expectedChange: 'Change B',
          versionClaims: [
            versionClaim('12.2.0', 'packages/web/VERSION'),
            versionClaim('12.2.0', 'versions.json', 'cli'),
            versionClaim('12.2.0', 'versions.json', 'server')
          ],
          adrClaims: [adrClaim(9), adrClaim(8, 'packages/web/docs/adr')]
        });
        assert.equal(monorepo.announcement.claims.length, 5);

        // Decision-only and arbitrary version text (daily release, unfamiliar format).
        const decisionOnly = await postAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main',
          rule: 'No ADRs here',
          expectedChange: `Shares release with ${firstId}`,
          expectedDecision: 'Keep the same daily release'
        });
        assert.deepEqual(decisionOnly.announcement.claims, []);
        await postAnnouncement(ctxA, {
          sessionKey: alpha.sessionKey,
          targetBranch: 'main',
          rule: 'Daily release',
          expectedChange: 'Ship with the daily release',
          versionClaims: [versionClaim('2026-12-10', 'RELEASE')]
        });
        await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            targetBranch: 'main',
            rule: 'Daily release',
            expectedChange: 'Same date',
            versionClaims: [versionClaim('2026-12-10', 'RELEASE')]
          }),
          'announcement_claim_conflict',
          409
        );
        const unfamiliar = await postAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main',
          rule: 'Odd scheme',
          expectedChange: 'Unfamiliar version text',
          versionClaims: [{ ...versionClaim('r42-beta+build.7', 'odd/VERSION'), impact: 'feature' }]
        });
        assert.equal(claimOf(unfamiliar.announcement, 'version').version, 'r42-beta+build.7');
        assert.equal(claimOf(unfamiliar.announcement, 'version').impact, 'feature');

        // Two versions for one sequence in one post, and malformed input.
        await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            targetBranch: 'main',
            rule: 'Two versions',
            expectedChange: 'Bad',
            versionClaims: [versionClaim('1.0.0', 'x/VERSION'), versionClaim('1.1.0', 'x/VERSION')]
          }),
          'invalid_input',
          400
        );
        await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            targetBranch: 'main',
            rule: 'Bad claim',
            expectedChange: 'Bad',
            adrClaims: [{ path: ADR_DIR, number: 'twelve', title: 't', expectedDecision: 'd' }]
          }),
          'invalid_input',
          400
        );
        await rejectsWithCode(
          postAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            targetBranch: 'main',
            rule: 'Typo',
            expectedChange: 'Bad',
            versionClaims: [{ path: VERSION_FILE, verison: '1.0.0' }]
          }),
          'invalid_input',
          400
        );
      } finally {
        await teardown();
      }
    });

    it('replays a retried post and refuses a reused request ID with a different body', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha } = await seedBoard(client);
        const input = {
          sessionKey: alpha.sessionKey,
          targetBranch: 'main',
          rule: 'Retry',
          expectedChange: 'Same request',
          versionClaims: [versionClaim('5.0.0')],
          clientRequestId: 'req-1'
        };
        const first = await postAnnouncement(ctxA, input);
        const retry = await postAnnouncement(ctxA, input);
        assert.equal(retry.replayed, true);
        assert.equal(retry.announcement.announcementId, first.announcement.announcementId);
        assert.deepEqual(retry.announcement.claims, first.announcement.claims);
        await rejectsWithCode(
          postAnnouncement(ctxA, { ...input, expectedChange: 'Different' }),
          'announcement_request_conflict',
          409
        );
      } finally {
        await teardown();
      }
    });

    it('lets only the author objective update, with revisions, stable claim IDs and history', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta } = await seedBoard(client);
        const posted = (
          await postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule: 'Rule',
            expectedChange: 'Change',
            versionClaims: [versionClaim('12.2.0')],
            adrClaims: [adrClaim(40)]
          })
        ).announcement;
        const versionId = claimOf(posted, 'version').claimId;
        const adrId = claimOf(posted, 'adr').claimId;

        await rejectsWithCode(
          updateAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 1,
            expectedChange: 'Hijack'
          }),
          'announcement_not_owner',
          403
        );

        // Revising the version keeps the claim ID and frees the old value.
        const revised = (
          await updateAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 1,
            expectedChange: 'Change, now minor',
            claimUpdates: [
              { claimId: versionId, action: 'revise', version: '12.3.0', impact: 'minor' }
            ]
          })
        ).announcement;
        assert.equal(revised.revision, 2);
        const revisedVersion = claimOf(revised, 'version');
        assert.equal(revisedVersion.claimId, versionId);
        assert.equal(revisedVersion.version, '12.3.0');
        assert.equal(revisedVersion.revision, 2);
        await postAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main',
          rule: 'Beta',
          expectedChange: 'Takes 12.2.0',
          versionClaims: [versionClaim('12.2.0')]
        });

        // A stale revision is refused with the current one.
        const stale = await rejectsWithCode(
          updateAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 1,
            rule: 'Stale'
          }),
          'announcement_revision_conflict',
          409
        );
        assert.deepEqual(stale.details, { currentRevision: 2 });

        // Revising onto a held value is a collision with a reference.
        await rejectsWithCode(
          updateAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 2,
            claimUpdates: [{ claimId: versionId, action: 'revise', version: '12.2.0' }]
          }),
          'announcement_claim_conflict',
          409
        );

        // A replacement session of the same objective maintains the post.
        const replacement = await attachSession({
          ctx: ctxA,
          missionId: alpha.displayId.split('.')[0]!,
          objectiveId: alpha.objectiveId,
          agentIdentifier: 'claude'
        });
        const withdrawn = (
          await updateAnnouncement(ctxA, {
            sessionKey: replacement.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 2,
            claimUpdates: [{ claimId: adrId, action: 'withdraw' }],
            adrClaims: [{ ...adrClaim(41), replacesClaimId: adrId }]
          })
        ).announcement;
        assert.equal(withdrawn.revision, 3);
        const adrs = withdrawn.claims.filter(claim => claim.kind === 'adr');
        assert.deepEqual(
          adrs.map(claim => [claim.number, claim.status]),
          [
            [40, 'withdrawn'],
            [41, 'active']
          ]
        );
        assert.equal(adrs[1]!.replacesClaimId, adrId);
        assert.notEqual(adrs[1]!.claimId, adrId);
        await rejectsWithCode(
          updateAnnouncement(ctxA, {
            sessionKey: replacement.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 3,
            claimUpdates: [{ claimId: adrId, action: 'fulfill' }]
          }),
          'announcement_claim_not_active',
          409
        );
        // The list shows active claims only; show keeps history.
        const listed = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        const listedOwn = listed.announcements.find(
          a => a.announcementId === posted.announcementId
        )!;
        assert.ok(listedOwn.claims.every(claim => claim.status === 'active'));
        assert.equal(listedOwn.claims.length, 2);

        // Close releases remaining claims, keeps history and ends editing.
        const closed = (
          await updateAnnouncement(ctxA, {
            sessionKey: replacement.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 3,
            close: true,
            closeNote: 'Landed as 12.2.0 after reversed merge order'
          })
        ).announcement;
        assert.equal(closed.state, 'closed');
        assert.ok(closed.closedAt);
        assert.equal(closed.actions.update, null);
        assert.ok(
          closed.claims.every(claim => ['released', 'withdrawn'].includes(claim.status)),
          JSON.stringify(closed.claims)
        );
        const afterClose = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        assert.ok(afterClose.announcements.every(a => a.announcementId !== posted.announcementId));
        const history = await showAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId: posted.announcementId
        });
        assert.equal(history.announcement.claims.length, 3);
        await rejectsWithCode(
          updateAnnouncement(ctxA, {
            sessionKey: replacement.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 4,
            rule: 'Too late'
          }),
          'announcement_closed',
          409
        );
        // Released values are free again.
        await postAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main',
          rule: 'Beta again',
          expectedChange: 'Reuse ADR 41',
          adrClaims: [adrClaim(41)]
        });
      } finally {
        await teardown();
      }
    });

    it('requires an explicit resource when the project links several', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA } = await seedBoard(client);
        const project = await createProject({ ctx: ctxA, name: `Multi ${randomUUID()}` });
        await insertResource(ctxA, { projectId: project.id, key: 'web' });
        await insertResource(ctxA, { projectId: project.id, key: 'api', isPrimary: false });
        const agent = await attachAgent(ctxA, project.id, 'Multi resource');
        const selection = await rejectsWithCode(
          listAnnouncements(ctxA, { sessionKey: agent.sessionKey, targetBranch: 'main' }),
          'announcement_resource_selection_required',
          400
        );
        assert.deepEqual((selection.details as { resourceKeys: string[] }).resourceKeys.sort(), [
          'api',
          'web'
        ]);
        const api = await listAnnouncements(ctxA, {
          sessionKey: agent.sessionKey,
          targetBranch: 'main',
          resourceKey: 'api'
        });
        assert.equal(api.board.resourceKey, 'api');
        await rejectsWithCode(
          listAnnouncements(ctxA, {
            sessionKey: agent.sessionKey,
            targetBranch: 'main',
            resourceKey: 'missing'
          }),
          'announcement_resource_not_found',
          404
        );
      } finally {
        await teardown();
      }
    });

    it('fails without assigning an identity when listing a resource with a missing link', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA } = await seedBoard(client);
        const project = await createProject({ ctx: ctxA, name: `Missing link ${randomUUID()}` });
        await insertResource(ctxA, { projectId: project.id, key: 'repo' });
        const agent = await attachAgent(ctxA, project.id, 'Missing link');
        const input = { sessionKey: agent.sessionKey, targetBranch: 'main' };
        assert.equal((await listAnnouncements(ctxA, input)).board.resourceKey, 'repo');

        await client.run(
          'UPDATE project_resources SET workspace_resource_id = NULL WHERE project_id = ?',
          [project.id]
        );
        const before = await client.get('SELECT COUNT(*) AS total FROM workspace_resources');
        await rejectsWithCode(
          listAnnouncements(ctxA, input),
          'workspace_resource_identity_missing',
          500
        );
        assert.deepEqual(
          await client.get('SELECT COUNT(*) AS total FROM workspace_resources'),
          before
        );
        const resource = await client.get<{ workspace_resource_id: string | null }>(
          'SELECT workspace_resource_id FROM project_resources WHERE project_id = ?',
          [project.id]
        );
        assert.equal(resource?.workspace_resource_id, null);
      } finally {
        await teardown();
      }
    });

    it('keeps state consistent under concurrent posts, retries and updates', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta, gamma } = await seedBoard(client);
        const racers = [alpha, beta, gamma];
        // Three objectives race for the same version: exactly one wins.
        const results = await Promise.allSettled(
          racers.map(agent =>
            postAnnouncement(ctxA, {
              sessionKey: agent.sessionKey,
              targetBranch: 'main',
              rule: 'Race',
              expectedChange: 'Same version',
              versionClaims: [versionClaim('99.0.0')]
            })
          )
        );
        const won = results.filter(result => result.status === 'fulfilled');
        assert.equal(won.length, 1, JSON.stringify(results.map(r => r.status)));
        for (const result of results) {
          if (result.status === 'fulfilled') continue;
          assert.ok(result.reason instanceof ServiceError, String(result.reason));
          assert.equal(result.reason.code, 'announcement_claim_conflict');
        }
        const listed = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        assert.equal(listed.total, 1);

        // Concurrent retries of one request create exactly one post.
        const retries = await Promise.all(
          Array.from({ length: 4 }, () =>
            postAnnouncement(ctxA, {
              sessionKey: gamma.sessionKey,
              targetBranch: 'main',
              rule: 'Retry race',
              expectedChange: 'One post',
              adrClaims: [adrClaim(500)],
              clientRequestId: 'retry-race'
            })
          )
        );
        const ids = new Set(retries.map(result => result.announcement.announcementId));
        assert.equal(ids.size, 1);
        assert.equal(retries.filter(result => !result.replayed).length, 1);
        const count = await client.get<{ n: number | string }>(
          `SELECT count(*) AS n FROM announcements WHERE client_request_id = ?`,
          ['retry-race']
        );
        assert.equal(Number(count?.n), 1);

        // Concurrent updates at one revision: one applies, the rest see a conflict.
        const announcementId = [...ids][0]!;
        const updates = await Promise.allSettled(
          Array.from({ length: 4 }, (_, index) =>
            updateAnnouncement(ctxA, {
              sessionKey: gamma.sessionKey,
              announcementId,
              expectedRevision: 1,
              expectedChange: `Edit ${index}`
            })
          )
        );
        assert.equal(updates.filter(result => result.status === 'fulfilled').length, 1);
        for (const result of updates) {
          if (result.status === 'fulfilled') continue;
          assert.equal((result.reason as ServiceError).code, 'announcement_revision_conflict');
        }
        const final = await showAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId
        });
        assert.equal(final.announcement.revision, 2);
      } finally {
        await teardown();
      }
    });
    it('retires a peer claim with decisive per-change SemVer and ADR evidence after the owner session ends', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, ctxB, alpha, beta, gamma, unrelated, foreign } = await seedBoard(client);
        const posted = (
          await postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule: 'protocol.md "Announcement board"',
            expectedChange: 'Add peer retirement',
            versionClaims: [versionClaim('12.3.0')],
            adrClaims: [adrClaim(7), adrClaim(8), adrClaim(10)]
          })
        ).announcement;
        const versionId = claimOf(posted, 'version').claimId;
        const adr = (number: number) => posted.claims.find(claim => claim.number === number)!;
        // The owner's session ends: peers can still retire its reservations.
        await endSessions(ctxA, alpha);

        const flagVersion = (overrides: Record<string, unknown> = {}) =>
          flagAnnouncementClaim(ctxA, {
            sessionKey: beta.sessionKey,
            claimId: versionId,
            expectedRevision: 1,
            targetCommit: COMMIT,
            reason: 'stale',
            evidencePath: VERSION_FILE,
            observedVersion: '12.3.0',
            convention: 'semver_per_change',
            ...overrides
          });

        // A committed version below the claim leaves it available: not decisive.
        const lower = await rejectsWithCode(
          flagVersion({ observedVersion: '12.2.0' }),
          'announcement_flag_not_decisive',
          400
        );
        assert.match(lower.message, /reply in the announcement's thread/);
        // Evidence must be about this claim's kind and location, at its current revision.
        await rejectsWithCode(
          flagVersion({ evidencePath: 'packages/api/VERSION' }),
          'announcement_flag_evidence_mismatch',
          400
        );
        await rejectsWithCode(
          flagVersion({ evidenceField: 'api' }),
          'announcement_flag_evidence_mismatch',
          400
        );
        await rejectsWithCode(
          flagVersion({ reason: 'number_occupied' }),
          'announcement_flag_evidence_mismatch',
          400
        );
        await rejectsWithCode(flagVersion({ targetCommit: 'abc1234' }), 'invalid_input', 400);
        await rejectsWithCode(flagVersion({ convention: undefined }), 'invalid_input', 400);
        const stale = await rejectsWithCode(
          flagVersion({ expectedRevision: 2 }),
          'announcement_claim_revision_conflict',
          409
        );
        assert.deepEqual(stale.details, { claimId: versionId, currentRevision: 1 });
        // No access to the board reads like an unknown claim.
        await rejectsWithCode(
          flagVersion({ sessionKey: unrelated.sessionKey }),
          'announcement_claim_not_found',
          404
        );
        await rejectsWithCode(
          flagAnnouncementClaim(ctxB, {
            sessionKey: foreign.sessionKey,
            claimId: versionId,
            expectedRevision: 1,
            targetCommit: COMMIT,
            reason: 'stale',
            evidencePath: VERSION_FILE,
            observedVersion: '12.3.0',
            convention: 'semver_per_change'
          }),
          'announcement_claim_not_found',
          404
        );
        await rejectsWithCode(
          flagVersion({ claimId: randomUUID() }),
          'announcement_claim_not_found',
          404
        );

        // An equal committed version makes the per-change claim stale.
        const retired = await flagVersion();
        assert.equal(retired.replayed, false);
        assert.equal(retired.announcementId, posted.announcementId);
        assert.equal(retired.claim.claimId, versionId);
        assert.equal(retired.claim.status, 'retired');
        assert.equal(retired.claim.revision, 2);
        assert.match(retired.actions.show, /^ovld protocol announcement-show /);
        const record = retired.claim.retirement!;
        assert.equal(record.reason, 'stale');
        assert.equal(record.targetCommit, COMMIT);
        assert.equal(record.claimRevision, 1);
        assert.deepEqual(record.evidence, {
          path: VERSION_FILE,
          field: null,
          observedVersion: '12.3.0',
          convention: 'semver_per_change',
          repositoryRule: null
        });
        assert.equal(record.reportedBy.objectiveDisplayId, beta.displayId);
        assert.equal(record.reportedBy.objectiveTitle, 'Beta contract change');

        // A retry returns the recorded outcome, even with other evidence.
        const retry = await flagVersion({ observedVersion: '13.0.0' });
        assert.equal(retry.replayed, true);
        assert.deepEqual(retry.claim.retirement, record);

        // A higher committed version also retires; the ADR directory needs the exact number.
        const adrFlag = (number: number, evidencePath: string, agent: Agent = gamma) =>
          flagAnnouncementClaim(ctxA, {
            sessionKey: agent.sessionKey,
            claimId: adr(number).claimId,
            expectedRevision: 1,
            targetCommit: COMMIT_256,
            reason: 'number_occupied',
            evidencePath
          });
        for (const wrong of [
          'contract/decisions/0009-other.md',
          'contract/decisions/00080-other.md',
          'contract/decisions/drafts/0008-other.md',
          'docs/decisions/0008-other.md',
          'contract/decisions'
        ]) {
          await rejectsWithCode(adrFlag(8, wrong), 'announcement_flag_evidence_mismatch', 400);
        }
        await rejectsWithCode(
          flagAnnouncementClaim(ctxA, {
            sessionKey: gamma.sessionKey,
            claimId: adr(8).claimId,
            expectedRevision: 1,
            targetCommit: COMMIT,
            reason: 'number_occupied',
            evidencePath: 'contract/decisions/0008-x.md',
            observedVersion: '8'
          }),
          'announcement_flag_evidence_mismatch',
          400
        );
        // A committed ADR 12 says nothing about the unused lower number 10.
        await rejectsWithCode(
          adrFlag(10, 'contract/decisions/0012-later.md'),
          'announcement_flag_evidence_mismatch',
          400
        );
        const occupied = await adrFlag(8, './contract/decisions/0008-a-different-decision.md');
        assert.equal(occupied.claim.status, 'retired');
        assert.equal(occupied.claim.retirement!.reason, 'number_occupied');
        assert.equal(occupied.claim.retirement!.targetCommit, 'b'.repeat(64));
        assert.equal(
          occupied.claim.retirement!.evidence.path,
          'contract/decisions/0008-a-different-decision.md'
        );
        assert.equal(occupied.claim.retirement!.reportedBy.objectiveDisplayId, gamma.displayId);
        // A per-number directory layout is accepted too.
        const nested = await adrFlag(7, 'contract/decisions/7/README.md', beta);
        assert.equal(nested.claim.status, 'retired');

        // Only the reservations ended: the post stays active with its other claim and history.
        const listed = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        assert.equal(listed.total, 1);
        const listedPost = listed.announcements[0]!;
        assert.equal(listedPost.state, 'active');
        assert.deepEqual(
          listedPost.claims.map(claim => [claim.kind, claim.number, claim.status]),
          [['adr', 10, 'active']]
        );
        const history = (
          await showAnnouncement(ctxA, {
            sessionKey: beta.sessionKey,
            announcementId: posted.announcementId
          })
        ).announcement;
        assert.equal(history.state, 'active');
        assert.equal(history.revision, 1);
        assert.deepEqual(
          history.claims.map(claim => claim.status),
          ['retired', 'retired', 'retired', 'active']
        );
        assert.deepEqual(history.claims[0]!.retirement, record);
        assert.equal(history.claims[3]!.retirement, null);

        // Withdrawn and released claims have no reservation left to retire.
        const owner = await reattach(ctxA, alpha);
        const withdrawn = (
          await updateAnnouncement(ctxA, {
            sessionKey: owner.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 1,
            claimUpdates: [{ claimId: adr(10).claimId, action: 'withdraw' }]
          })
        ).announcement;
        await rejectsWithCode(
          adrFlag(10, 'contract/decisions/0010-x.md'),
          'announcement_claim_not_active',
          409
        );

        // The owner (a replacement session) adds replacements with new claim IDs.
        const replaced = (
          await updateAnnouncement(ctxA, {
            sessionKey: owner.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: withdrawn.revision,
            versionClaims: [{ ...versionClaim('12.4.0'), replacesClaimId: versionId }],
            adrClaims: [{ ...adrClaim(9), replacesClaimId: adr(8).claimId }]
          })
        ).announcement;
        const replacementVersion = replaced.claims.find(
          claim => claim.replacesClaimId === versionId
        )!;
        assert.notEqual(replacementVersion.claimId, versionId);
        assert.equal(replacementVersion.status, 'active');
        assert.equal(replacementVersion.version, '12.4.0');
        assert.equal(
          replaced.claims.find(claim => claim.replacesClaimId === adr(8).claimId)!.number,
          9
        );
        assert.equal(replaced.claims.find(claim => claim.claimId === versionId)!.status, 'retired');

        const rows = await client.get<{ n: number | string }>(
          `SELECT count(*) AS n FROM announcement_claim_retirements WHERE announcement_id = ?`,
          [posted.announcementId]
        );
        assert.equal(Number(rows?.n), 3);
      } finally {
        await teardown();
      }
    });

    it('retires dates and unfamiliar versions only with the repository rule', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta, gamma } = await seedBoard(client);
        const daily = (
          await postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule: 'Daily release',
            expectedChange: 'Ships in the 2026-12-10 release',
            versionClaims: [versionClaim('2026-12-10', 'release.json', 'date')]
          })
        ).announcement;
        // A second change shares the open date by referencing the first, without a claim.
        await postAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          targetBranch: 'main',
          rule: 'Daily release',
          expectedChange: `Also ships in 2026-12-10; see ${daily.announcementId}`
        });
        const dateId = claimOf(daily, 'version').claimId;
        const flagDate = (overrides: Record<string, unknown>) =>
          flagAnnouncementClaim(ctxA, {
            sessionKey: beta.sessionKey,
            claimId: dateId,
            expectedRevision: 1,
            targetCommit: COMMIT,
            reason: 'stale',
            evidencePath: 'release.json',
            evidenceField: 'date',
            observedVersion: '2026-12-10',
            ...overrides
          });
        // An equal committed date may still be open: SemVer does not decide it, and a
        // convention without its rule is not decisive. The claim stays active.
        await rejectsWithCode(
          flagDate({ convention: 'semver_per_change' }),
          'announcement_flag_not_decisive',
          400
        );
        await rejectsWithCode(
          flagDate({ convention: 'repository_rule' }),
          'announcement_flag_not_decisive',
          400
        );
        await rejectsWithCode(
          flagDate({ convention: 'repository_rule', evidenceField: undefined }),
          'announcement_flag_evidence_mismatch',
          400
        );
        const stillOpen = await listAnnouncements(ctxA, {
          sessionKey: beta.sessionKey,
          targetBranch: 'main'
        });
        const dailyPost = stillOpen.announcements.find(
          post => post.announcementId === daily.announcementId
        );
        assert.equal(dailyPost?.claims.find(claim => claim.claimId === dateId)?.status, 'active');

        // A finalized release is decisive under the repository's rule.
        const rule =
          'A dated release is closed once release.json records its tag; tag 2026-12-10 is published';
        const finalized = await flagDate({ convention: 'repository_rule', repositoryRule: rule });
        assert.equal(finalized.claim.status, 'retired');
        assert.equal(finalized.claim.retirement!.evidence.field, 'date');
        assert.equal(finalized.claim.retirement!.evidence.repositoryRule, rule);

        // Unfamiliar version text is kept exactly and retired only under a stated rule.
        const odd = (
          await postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule: 'Build train',
            expectedChange: 'Next train',
            versionClaims: [versionClaim('Train 42 (blue)', 'trains/CURRENT')]
          })
        ).announcement;
        const oddClaim = claimOf(odd, 'version');
        const flagged = await flagAnnouncementClaim(ctxA, {
          sessionKey: gamma.sessionKey,
          claimId: oddClaim.claimId,
          expectedRevision: oddClaim.revision,
          targetCommit: COMMIT,
          reason: 'stale',
          evidencePath: 'trains/CURRENT',
          observedVersion: 'Train 43 (green)',
          convention: 'repository_rule',
          repositoryRule: 'Trains depart in order; once 43 is current, 42 cannot take changes'
        });
        assert.equal(flagged.claim.version, 'Train 42 (blue)');
        assert.equal(flagged.claim.retirement!.evidence.observedVersion, 'Train 43 (green)');
      } finally {
        await teardown();
      }
    });

    it('serializes peer flags with each other and with owner updates', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta, gamma } = await seedBoard(client);
        const posted = (
          await postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule: 'Race',
            expectedChange: 'Race',
            versionClaims: [versionClaim('3.1.0')],
            adrClaims: [adrClaim(60)]
          })
        ).announcement;
        const adrId = claimOf(posted, 'adr').claimId;
        const versionId = claimOf(posted, 'version').claimId;

        // Concurrent reports of the same reservation: one retires, the rest replay it.
        const reports = await Promise.all(
          [beta, gamma, beta, gamma].map(agent =>
            flagAnnouncementClaim(ctxA, {
              sessionKey: agent.sessionKey,
              claimId: adrId,
              expectedRevision: 1,
              targetCommit: COMMIT,
              reason: 'number_occupied',
              evidencePath: 'contract/decisions/0060-landed.md'
            })
          )
        );
        assert.equal(reports.filter(report => !report.replayed).length, 1);
        assert.equal(new Set(reports.map(report => JSON.stringify(report.claim))).size, 1);
        const count = await client.get<{ n: number | string }>(
          `SELECT count(*) AS n FROM announcement_claim_retirements WHERE claim_id = ?`,
          [adrId]
        );
        assert.equal(Number(count?.n), 1);

        // An owner revision racing a peer flag at the same claim revision: exactly one applies.
        const [update, flag] = await Promise.allSettled([
          updateAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId: posted.announcementId,
            expectedRevision: 1,
            claimUpdates: [{ claimId: versionId, action: 'revise', version: '3.2.0' }]
          }),
          flagAnnouncementClaim(ctxA, {
            sessionKey: beta.sessionKey,
            claimId: versionId,
            expectedRevision: 1,
            targetCommit: COMMIT,
            reason: 'stale',
            evidencePath: VERSION_FILE,
            observedVersion: '3.1.0',
            convention: 'semver_per_change'
          })
        ]);
        const final = (
          await showAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId: posted.announcementId
          })
        ).announcement;
        const versionClaimNow = final.claims.find(claim => claim.claimId === versionId)!;
        if (update.status === 'fulfilled') {
          assert.equal(flag.status, 'rejected');
          assert.equal(
            ((flag as PromiseRejectedResult).reason as ServiceError).code,
            'announcement_claim_revision_conflict'
          );
          assert.equal(versionClaimNow.status, 'active');
          assert.equal(versionClaimNow.version, '3.2.0');
        } else {
          assert.equal(flag.status, 'fulfilled');
          assert.equal(
            (update.reason as ServiceError).code,
            'announcement_claim_not_active',
            String(update.reason)
          );
          assert.equal(versionClaimNow.status, 'retired');
          assert.equal(versionClaimNow.version, '3.1.0');
          assert.equal(final.revision, 1);
        }
      } finally {
        await teardown();
      }
    });

    it('lets three objectives hold a thread that shows who answered which question', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta, gamma } = await seedBoard(client);
        const posted = await postAnnouncement(ctxA, {
          sessionKey: alpha.sessionKey,
          targetBranch: 'main',
          rule: 'Thread rule',
          expectedChange: 'Change under discussion',
          versionClaims: [versionClaim('12.2.0')]
        });
        const { announcementId, revision } = posted.announcement;
        const claimId = claimOf(posted.announcement, 'version').claimId;
        assert.equal(posted.announcement.replyCount, 0);
        assert.equal(
          posted.announcement.actions.reply,
          `ovld protocol announcement-reply --announcement-id ${announcementId}`
        );

        // Beta replies from another project; gamma (an MCP session) asks too.
        const betaQuestion = await replyToAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId,
          claimId,
          body: 'Will 12.2.0 include the new field?'
        });
        assert.equal(betaQuestion.replayed, false);
        assert.equal(betaQuestion.reply.position, 1);
        assert.equal(betaQuestion.reply.claimId, claimId);
        assert.equal(betaQuestion.reply.replyingToReplyId, null);
        assert.equal(betaQuestion.reply.author.objectiveId, beta.objectiveId);
        assert.equal(betaQuestion.reply.author.objectiveDisplayId, beta.displayId);
        assert.equal(betaQuestion.reply.author.objectiveTitle, 'Beta contract change');
        assert.match(betaQuestion.actions.show, /^ovld protocol announcement-show /);
        const gammaQuestion = await replyToAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId,
          body: 'Does this change the error code?'
        });
        assert.equal(
          gammaQuestion.reply.actions.reply,
          `overlord_announcement_reply { "announcementId": "${announcementId}", "replyingToReplyId": "${gammaQuestion.reply.replyId}" }`
        );

        // The owner answers each question after its session was replaced.
        await endSessions(ctxA, alpha);
        await rejectsWithCode(
          replyToAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            announcementId,
            body: 'From an ended session'
          }),
          'invalid_session',
          401
        );
        const owner = await reattach(ctxA, alpha);
        const toGamma = await replyToAnnouncement(ctxA, {
          sessionKey: owner.sessionKey,
          announcementId,
          replyingToReplyId: gammaQuestion.reply.replyId,
          body: 'No'
        });
        const toBeta = await replyToAnnouncement(ctxA, {
          sessionKey: owner.sessionKey,
          announcementId,
          replyingToReplyId: betaQuestion.reply.replyId,
          claimId,
          body: 'Yes'
        });
        assert.notEqual(toBeta.reply.author.sessionId, posted.announcement.author.sessionId);
        assert.equal(toBeta.reply.author.objectiveId, alpha.objectiveId);

        const shown = await showAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId
        });
        assert.deepEqual(
          shown.thread.replies.map(reply => [
            reply.replyId,
            reply.author.objectiveDisplayId,
            reply.replyingToReplyId,
            reply.isOwn
          ]),
          [
            [betaQuestion.reply.replyId, beta.displayId, null, true],
            [gammaQuestion.reply.replyId, gamma.displayId, null, false],
            [toGamma.reply.replyId, alpha.displayId, gammaQuestion.reply.replyId, false],
            [toBeta.reply.replyId, alpha.displayId, betaQuestion.reply.replyId, false]
          ]
        );
        assert.equal(shown.thread.total, 4);
        assert.equal(shown.thread.nextOffset, null);
        assert.equal(shown.announcement.replyCount, 4);
        // A reply is not an edit: the owner's revision still applies.
        assert.equal(shown.announcement.revision, revision);

        // Pages are chronological and stable as the thread grows.
        const first = await showAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId,
          limit: 3
        });
        assert.deepEqual(
          first.thread.replies.map(reply => reply.position),
          [1, 2, 3]
        );
        assert.equal(first.thread.nextOffset, 3);
        await replyToAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId,
          body: 'Thanks'
        });
        const second = await showAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId,
          limit: 3,
          offset: first.thread.nextOffset!
        });
        assert.deepEqual(
          second.thread.replies.map(reply => reply.position),
          [4, 5]
        );
        assert.equal(second.thread.total, 5);
        assert.equal(second.thread.nextOffset, null);
      } finally {
        await teardown();
      }
    });

    it('validates reply references, board access and the active state', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, ctxB, alpha, beta, unrelated, foreign } = await seedBoard(client);
        const post = (rule: string, version: string) =>
          postAnnouncement(ctxA, {
            sessionKey: alpha.sessionKey,
            targetBranch: 'main',
            rule,
            expectedChange: rule,
            versionClaims: [versionClaim(version)]
          });
        const one = (await post('One', '12.2.0')).announcement;
        const two = (await post('Two', '12.3.0')).announcement;
        const otherReply = await replyToAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId: two.announcementId,
          body: 'In thread two'
        });
        const base = {
          sessionKey: beta.sessionKey,
          announcementId: one.announcementId,
          body: 'Reply'
        };

        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, claimId: claimOf(two, 'version').claimId }),
          'announcement_claim_not_found',
          404
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, replyingToReplyId: otherReply.reply.replyId }),
          'announcement_reply_not_found',
          404
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, replyingToReplyId: randomUUID() }),
          'announcement_reply_not_found',
          404
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, body: '   ' }),
          'invalid_input',
          400
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, body: 'x'.repeat(4001) }),
          'invalid_input',
          400
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, sessionKey: unrelated.sessionKey }),
          'announcement_not_found',
          404
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxB, { ...base, sessionKey: foreign.sessionKey }),
          'announcement_not_found',
          404
        );
        await rejectsWithCode(
          replyToAnnouncement(ctxA, { ...base, objectiveRef: alpha.displayId }),
          'invalid_session',
          401
        );
        const empty = await showAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId: one.announcementId
        });
        assert.equal(empty.thread.total, 0);

        const kept = await replyToAnnouncement(ctxA, { ...base, clientRequestId: 'before-close' });
        await updateAnnouncement(ctxA, {
          sessionKey: alpha.sessionKey,
          announcementId: one.announcementId,
          expectedRevision: 1,
          close: true
        });
        await rejectsWithCode(replyToAnnouncement(ctxA, base), 'announcement_closed', 409);
        // A retry of a reply that landed still returns it, and history stays readable.
        const retried = await replyToAnnouncement(ctxA, {
          ...base,
          clientRequestId: 'before-close'
        });
        assert.equal(retried.replayed, true);
        assert.equal(retried.reply.replyId, kept.reply.replyId);
        assert.equal(retried.reply.actions.reply, null);
        const closed = await showAnnouncement(ctxA, {
          sessionKey: beta.sessionKey,
          announcementId: one.announcementId
        });
        assert.equal(closed.thread.total, 1);
        assert.equal(closed.announcement.actions.reply, null);
      } finally {
        await teardown();
      }
    });

    it('replays retried replies per author objective, including concurrent and replacement sessions', async () => {
      const { client, teardown } = await factory.create();
      try {
        const { ctxA, alpha, beta, gamma } = await seedBoard(client);
        const post = async (rule: string) =>
          (
            await postAnnouncement(ctxA, {
              sessionKey: alpha.sessionKey,
              targetBranch: 'main',
              rule,
              expectedChange: rule
            })
          ).announcement.announcementId;
        const announcementId = await post('Retry thread');
        const otherId = await post('Other thread');
        const request = {
          sessionKey: beta.sessionKey,
          announcementId,
          body: 'Asked once',
          clientRequestId: 'q-1'
        };

        const results = await Promise.all([1, 2, 3].map(() => replyToAnnouncement(ctxA, request)));
        assert.equal(new Set(results.map(result => result.reply.replyId)).size, 1);
        assert.equal(results.filter(result => !result.replayed).length, 1);

        await endSessions(ctxA, beta);
        const replacement = await reattach(ctxA, beta);
        const again = await replyToAnnouncement(ctxA, {
          ...request,
          sessionKey: replacement.sessionKey
        });
        assert.equal(again.replayed, true);
        assert.equal(again.reply.replyId, results[0]!.reply.replyId);
        assert.equal(again.reply.isOwn, true);

        for (const changed of [{ body: 'Different' }, { announcementId: otherId }]) {
          const conflict = await rejectsWithCode(
            replyToAnnouncement(ctxA, {
              ...request,
              sessionKey: replacement.sessionKey,
              ...changed
            }),
            'announcement_request_conflict',
            409
          );
          assert.deepEqual(conflict.details, {
            announcementId,
            replyId: results[0]!.reply.replyId
          });
        }
        // Request IDs belong to one objective.
        const peer = await replyToAnnouncement(ctxA, { ...request, sessionKey: gamma.sessionKey });
        assert.equal(peer.replayed, false);

        // Concurrent distinct replies get distinct consecutive positions.
        await Promise.all(
          [beta, gamma, alpha].map((agent, index) =>
            replyToAnnouncement(ctxA, {
              sessionKey: index === 0 ? replacement.sessionKey : agent.sessionKey,
              announcementId,
              body: `Concurrent ${index}`
            })
          )
        );
        const shown = await showAnnouncement(ctxA, {
          sessionKey: gamma.sessionKey,
          announcementId
        });
        assert.deepEqual(
          shown.thread.replies.map(reply => reply.position),
          [1, 2, 3, 4, 5]
        );
      } finally {
        await teardown();
      }
    });
  });
}
