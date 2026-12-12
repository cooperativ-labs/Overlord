import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProtocolRequestBody } from './protocol/flags.ts';

/**
 * The announcement board through both MCP servers (coo:1478, ADR 0138): the hosted
 * dispatcher in-process, and the local connector shim spawning the real CLI, which
 * posts over HTTP to the same database.
 */

const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'overlord-mcp-announcements-')));
process.env.OVERLORD_SQLITE_PATH = path.join(tempDir, 'ambient.sqlite');
const { bindWebappDatabaseClient, createConformanceDatabase } = await import('./test-helpers.ts');
const adapter = process.env.TEST_DATABASE_URL ? 'postgres' : 'sqlite';
const database = await createConformanceDatabase(adapter, 'ovld_mcp_board');
after(database.cleanup);
await bindWebappDatabaseClient({ client: database.db });

const { requireDatabaseClient } = await import('./db.ts');
const { createMission, createProject } = await import('./repository.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { dispatchMcpRequest } = await import('../mcp/server.ts');
const { hostedMcpToolDefinitions } = await import('../mcp/tool-catalog.ts');
const { assignNewProjectResourceIdentity } =
  await import('../packages/core/service/workspace-resources.ts');

const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', chunk => chunks.push(chunk));
  request.on('end', async () => {
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ProtocolRequestBody;
      reply(200, await runProtocolSubcommand(request.url!.split('/').at(-1)!, body));
    } catch (error) {
      const { message, code, details, status } = error as Error & {
        code?: string;
        details?: unknown;
        status?: number;
      };
      reply(status ?? 500, { error: message, code, details });
    }
  });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const backendUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// The shim runs `OVLD_BIN`; point it at the CLI source.
const cliEntry = new URL('../cli/src/index.ts', import.meta.url).href;
const cliRunner = path.join(tempDir, 'ovld.mjs');
writeFileSync(
  cliRunner,
  `const { runCli } = await import(${JSON.stringify(cliEntry)});
try { await runCli({ primaryCommand: 'ovld', argv: process.argv.slice(2) }); }
catch (error) { console.error(error.message); process.exitCode = 1; }
`
);
const ovldBin = path.join(tempDir, 'ovld');
writeFileSync(
  ovldBin,
  `#!/bin/sh\nexec "${process.execPath}" --import "${import.meta.resolve('tsx')}" "${cliRunner}" "$@"\n`
);
chmodSync(ovldBin, 0o755);

after(() => {
  server.close();
  rmSync(tempDir, { recursive: true, force: true });
});

type ToolResult = {
  isError?: boolean;
  content: Array<{ text: string }>;
  structuredContent?: any;
};
type Call = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

const hosted: Call = async (name, args) => {
  const response = await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args }
  });
  return response!.result as ToolResult;
};

const local: Call = (name, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../connectors/core/scripts/overlord-mcp.mjs', import.meta.url))],
      {
        cwd: tempDir,
        env: {
          PATH: process.env.PATH,
          HOME: tempDir,
          OVLD_HOME: path.join(tempDir, 'ovld-home'),
          OVLD_BIN: ovldBin,
          TSX_TSCONFIG_PATH: fileURLToPath(new URL('../cli/tsconfig.json', import.meta.url)),
          OVERLORD_BACKEND_URL: backendUrl,
          OVERLORD_BACKEND_URL_DEV: backendUrl,
          OVERLORD_USER_TOKEN: 'test-token'
        }
      }
    );
    let stdout = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.on('error', reject);
    child.on('close', () => {
      try {
        const response = JSON.parse(stdout.trim());
        // The shim answers an argument it rejects itself with a JSON-RPC error.
        if (response.error) reject(new Error(response.error.message));
        else resolve(response.result as ToolResult);
      } catch {
        reject(new Error(`${name} returned no result: ${stdout}`));
      }
    });
    child.stdin.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`
    );
  });

async function ok(call: Call, name: string, args: Record<string, unknown>): Promise<any> {
  const result = await call(name, args);
  assert.notEqual(result.isError, true, result.content[0]!.text);
  return result.structuredContent;
}

async function refused(call: Call, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(name, args);
  assert.equal(result.isError, true, `${name} should be refused`);
  return result.content[0]!.text;
}

async function attachedObjective(name: string, sharedResource: string | null) {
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
  const mission = await createMission({ projectId: project.id, firstObjective: `${name} work` });
  const objectiveId = mission.objectives[0]!.displayId;
  const { sessionKey } = (await runProtocolSubcommand('attach', {
    flags: { '--objective-id': objectiveId }
  })) as { sessionKey: string };
  return { resource, caller: { objectiveId, sessionKey } };
}

const TOOL_NAMES = ['list', 'show', 'post', 'update', 'flag_claim', 'reply'].map(
  suffix => `overlord_announcement_${suffix}`
);

test('both catalogs publish the six tools, none of which accepts an author', () => {
  const published = hostedMcpToolDefinitions.filter(tool =>
    tool.name.startsWith('overlord_announcement_')
  );
  assert.deepEqual(published.map(tool => tool.name).sort(), [...TOOL_NAMES].sort());
  for (const tool of published) {
    assert.ok((tool.inputSchema.required as string[]).includes('sessionKey'), tool.name);
    const inputs = Object.keys(tool.inputSchema.properties as object);
    assert.deepEqual(
      inputs.filter(key => /author|reporter/i.test(key)),
      []
    );
    assert.equal(
      tool.annotations.readOnlyHint,
      /_(list|show)$/.test(tool.name),
      `${tool.name} read-only hint`
    );
  }
});

for (const [label, first, second] of [
  ['hosted then local', hosted, local],
  ['local then hosted', local, hosted]
] as Array<[string, Call, Call]>) {
  test(`post, thread, update and flag-claim across both servers: ${label}`, async () => {
    const alpha = await attachedObjective(`Alpha ${label}`, null);
    const beta = await attachedObjective(`Beta ${label}`, alpha.resource);

    const post = {
      ...alpha.caller,
      targetBranch: 'main',
      rule: 'protocol.md Announcement board',
      // Leading dashes and newlines must survive the shim's command line.
      expectedChange: '- add MCP tools\n- keep "quotes" and $(shell) text',
      expectedDecision: '--not-a-flag',
      versionClaims: [{ path: 'contract/VERSION', version: '9.1.0', impact: 'minor' }],
      adrClaims: [
        { path: 'contract/decisions', number: 7, title: 'Tools', expectedDecision: 'Adopt' }
      ],
      clientRequestId: 'post-1'
    };
    const posted = await ok(first, 'overlord_announcement_post', post);
    const announcement = posted.announcement;
    const announcementId = announcement.announcementId as string;
    assert.equal(announcement.author.objectiveDisplayId, alpha.caller.objectiveId);
    assert.equal(announcement.expectedChange, post.expectedChange);
    assert.equal(announcement.expectedDecision, post.expectedDecision);
    assert.match(announcement.actions.show, /^overlord_announcement_show /);
    const [versionClaim, adrClaim] = announcement.claims;

    // A retry through the other server returns the same post.
    const replay = await ok(second, 'overlord_announcement_post', post);
    assert.equal(replay.replayed, true);
    assert.equal(replay.announcement.announcementId, announcementId);

    // Both servers return the same read results.
    for (const [name, args] of [
      ['overlord_announcement_list', { ...beta.caller, targetBranch: 'main', limit: 5 }],
      ['overlord_announcement_show', { ...beta.caller, announcementId }]
    ] as const) {
      assert.deepEqual(await ok(second, name, args), await ok(first, name, args), name);
    }

    const question = await ok(second, 'overlord_announcement_reply', {
      ...beta.caller,
      announcementId,
      claimId: versionClaim.claimId,
      body: '- is 9.1.0 yours?'
    });
    assert.equal(question.reply.body, '- is 9.1.0 yours?');
    assert.equal(question.reply.author.objectiveDisplayId, beta.caller.objectiveId);
    assert.match(question.reply.actions.reply, /^overlord_announcement_reply /);
    const answer = await ok(first, 'overlord_announcement_reply', {
      ...alpha.caller,
      announcementId,
      replyingToReplyId: question.reply.replyId,
      body: 'Yes.',
      clientRequestId: 'answer-1'
    });
    assert.equal(answer.reply.replyingToReplyId, question.reply.replyId);
    const thread = await ok(second, 'overlord_announcement_show', {
      ...beta.caller,
      announcementId,
      limit: 1,
      offset: 1
    });
    assert.deepEqual(
      thread.thread.replies.map((reply: { replyId: string }) => reply.replyId),
      [answer.reply.replyId]
    );
    assert.equal(thread.thread.total, 2);

    // Refusals carry the same code and details from both servers.
    for (const call of [first, second]) {
      const conflict = await refused(call, 'overlord_announcement_post', {
        ...beta.caller,
        targetBranch: 'main',
        rule: 'r',
        expectedChange: 'c',
        versionClaims: post.versionClaims
      });
      assert.match(conflict, /announcement_claim_conflict/);
      assert.ok(conflict.includes(announcementId), conflict);

      const stale = await refused(call, 'overlord_announcement_update', {
        ...alpha.caller,
        announcementId,
        expectedRevision: 99,
        rule: 'r'
      });
      assert.match(stale, /announcement_revision_conflict/);
      assert.match(stale, /currentRevision/);

      assert.match(
        await refused(call, 'overlord_announcement_update', {
          ...beta.caller,
          announcementId,
          expectedRevision: 1,
          rule: 'taken over'
        }),
        /author objective|its own|not.*owner|only/i
      );
      // A peer's objective id cannot be borrowed with one's own session.
      assert.match(
        await refused(call, 'overlord_announcement_reply', {
          sessionKey: beta.caller.sessionKey,
          objectiveId: alpha.caller.objectiveId,
          announcementId,
          body: 'impersonation'
        }),
        /does not match/
      );
    }

    const updated = await ok(second, 'overlord_announcement_update', {
      ...alpha.caller,
      announcementId,
      expectedRevision: 1,
      clearExpectedDecision: true,
      claimUpdates: [{ claimId: adrClaim.claimId, action: 'revise', number: 8 }],
      // Two independent file-backed inputs must survive the shim transport.
      versionClaims: [{ path: 'package.json', field: 'version', version: '2.0.0' }]
    });
    assert.equal(updated.announcement.revision, 2);
    assert.equal(updated.announcement.expectedDecision, null);
    assert.deepEqual(
      updated.announcement.claims.map(
        (claim: { version: string | null; number: number | null }) => claim.version ?? claim.number
      ),
      ['9.1.0', 8, '2.0.0']
    );

    const flag = {
      ...beta.caller,
      claimId: versionClaim.claimId,
      expectedRevision: versionClaim.revision,
      targetCommit: 'a'.repeat(40),
      reason: 'stale',
      evidencePath: 'contract/VERSION',
      observedVersion: '9.1.0',
      convention: 'semver_per_change'
    };
    assert.match(
      await refused(second, 'overlord_announcement_flag_claim', {
        ...flag,
        observedVersion: '9.0.0'
      }),
      /decide|lower|equal/i
    );
    const retired = await ok(first, 'overlord_announcement_flag_claim', flag);
    assert.equal(retired.replayed, false);
    assert.equal(retired.claim.status, 'retired');
    assert.equal(retired.claim.retirement.reportedBy.objectiveDisplayId, beta.caller.objectiveId);
    const again = await ok(second, 'overlord_announcement_flag_claim', flag);
    assert.equal(again.replayed, true);
    assert.deepEqual(again.claim, retired.claim);

    const closed = await ok(first, 'overlord_announcement_update', {
      ...alpha.caller,
      announcementId,
      expectedRevision: 2,
      close: true,
      closeNote: 'Landed.'
    });
    assert.equal(closed.announcement.state, 'closed');
  });
}

test('a missing required argument is rejected by both servers before Protocol', async () => {
  const args = { sessionKey: 'unused', announcementId: 'unused' };
  const response = await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'overlord_announcement_reply', arguments: args }
  });
  assert.match(JSON.stringify(response), /Missing required argument: body/);
  await assert.rejects(
    local('overlord_announcement_reply', args),
    /Missing required argument: body/
  );
});
