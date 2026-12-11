import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProtocolRequestBody } from '../../backend/protocol/flags.ts';
import { repeatedFlagValues } from '../src/args.ts';
import { runProtocolCommand } from '../src/commands.ts';
import type { CliRuntime } from '../src/runtime.ts';
import { writeCachedSessionKey } from '../src/session-key.ts';

/**
 * The announcement board through the real CLI (coo:1478): a separate `ovld`
 * process parses argv and posts over HTTP to the protocol dispatch.
 */

const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'overlord-cli-announcements-')));
process.env.OVERLORD_SQLITE_PATH = path.join(tempDir, 'ambient.sqlite');
const { bindWebappDatabaseClient, createConformanceDatabase } =
  await import('../../backend/test-helpers.ts');
const adapter = process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite';
const database = await createConformanceDatabase(adapter, 'ovld_cli_board');
after(database.cleanup);
await bindWebappDatabaseClient({ client: database.db });

const { requireDatabaseClient } = await import('../../backend/db.ts');
const { createMission, createProject } = await import('../../backend/repository.ts');
const { runProtocolSubcommand } = await import('../../backend/protocol.ts');
const { assignNewProjectResourceIdentity } =
  await import('../../packages/core/service/workspace-resources.ts');

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', async () => {
    const command = request.url!.split('/').at(-1)!;
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProtocolRequestBody;
      reply(200, await runProtocolSubcommand(command, body));
    } catch (error) {
      const { message, code } = error as Error & { code?: string };
      reply(400, { error: message, code });
    }
  });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const checkout = mkdtempSync(path.join(tempDir, 'checkout-'));
const ovldHome = path.join(tempDir, 'ovld-home');
process.env.OVLD_HOME = ovldHome;

after(() => {
  server.close();
  rmSync(tempDir, { recursive: true, force: true });
});

/** An objective with a live session whose key is cached as `attach` caches it. */
async function agent(name: string, sharedResource: string | null) {
  const db = requireDatabaseClient();
  const project = await createProject({ name: `${name} ${Date.now()}`, color: '#123456' });
  const { workspace_id: workspaceId } = (await db.get<{ workspace_id: string }>(
    `SELECT workspace_id FROM projects WHERE id = ?`,
    [project.id]
  ))!;
  const projectResourceId = randomUUID();
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
        created_at, updated_at)
     VALUES (?, ?, ?, 'repo', 'repo', TRUE, 'read_write', 'active', ?, ?)`,
    [projectResourceId, workspaceId, project.id, now, now]
  );
  const resource = await assignNewProjectResourceIdentity(db, {
    workspaceId,
    projectResourceId,
    workspaceResourceId: sharedResource,
    now
  });
  return { resource, projectId: project.id, ...(await attachParticipant(project.id, name, 'cli')) };
}

async function attachParticipant(projectId: string, name: string, method: 'cli' | 'mcp') {
  const { ensureClientDeviceTarget } =
    await import('../../packages/core/service/execution-targets.ts');
  const { createServiceContext } = await import('../../packages/core/service/context.ts');
  const ctx = await createServiceContext({ db: requireDatabaseClient(), source: 'protocol' });
  const target = await ensureClientDeviceTarget({
    ctx,
    deviceFingerprint: randomUUID(),
    deviceLabel: name
  });
  const mission = await createMission({ projectId, firstObjective: `${name} work` });
  const objectiveId = mission.objectives[0]!.displayId;
  const { sessionKey, agentInstructions } = (await runProtocolSubcommand('attach', {
    flags: {
      '--objective-id': objectiveId,
      '--agent': method === 'mcp' ? 'claude-code' : 'codex',
      '--connection-method': method,
      '--execution-target-id': target.executionTargetId
    }
  })) as { sessionKey: string; agentInstructions: string };
  writeCachedSessionKey({
    missionId: mission.displayId,
    objectiveId,
    workingDirectory: checkout,
    sessionKey
  });
  return { objectiveId, sessionKey, agentInstructions, targetId: target.executionTargetId };
}

const cliEntry = new URL('../src/index.ts', import.meta.url).href;
const tsxLoader = import.meta.resolve('tsx');

function ovld(
  objectiveId: string,
  args: string[],
  stdin = ''
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        tsxLoader,
        '--input-type=module',
        '--eval',
        `const { runCli } = await import(${JSON.stringify(cliEntry)});
         try { await runCli({ primaryCommand: 'ovld', argv: process.argv.slice(1) }); }
         catch (error) { console.error(error.message); process.exitCode = 1; }`,
        '--',
        ...args
      ],
      {
        cwd: checkout,
        env: {
          PATH: process.env.PATH,
          HOME: tempDir,
          OVLD_HOME: ovldHome,
          TSX_TSCONFIG_PATH: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
          OVERLORD_BACKEND_URL: backendUrl,
          OVERLORD_BACKEND_URL_DEV: backendUrl,
          OVERLORD_USER_TOKEN: 'test-token',
          OVERLORD_OBJECTIVE_ID: objectiveId
        }
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function ovldJson<T>(objectiveId: string, args: string[], stdin?: string): Promise<T> {
  const result = await ovld(objectiveId, args, stdin);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as T;
}

/** A returned action string, run exactly as printed (plus any further inputs). */
function actionArgs(action: string, extra: string[] = []): string[] {
  const [bin, ...args] = action.split(' ');
  assert.equal(bin, 'ovld');
  return [...args, ...extra];
}

type Claim = {
  claimId: string;
  kind: string;
  path: string;
  field: string | null;
  version: string | null;
  number: number | null;
  status: string;
  revision: number;
};
type Announcement = {
  announcementId: string;
  revision: number;
  state: string;
  expectedDecision: string | null;
  claims: Claim[];
  actions: { show: string; update: string | null; reply: string };
};
type Reply = { replyId: string; claimId: string | null; replyingToReplyId: string | null };

test('all six board commands work from argv, following the returned actions', async () => {
  const alpha = await agent('Alpha', null);
  const beta = await agent('Beta', alpha.resource);
  // Spacing, quotes, `=`, shell characters and a leading dash are all just text.
  const oddVersion = 'R7 "draft" = $(x); 2026-12-10+build';
  const fieldVersion = '-1.0010';

  const posted = await ovldJson<{ announcement: Announcement }>(
    alpha.objectiveId,
    [
      'protocol',
      'announcement-post',
      '--resource-key',
      'repo',
      '--target-branch',
      'main',
      '--rule',
      'protocol.md Announcement board',
      '--expected-change-file',
      '-',
      '--version-claim',
      JSON.stringify({ path: 'contract/VERSION', version: oddVersion, impact: 'minor' }),
      `--version-claim=${JSON.stringify({ path: 'versions.json', field: 'api', version: fieldVersion })}`,
      '--adr-claim',
      JSON.stringify({ path: 'docs/decisions', number: 7, title: 'Seven', expectedDecision: 'Yes' })
    ],
    'Add the board.\nSecond line.'
  );
  const { announcementId, claims } = posted.announcement;
  assert.deepEqual(
    claims.map(claim => [claim.kind, claim.path, claim.field, claim.version ?? claim.number]),
    [
      ['version', 'contract/VERSION', null, oddVersion],
      ['version', 'versions.json', 'api', fieldVersion],
      ['adr', 'docs/decisions', null, 7]
    ]
  );

  const listed = await ovldJson<{ announcements: Announcement[] }>(beta.objectiveId, [
    'protocol',
    'announcement-list',
    '--target-branch',
    'main'
  ]);
  const found = listed.announcements[0]!;
  assert.equal(found.announcementId, announcementId);

  // Thread activity must not dispatch work, create a question, or notify the owner.
  const wakeCounts = () =>
    requireDatabaseClient().get(
      `SELECT (SELECT COUNT(*) FROM execution_requests) AS executions,
            (SELECT COUNT(*) FROM worker_jobs) AS jobs,
            (SELECT COUNT(*) FROM agent_requests) AS questions,
            (SELECT COUNT(*) FROM notifications) AS notifications`
    );
  const beforeThread = await wakeCounts();
  type Posted = { reply: Reply };
  const question = await ovldJson<Posted>(
    beta.objectiveId,
    actionArgs(found.actions.reply, ['--body', 'Is 7 yours?', '--claim-id', claims[2]!.claimId])
  );
  await ovldJson<Posted>(
    alpha.objectiveId,
    actionArgs(posted.announcement.actions.reply, [
      '--body-file',
      '-',
      '--replying-to-reply-id',
      question.reply.replyId
    ]),
    'Yes, until merge.'
  );

  const shown = await ovldJson<{ announcement: Announcement; thread: { replies: Reply[] } }>(
    beta.objectiveId,
    actionArgs(found.actions.show, ['--limit', '10', '--offset', '0'])
  );
  assert.deepEqual(
    shown.thread.replies.map(reply => [reply.claimId, reply.replyingToReplyId]),
    [
      [claims[2]!.claimId, null],
      [null, question.reply.replyId]
    ]
  );

  const flagged = await ovldJson<{ claim: Claim }>(beta.objectiveId, [
    'protocol',
    'announcement-flag-claim',
    '--claim-id',
    claims[1]!.claimId,
    '--expected-revision',
    String(claims[1]!.revision),
    '--target-commit',
    'a'.repeat(40),
    '--reason',
    'stale',
    '--evidence-path',
    'versions.json',
    '--evidence-field',
    'api',
    '--observed-version=-1.0010',
    '--convention',
    'repository_rule',
    '--repository-rule',
    'Released values are never reused.'
  ]);
  assert.equal(flagged.claim.status, 'retired');
  assert.deepEqual(await wakeCounts(), beforeThread);
  const afterFlag = await ovldJson<{ thread: { replies: Reply[] } }>(
    beta.objectiveId,
    actionArgs(found.actions.show)
  );
  assert.deepEqual(afterFlag.thread.replies, shown.thread.replies);

  writeFileSync(
    path.join(checkout, 'claim-updates.json'),
    JSON.stringify([{ claimId: claims[0]!.claimId, action: 'revise', version: '1.10' }])
  );
  const updated = await ovldJson<{ announcement: Announcement }>(
    alpha.objectiveId,
    actionArgs(posted.announcement.actions.update!, [
      '--claim-updates-file',
      'claim-updates.json',
      '--version-claim',
      JSON.stringify({
        path: 'versions.json',
        field: 'api',
        version: '1.00',
        replacesClaimId: claims[1]!.claimId
      }),
      '--adr-claim',
      JSON.stringify({ path: 'docs/decisions', number: 8, title: 'Eight', expectedDecision: 'No' })
    ])
  );
  assert.equal(updated.announcement.revision, 2);
  assert.deepEqual(
    updated.announcement.claims
      .filter(claim => claim.status === 'active')
      .map(claim => claim.version ?? claim.number),
    ['1.10', 7, '1.00', 8]
  );

  const stale = await ovld(
    alpha.objectiveId,
    actionArgs(posted.announcement.actions.update!, ['--close'])
  );
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr, /revision/i);
});

test('repeatable claim flags reject bad input before anything is sent', async () => {
  const runtime = {
    backend: new Proxy({} as CliRuntime['backend'], {
      get() {
        throw new Error('the backend was called');
      }
    }),
    close: () => {}
  };
  const run = (args: string[]) =>
    runProtocolCommand({ runtime, subcommand: 'announcement-post', args });
  const claim = '{"path":"VERSION","version":"1"}';

  for (const args of [['--version-claim'], ['--version-claim', '[1]'], ['--adr-claim=nope']]) {
    await assert.rejects(run(args), /takes one JSON object per occurrence/);
  }
  await assert.rejects(run(['--version-claim', claim, '--version-claims-json', '[]']), /not both/);
  await assert.rejects(run(['--version-claim', claim, '--version-claims-file', '-']), /not both/);
});

test('repeatedFlagValues keeps order, both spellings, and stops at --', () => {
  assert.deepEqual(
    repeatedFlagValues(['--a', '1', '--ab', 'x', '--a=2=3', '--a', '--b', '--', '--a', '4'], '--a'),
    ['1', '2=3', true]
  );
});

test('three attached objectives coordinate one decision question across CLI and hosted MCP', async () => {
  const owner = await agent('Owner', null);
  const peer = await agent('Peer', owner.resource);
  const observer = await attachParticipant(peer.projectId, 'Observer', 'mcp');
  assert.equal(new Set([owner.targetId, peer.targetId, observer.targetId]).size, 3);

  const post = (objectiveId: string, decision: string) =>
    ovldJson<{ announcement: Announcement }>(objectiveId, [
      'protocol',
      'announcement-post',
      '--target-branch',
      'main',
      '--rule',
      'Missing field',
      '--expected-change',
      'Define the default',
      '--expected-decision',
      decision
    ]);
  const first = await post(owner.objectiveId, 'Reject missing fields');
  const second = await post(peer.objectiveId, 'Accept missing fields');
  const announcementId = first.announcement.announcementId;
  const { dispatchMcpRequest } = await import('../../mcp/server.ts');
  async function observe(name: string, args: Record<string, unknown>) {
    const response = await dispatchMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'overlord_announcement_' + name,
        arguments: {
          sessionKey: observer.sessionKey,
          objectiveId: observer.objectiveId,
          ...args
        }
      }
    });
    const result = response?.result as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent: unknown;
    };
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const board = (await observe('list', { targetBranch: 'main' })) as {
    announcements: Announcement[];
  };
  assert.deepEqual(
    new Set(board.announcements.map(row => row.announcementId)),
    new Set([announcementId, second.announcement.announcementId])
  );
  // The linked board exposes attribution, while the objective detail gate still scopes by project.
  const { getActorWorkspaceUserId, setActiveTokenAuth, withRequestContextAsync } =
    await import('../../backend/db.ts');
  const { requireObjectivePermission } = await import('../../backend/rbac.ts');
  const { PERMISSIONS } = await import('@overlord/auth');
  await withRequestContextAsync(async () => {
    setActiveTokenAuth({
      workspaceUserId: getActorWorkspaceUserId(),
      tokenId: 'board-reader',
      scopeGrants: ['mission:read']
    });
    const read = (await observe('show', { announcementId })) as {
      announcement: { author: { objectiveDisplayId: string } };
    };
    assert.equal(read.announcement.author.objectiveDisplayId, owner.objectiveId);
    await assert.rejects(
      requireObjectivePermission({
        objectiveId: owner.objectiveId,
        permission: PERMISSIONS.OBJECTIVE_READ
      }),
      { status: 403 }
    );
    setActiveTokenAuth({
      workspaceUserId: getActorWorkspaceUserId(),
      tokenId: 'project-reader',
      scopeGrants: ['mission:read', 'objective:read'],
      projectIds: [peer.projectId]
    });
    await requireObjectivePermission({
      objectiveId: peer.objectiveId,
      permission: PERMISSIONS.OBJECTIVE_READ
    });
    await assert.rejects(
      requireObjectivePermission({
        objectiveId: read.announcement.author.objectiveDisplayId,
        permission: PERMISSIONS.OBJECTIVE_READ
      }),
      { status: 404 }
    );
  });
  const clarify = (await observe('reply', {
    announcementId,
    body: `Does the rejection also apply to the missing fields accepted by ${second.announcement.announcementId}?`
  })) as { reply: Reply };
  await ovldJson(owner.objectiveId, [
    'protocol',
    'announcement-reply',
    '--announcement-id',
    announcementId,
    '--replying-to-reply-id',
    clarify.reply.replyId,
    '--body',
    'Yes, the decisions conflict for the same input.'
  ]);
  const question = `${owner.objectiveId} rejects missing fields and ${peer.objectiveId} accepts them. Which rule should validation implement?`;
  const asked = await ovldJson<{ eventId: string }>(peer.objectiveId, [
    'protocol',
    'ask',
    '--question',
    question
  ]);
  assert.ok(asked.eventId);
  await ovldJson(peer.objectiveId, [
    'protocol',
    'announcement-reply',
    '--announcement-id',
    announcementId,
    '--body',
    `Validation is waiting on question ${asked.eventId}.`
  ]);
  const shown = (await observe('show', { announcementId })) as {
    thread: { replies: { body: string }[] };
  };
  assert.ok(shown.thread.replies.some(reply => reply.body.includes(asked.eventId)));
  await observe('post', {
    targetBranch: 'main',
    rule: 'Diagnostics',
    expectedChange: 'Document independent diagnostic codes',
    expectedDecision: 'Keep existing codes'
  });
  const requests = await requireDatabaseClient().all(
    'SELECT id FROM agent_requests WHERE summary = ?',
    [question]
  );
  assert.equal(requests.length, 1);

  for (const [participant, method] of [
    [owner, 'cli'],
    [observer, 'mcp']
  ] as const) {
    const flags = { '--objective-id': participant.objectiveId, '--connection-method': method };
    await runProtocolSubcommand('deliver', {
      flags: {
        ...flags,
        '--session-key': participant.sessionKey,
        '--summary': 'Independent work finished.'
      }
    });
    const resumed = (await runProtocolSubcommand('resume-follow-up', { flags })) as {
      agentInstructions: string;
    };
    for (const instructions of [participant.agentInstructions, resumed.agentInstructions]) {
      for (const action of ['list', 'show', 'post', 'reply', 'update', 'flag-claim']) {
        const name =
          method === 'cli'
            ? 'ovld protocol announcement-' + action
            : 'overlord_announcement_' + action.replace('-', '_');
        assert.ok(instructions.includes(name), name);
      }
    }
  }
});

test('finalization reads the target after a later claimant merges first', async () => {
  const early = await agent('Early claimant', null);
  const later = await agent('Later claimant', early.resource);
  const repo = mkdtempSync(path.join(tempDir, 'release-'));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Acceptance',
        '-c',
        'user.email=acceptance@example.invalid',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args
      ],
      { cwd: repo, encoding: 'utf8' }
    ).trim();
  const version = (value: string) => {
    writeFileSync(path.join(repo, 'VERSION'), value + '\n');
    git('add', 'VERSION');
    git('commit', '-qm', value);
  };
  git('init', '-q', '-b', 'main');
  version('1.0.0');
  git('branch', 'early');
  git('switch', '-qc', 'later');
  const claim = (objectiveId: string, value: string) =>
    ovldJson<{ announcement: Announcement }>(objectiveId, [
      'protocol',
      'announcement-post',
      '--target-branch',
      'main',
      '--rule',
      'Release',
      '--expected-change',
      'Per-change release',
      '--version-claim',
      JSON.stringify({ path: 'VERSION', version: value })
    ]);
  const first = await claim(early.objectiveId, '1.0.1');
  const second = await claim(later.objectiveId, '1.0.2');
  version('1.0.2');
  git('switch', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'Land later change', 'later');
  const targetCommit = git('rev-parse', 'main');
  const observed = git('show', targetCommit + ':VERSION');
  assert.equal(observed, '1.0.2');
  await ovldJson(later.objectiveId, actionArgs(second.announcement.actions.update!, ['--close']));
  const original = first.announcement.claims[0]!;
  const retired = await ovldJson<{ claim: Claim }>(later.objectiveId, [
    'protocol',
    'announcement-flag-claim',
    '--claim-id',
    original.claimId,
    '--expected-revision',
    String(original.revision),
    '--target-commit',
    targetCommit,
    '--reason',
    'stale',
    '--evidence-path',
    'VERSION',
    '--observed-version',
    observed,
    '--convention',
    'semver_per_change'
  ]);
  assert.equal(retired.claim.status, 'retired');
  const revised = await ovldJson<{ announcement: Announcement }>(
    early.objectiveId,
    actionArgs(first.announcement.actions.update!, [
      '--version-claim',
      JSON.stringify({ path: 'VERSION', version: '1.0.3', replacesClaimId: original.claimId })
    ])
  );
  const replacement = revised.announcement.claims.find(row => row.status === 'active')!;
  assert.notEqual(replacement.claimId, original.claimId);
  git('switch', '-q', 'early');
  git('merge', '--ff-only', 'main');
  version(replacement.version!);
  git('switch', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'Land early change', 'early');
  assert.equal(git('show', 'main:VERSION'), '1.0.3');
  await ovldJson(early.objectiveId, actionArgs(revised.announcement.actions.update!, ['--close']));
});
