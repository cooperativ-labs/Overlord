import { PERMISSIONS } from '@overlord/auth';
import { PROTOCOL_FLAGS } from '@overlord/contract';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scratch = process.env.OVERLORD_TMPDIR ?? path.join(import.meta.dirname, '../.overlord/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = mkdtempSync(path.join(scratch, 'ovld-protocol-subcommand-table-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const { operatorWorkspaceUserId, setActiveWorkspaceUser } = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});
const { setActiveTokenAuth } = await import('./db.ts');
const { ApiError } = await import('./errors.ts');
const { protocolResponseIsPrivate, runProtocolSubcommand, SUBCOMMAND_PERMISSIONS } =
  await import('./protocol.ts');

// The permission every subcommand carried before the handlers were split into
// ./protocol/<group>.ts. Moving a handler between groups must not change it.
const EXPECTED_PERMISSIONS = {
  'project-items': PERMISSIONS.MISSION_READ,
  'mission-run': PERMISSIONS.MISSION_READ,
  'mission-status': PERMISSIONS.MISSION_READ,
  'mission-card': PERMISSIONS.MISSION_READ,
  'mission-cards': PERMISSIONS.MISSION_READ,
  'project-missions': PERMISSIONS.MISSION_READ,
  'mission-items': PERMISSIONS.MISSION_READ,
  'close-items': PERMISSIONS.EVENT_CREATE,
  'list-items': PERMISSIONS.MISSION_READ,
  'resolve-items': PERMISSIONS.MISSION_UPDATE,
  'action-items': PERMISSIONS.MISSION_READ,
  'objective-queue': PERMISSIONS.OBJECTIVE_READ,
  'restore-items': PERMISSIONS.MISSION_UPDATE,
  'answer-request': PERMISSIONS.SESSION_ATTACH,
  attach: PERMISSIONS.SESSION_ATTACH,
  update: PERMISSIONS.EVENT_CREATE,
  'sync-changes': PERMISSIONS.EVENT_CREATE,
  heartbeat: PERMISSIONS.EVENT_CREATE,
  ask: PERMISSIONS.EVENT_CREATE,
  deliver: PERMISSIONS.EVENT_CREATE,
  'delivery-receipt': PERMISSIONS.MISSION_READ,
  'report-draft': PERMISSIONS.MISSION_READ,
  'delivery-summary-context': PERMISSIONS.EVENT_CREATE,
  'publish-delivery-summary': PERMISSIONS.EVENT_CREATE,
  'hook-event': PERMISSIONS.EVENT_CREATE,
  'resume-follow-up': PERMISSIONS.SESSION_ATTACH,
  create: null,
  prompt: PERMISSIONS.MISSION_CREATE,
  'load-context': PERMISSIONS.MISSION_READ,
  'list-deliveries': PERMISSIONS.MISSION_READ,
  'objective-changes': PERMISSIONS.MISSION_READ,
  'launch-objective': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'open-orchestration': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'close-orchestration': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'launch-objectives': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'list-execution-targets': PERMISSIONS.PROJECT_READ,
  'reorder-objectives': PERMISSIONS.OBJECTIVE_UPDATE,
  'queue-objective': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'dequeue-objective': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'retry-queue-entry': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'reorder-run-queue': PERMISSIONS.EXECUTION_REQUEST_CREATE,
  'create-run-queue': PERMISSIONS.PROJECT_UPDATE,
  'update-run-queue': PERMISSIONS.PROJECT_UPDATE,
  'delete-run-queue': PERMISSIONS.PROJECT_UPDATE,
  'reorder-project-run-queues': PERMISSIONS.PROJECT_UPDATE,
  'run-queue': PERMISSIONS.OBJECTIVE_READ,
  connect: PERMISSIONS.SESSION_ATTACH,
  search: PERMISSIONS.MISSION_READ,
  'discuss-objective': PERMISSIONS.OBJECTIVE_SUBMIT,
  'add-objectives': PERMISSIONS.OBJECTIVE_UPDATE,
  'update-objective': PERMISSIONS.OBJECTIVE_UPDATE,
  'update-mission-due-date': PERMISSIONS.MISSION_UPDATE,
  'delete-missions': null,
  'delete-objectives': null,
  'record-work': PERMISSIONS.MISSION_CREATE,
  'read-context': PERMISSIONS.MISSION_READ,
  'write-context': PERMISSIONS.MISSION_UPDATE,
  'add-artifact': PERMISSIONS.ARTIFACT_CREATE,
  'update-artifact': PERMISSIONS.MISSION_UPDATE,
  'attachment-list': PERMISSIONS.ARTIFACT_READ,
  'attachment-download-url': PERMISSIONS.ARTIFACT_READ,
  'auth-status': null,
  'agent-catalog': null,
  'discover-project': PERMISSIONS.PROJECT_READ,
  statuses: PERMISSIONS.PROJECT_READ,
  'create-project': null,
  'register-target': null,
  'announcement-list': PERMISSIONS.MISSION_READ,
  'announcement-show': PERMISSIONS.MISSION_READ,
  'announcement-post': PERMISSIONS.EVENT_CREATE,
  'announcement-update': PERMISSIONS.EVENT_CREATE,
  'announcement-flag-claim': PERMISSIONS.EVENT_CREATE,
  'announcement-reply': PERMISSIONS.EVENT_CREATE,
  'send-message': PERMISSIONS.MISSION_READ,
  inbox: PERMISSIONS.MISSION_READ,
  ack: PERMISSIONS.MISSION_READ,
  thread: PERMISSIONS.MISSION_READ
};

// The protocol subcommands named by contract/authorization.md.
const EXPECTED_PROJECT_AUTOMATION = new Set([
  'create',
  'load-context',
  'search',
  'discover-project',
  'statuses',
  'list-deliveries',
  'objective-changes',
  'attachment-list',
  'attachment-download-url',
  'auth-status'
]);

const NOT_FOUND = {
  status: 404,
  message: 'Not found',
  detail: undefined,
  code: undefined
};

test('project automation dispatch admits only the contract subcommands', async () => {
  setActiveTokenAuth({
    workspaceUserId: operatorWorkspaceUserId,
    tokenId: 'automation-token',
    scopeGrants: [],
    projectIds: ['selected-project']
  });
  try {
    for (const name of Object.keys(SUBCOMMAND_PERMISSIONS)) {
      // Omit mutation inputs. Admitted commands can still fail validation or RBAC.
      const flags: Record<string, string> = {};
      if (name === 'discover-project') flags['--project-id'] = 'selected-project';
      if (name === 'search') flags['--response-version'] = '1';
      const body = { flags };
      if (EXPECTED_PROJECT_AUTOMATION.has(name)) {
        try {
          await runProtocolSubcommand(name, body);
        } catch (error) {
          assert.ok(error instanceof ApiError, `${name}: ${error}`);
          assert.ok([400, 403].includes(error.status), `${name}: ${error.status} ${error.message}`);
        }
      } else {
        await assert.rejects(() => runProtocolSubcommand(name, body), NOT_FOUND, name);
      }
    }
    for (const name of ['no-such-subcommand', 'toString', 'constructor']) {
      await assert.rejects(() => runProtocolSubcommand(name, {}), NOT_FOUND, name);
    }
    const invalidDiscoveryFlags: Record<string, string | boolean>[] = [
      { '--directory': '/repo' },
      { '--project-id': '' },
      { '--project-id': true }
    ];
    for (const flags of invalidDiscoveryFlags) {
      await assert.rejects(() => runProtocolSubcommand('discover-project', { flags }), NOT_FOUND);
    }
    await assert.rejects(
      () =>
        runProtocolSubcommand('create', {
          flags: { '--unassigned-to-project': true, '--objective-instructions': 'Test objective' }
        }),
      NOT_FOUND
    );
  } finally {
    setActiveWorkspaceUser(operatorWorkspaceUserId);
  }
});

test('every protocol subcommand keeps its permission across the group split', () => {
  assert.deepEqual({ ...SUBCOMMAND_PERMISSIONS }, EXPECTED_PERMISSIONS);
});

// Responses carrying coordinator or mailbox state, answered `Cache-Control:
// private, no-store` on every request (refactor review 2026-12-20, F1).
const EXPECTED_STATICALLY_PRIVATE = [
  'ack',
  'inbox',
  'launch-objective',
  'launch-objectives',
  'open-orchestration',
  'send-message',
  'thread'
];

test('exactly the coordinator and mailbox subcommands declare private responses', () => {
  const statically = Object.keys(SUBCOMMAND_PERMISSIONS)
    .filter(name => protocolResponseIsPrivate(name, {}))
    .sort();
  assert.deepEqual(statically, EXPECTED_STATICALLY_PRIVATE);
  for (const flag of ['--coordinator-key', '--coordinator-key-file']) {
    const body = { flags: { [flag]: 'coord_example' } };
    assert.equal(protocolResponseIsPrivate('mission-status', body), true, flag);
    assert.equal(protocolResponseIsPrivate('mission-card', body), false, flag);
  }
  assert.equal(protocolResponseIsPrivate('mission-status', { flags: {} }), false);
  for (const name of ['no-such-subcommand', 'toString', 'constructor']) {
    assert.equal(protocolResponseIsPrivate(name, {}), false, name);
  }
});

test('every dispatched command has exactly one generated flag allowlist', () => {
  assert.deepEqual(Object.keys(PROTOCOL_FLAGS).sort(), Object.keys(SUBCOMMAND_PERMISSIONS).sort());
});

test('protocol rejects unknown keys in flags and fileInputs before running the handler', async () => {
  for (const [command, body, keys] of [
    [
      'update',
      { flags: { '--summray': false, '--changed-files-json': '[]' } },
      ['--summray', '--changed-files-json']
    ],
    ['search', { flags: { '--summary': 'only allowed on other commands' } }, ['--summary']],
    ['deliver', { fileInputs: { '--unexpected-file': 'payload' } }, ['--unexpected-file']]
  ] as const) {
    await assert.rejects(
      () => runProtocolSubcommand(command, body),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 400);
        assert.equal(error.code, 'invalid_input');
        for (const key of keys) assert.ok(error.message.includes(key), error.message);
        return true;
      }
    );
  }
});

test('an unknown subcommand is a 404 listing the supported names', async () => {
  for (const name of ['no-such-subcommand', 'toString', 'constructor']) {
    await assert.rejects(
      () => runProtocolSubcommand(name, {}),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 404);
        assert.match(error.message, /Unknown protocol subcommand/);
        return true;
      }
    );
  }
});

test('subcommand group modules never import the dispatcher', () => {
  const groupDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'protocol');
  for (const file of readdirSync(groupDir).filter(name => name.endsWith('.ts'))) {
    const source = readFileSync(path.join(groupDir, file), 'utf8');
    assert.doesNotMatch(source, /from '\.\.\/protocol\.ts'/, `${file} imports ../protocol.ts`);
  }
});
