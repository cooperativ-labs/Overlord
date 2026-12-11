import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * Announcement board through the protocol dispatch (coo:1478, ADR 0134):
 * flag parsing for `POST /api/protocol/announcement-*`, inline and file-backed
 * JSON claims, session binding, owner updates and typed errors.
 */

const tempDir = mkdtempSync(path.join(tmpdir(), 'overlord-protocol-announcements-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
await bootstrapIntegrationTestDb({ sqlitePath: path.join(tempDir, 'webapp.sqlite') });

const { requireDatabaseClient } = await import('./db.ts');
const { createMission, createProject } = await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { ServiceError } = await import('../packages/core/service/errors.ts');
const { assignNewProjectResourceIdentity } =
  await import('../packages/core/service/workspace-resources.ts');

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

type View = {
  announcementId: string;
  revision: number;
  state: string;
  author: { objectiveDisplayId: string };
  claims: Array<{
    claimId: string;
    kind: string;
    version: string | null;
    number: number | null;
    status: string;
  }>;
  actions: { show: string; update: string | null };
};

async function linkResource(projectId: string, key: string, workspaceResourceId: string | null) {
  const db = requireDatabaseClient();
  const project = await db.get<{ workspace_id: string }>(
    `SELECT workspace_id FROM projects WHERE id = ?`,
    [projectId]
  );
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 'read_write', 'active', ?, ?)`,
    [id, project!.workspace_id, projectId, key, key, now, now]
  );
  return assignNewProjectResourceIdentity(db, {
    workspaceId: project!.workspace_id,
    projectResourceId: id,
    workspaceResourceId,
    now
  });
}

async function attachedObjective(name: string, resource: string | null) {
  const project = await createProject({ name: `${name} ${Date.now()}`, color: '#123456' });
  const identity = await linkResource(project.id, 'repo', resource);
  const mission = await createMission({ projectId: project.id, firstObjective: `${name} work` });
  const objective = mission.objectives[0]!;
  const attached = (await runProtocolSubcommand('attach', {
    flags: { '--objective-id': objective.displayId }
  })) as { sessionKey: string };
  return { identity, objectiveDisplayId: objective.displayId, sessionKey: attached.sessionKey };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ServiceError || error instanceof Error, String(error));
    assert.equal((error as { code?: string }).code, code, (error as Error).message);
    return true;
  });
}

test('post, list, show and update through the protocol dispatch', async () => {
  const alpha = await attachedObjective('Alpha', null);
  const beta = await attachedObjective('Beta', alpha.identity);

  const posted = (await runProtocolSubcommand('announcement-post', {
    flags: {
      '--objective-id': alpha.objectiveDisplayId,
      '--session-key': alpha.sessionKey,
      '--target-branch': 'main',
      '--rule': 'protocol.md Announcement board',
      '--expected-change-file': '-',
      '--version-claims-json': JSON.stringify([
        { path: 'contract/VERSION', version: '182.33.0', impact: 'minor' }
      ]),
      '--adr-claims-file': 'adr.json',
      '--client-request-id': 'post-1'
    },
    fileInputs: {
      '--expected-change-file': 'Add the announcement board.\nWith "quotes".',
      '--adr-claims-file': JSON.stringify([
        { path: 'contract/decisions/', number: 134, title: 'Board', expectedDecision: 'Adopt it' }
      ])
    }
  })) as { replayed: boolean; announcement: View };
  assert.equal(posted.replayed, false);
  const view = posted.announcement;
  assert.equal(view.author.objectiveDisplayId, alpha.objectiveDisplayId);
  assert.deepEqual(
    view.claims.map(claim => [claim.kind, claim.version ?? claim.number]),
    [
      ['version', '182.33.0'],
      ['adr', 134]
    ]
  );

  const listed = (await runProtocolSubcommand('announcement-list', {
    flags: {
      '--objective-id': beta.objectiveDisplayId,
      '--session-key': beta.sessionKey,
      '--target-branch': 'main',
      '--limit': '10'
    }
  })) as { total: number; announcements: View[] };
  assert.equal(listed.total, 1);
  assert.equal(
    listed.announcements[0]!.actions.show,
    `ovld protocol announcement-show --announcement-id ${view.announcementId}`
  );

  const shown = (await runProtocolSubcommand('announcement-show', {
    flags: {
      '--session-key': beta.sessionKey,
      '--announcement-id': view.announcementId,
      '--connection-method': 'mcp'
    }
  })) as { announcement: View };
  assert.match(shown.announcement.actions.show, /^overlord_announcement_show /);

  await expectCode(
    runProtocolSubcommand('announcement-post', {
      flags: {
        '--objective-id': beta.objectiveDisplayId,
        '--session-key': beta.sessionKey,
        '--target-branch': 'main',
        '--rule': 'Same version',
        '--expected-change': 'Collides',
        '--version-claims-json': JSON.stringify([{ path: 'contract/VERSION', version: '182.33.0' }])
      }
    }),
    'announcement_claim_conflict'
  );

  await expectCode(
    runProtocolSubcommand('announcement-update', {
      flags: {
        '--session-key': beta.sessionKey,
        '--announcement-id': view.announcementId,
        '--expected-revision': '1',
        '--expected-change': 'Not mine'
      }
    }),
    'announcement_not_owner'
  );

  const versionId = view.claims.find(claim => claim.kind === 'version')!.claimId;
  const updated = (await runProtocolSubcommand('announcement-update', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--announcement-id': view.announcementId,
      '--expected-revision': '1',
      '--clear-expected-decision': true,
      '--claim-updates-json': JSON.stringify([
        { claimId: versionId, action: 'revise', version: '182.34.0' }
      ])
    }
  })) as { announcement: View };
  assert.equal(updated.announcement.revision, 2);
  assert.equal(
    updated.announcement.claims.find(claim => claim.claimId === versionId)!.version,
    '182.34.0'
  );

  const closed = (await runProtocolSubcommand('announcement-update', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--announcement-id': view.announcementId,
      '--expected-revision': '2',
      '--close': true,
      '--close-note': 'Landed'
    }
  })) as { announcement: View };
  assert.equal(closed.announcement.state, 'closed');
  assert.ok(closed.announcement.claims.every(claim => claim.status === 'released'));
});

test('flag validation and session binding', async () => {
  const alpha = await attachedObjective('Gamma', null);
  await assert.rejects(
    runProtocolSubcommand('announcement-list', {
      flags: { '--session-key': alpha.sessionKey }
    }),
    /Missing required flag: --target-branch/
  );
  await assert.rejects(
    runProtocolSubcommand('announcement-list', { flags: { '--target-branch': 'main' } }),
    /Missing required flag: --session-key/
  );
  await expectCode(
    runProtocolSubcommand('announcement-list', {
      flags: { '--session-key': 'sess_not_a_real_key', '--target-branch': 'main' }
    }),
    'invalid_session'
  );
  await assert.rejects(
    runProtocolSubcommand('announcement-post', {
      flags: {
        '--session-key': alpha.sessionKey,
        '--target-branch': 'main',
        '--rule': 'Bad JSON',
        '--expected-change': 'x',
        '--version-claims-json': '{"path":"VERSION"}'
      }
    }),
    /versionClaims must be a JSON array/
  );
  await assert.rejects(
    runProtocolSubcommand('announcement-update', {
      flags: {
        '--session-key': alpha.sessionKey,
        '--announcement-id': randomUUID(),
        '--expected-revision': '1',
        '--expected-decision': 'x',
        '--clear-expected-decision': true
      }
    }),
    /not both/
  );
  await expectCode(
    runProtocolSubcommand('announcement-show', {
      flags: { '--session-key': alpha.sessionKey, '--announcement-id': randomUUID() }
    }),
    'announcement_not_found'
  );
});

test('announcement-flag-claim parses evidence flags and retires a peer claim', async () => {
  const alpha = await attachedObjective('Delta', null);
  const beta = await attachedObjective('Epsilon', alpha.identity);
  const posted = (await runProtocolSubcommand('announcement-post', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--target-branch': 'main',
      '--rule': 'Dated releases',
      '--expected-change': 'Ships in the next dated release',
      '--version-claims-json': JSON.stringify([
        { path: 'release.json', field: 'date', version: '2026-12-10' }
      ])
    }
  })) as { announcement: View };
  const claimId = posted.announcement.claims[0]!.claimId;
  const evidence = {
    '--session-key': beta.sessionKey,
    '--claim-id': claimId,
    '--target-commit': 'C'.repeat(40),
    '--reason': 'stale',
    '--evidence-path': 'release.json',
    '--evidence-field': 'date',
    '--observed-version': '2026-12-10',
    '--convention': 'repository_rule'
  };

  await assert.rejects(
    runProtocolSubcommand('announcement-flag-claim', { flags: evidence }),
    /Missing required flag: --expected-revision/
  );
  await assert.rejects(
    runProtocolSubcommand('announcement-flag-claim', {
      flags: { ...evidence, '--expected-revision': 'one' }
    }),
    /--expected-revision must be a valid integer/
  );
  // Without the rule an equal date is not decisive: the claim stays active.
  await expectCode(
    runProtocolSubcommand('announcement-flag-claim', {
      flags: { ...evidence, '--expected-revision': '1' }
    }),
    'announcement_flag_not_decisive'
  );

  const flagged = (await runProtocolSubcommand('announcement-flag-claim', {
    flags: { ...evidence, '--expected-revision': '1', '--repository-rule-file': '-' },
    fileInputs: { '--repository-rule-file': 'A dated release closes when its tag is pushed.' }
  })) as {
    replayed: boolean;
    claim: {
      status: string;
      retirement: {
        targetCommit: string;
        evidence: { repositoryRule: string };
        reportedBy: { objectiveDisplayId: string };
      };
    };
    actions: { show: string };
  };
  assert.equal(flagged.replayed, false);
  assert.equal(flagged.claim.status, 'retired');
  assert.equal(flagged.claim.retirement.targetCommit, 'c'.repeat(40));
  assert.equal(
    flagged.claim.retirement.evidence.repositoryRule,
    'A dated release closes when its tag is pushed.'
  );
  assert.equal(flagged.claim.retirement.reportedBy.objectiveDisplayId, beta.objectiveDisplayId);
  assert.equal(
    flagged.actions.show,
    `ovld protocol announcement-show --announcement-id ${posted.announcement.announcementId}`
  );

  // Retirement is not delivery: the owner's announcement stays active.
  const shown = (await runProtocolSubcommand('announcement-show', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--announcement-id': posted.announcement.announcementId
    }
  })) as { announcement: View };
  assert.equal(shown.announcement.state, 'active');
  assert.equal(shown.announcement.claims[0]!.status, 'retired');
});

test('announcement-reply and paged announcement-show through the protocol dispatch', async () => {
  const alpha = await attachedObjective('Zeta', null);
  const beta = await attachedObjective('Eta', alpha.identity);
  const posted = (await runProtocolSubcommand('announcement-post', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--target-branch': 'main',
      '--rule': 'Threads',
      '--expected-change': 'Discuss',
      '--version-claims-json': JSON.stringify([{ path: 'VERSION', version: '2.0.0' }])
    }
  })) as { announcement: View };
  const { announcementId } = posted.announcement;

  type Reply = {
    replyId: string;
    body: string;
    claimId: string | null;
    replyingToReplyId: string | null;
    author: { objectiveDisplayId: string };
  };
  const question = (await runProtocolSubcommand('announcement-reply', {
    flags: {
      '--objective-id': beta.objectiveDisplayId,
      '--session-key': beta.sessionKey,
      '--announcement-id': announcementId,
      '--claim-id': posted.announcement.claims[0]!.claimId,
      '--body-file': '-',
      '--client-request-id': 'reply-1'
    },
    fileInputs: { '--body-file': 'Which "field"?\nSecond line.' }
  })) as { replayed: boolean; reply: Reply };
  assert.equal(question.replayed, false);
  assert.equal(question.reply.body, 'Which "field"?\nSecond line.');
  assert.equal(question.reply.claimId, posted.announcement.claims[0]!.claimId);
  assert.equal(question.reply.author.objectiveDisplayId, beta.objectiveDisplayId);

  const answer = (await runProtocolSubcommand('announcement-reply', {
    flags: {
      '--session-key': alpha.sessionKey,
      '--announcement-id': announcementId,
      '--replying-to-reply-id': question.reply.replyId,
      '--body': 'The date field'
    }
  })) as { reply: Reply };
  assert.equal(answer.reply.replyingToReplyId, question.reply.replyId);

  const page = (await runProtocolSubcommand('announcement-show', {
    flags: {
      '--session-key': beta.sessionKey,
      '--announcement-id': announcementId,
      '--limit': '1',
      '--offset': '1'
    }
  })) as { thread: { replies: Reply[]; total: number; nextOffset: number | null } };
  assert.deepEqual(
    page.thread.replies.map(reply => reply.replyId),
    [answer.reply.replyId]
  );
  assert.equal(page.thread.total, 2);
  assert.equal(page.thread.nextOffset, null);

  await expectCode(
    runProtocolSubcommand('announcement-reply', {
      flags: { '--session-key': beta.sessionKey, '--announcement-id': announcementId }
    }),
    'invalid_input'
  );
  await assert.rejects(
    runProtocolSubcommand('announcement-show', {
      flags: {
        '--session-key': beta.sessionKey,
        '--announcement-id': announcementId,
        '--limit': '201'
      }
    }),
    /--limit/
  );
});
