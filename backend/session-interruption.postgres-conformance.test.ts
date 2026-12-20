/**
 * Claude's Interrupt hook as a session-interrupted signal (mission coo:1566.zqmz, ADR 0192), on
 * both adapters: one alert event and one coordinator notice per interrupted turn.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  bootstrapIntegrationTestDb,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

async function open(adapter: ConformanceAdapter): Promise<{ cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ovld-interrupt-'));
    await bootstrapIntegrationTestDb({ sqlitePath: path.join(dir, 'Overlord.sqlite') });
    return { cleanup: async () => {} };
  }
  const handle = await createConformanceDatabase(adapter, 'ovld_interrupt_test');
  await bindWebappDatabaseClient({ client: handle.db });
  return handle;
}

type Message = {
  messageId: string;
  executionRequestId: string;
  from: string;
  to: string;
  kind: string;
  body: string;
  needsReply: boolean;
  completion?: unknown;
  interruption?: { eventId: string; objectiveId: string };
};
type Inbox = { messages: Message[]; outstandingCount: number };
type HookResult = {
  eventId: string | null;
  objectiveId: string | null;
  sessionId: string | null;
  interruption?: { by: string; source: string | null; reason: string | null; via: string | null };
  coordinatorNotified?: boolean;
  deliveryStatus?: { needed: boolean };
};
type Status = {
  objectives: {
    id: string;
    worker: null | { sessionId: string; interruption: null | Record<string, unknown> };
  }[];
};

const live = JSON.parse(
  readFileSync(
    new URL('../connectors/adapters/claude/fixtures/interrupt-esc.json', import.meta.url),
    'utf8'
  )
) as {
  payload: {
    escInterrupt: { prompt_id: string; source: string; reason: string; via: string };
    pluginAbort: { prompt_id: string; source: string; reason: string };
  };
};

async function fixture() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const project = await createProject({ name: `Interrupt ${crypto.randomUUID()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([{ instructions: 'Work 0' }, { instructions: 'Work 1' }])
    }
  })) as { mission: { id: string }; objectives: { id: string; displayId: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const opened = await call<{ coordinatorKey: string }>('open-orchestration', {
    '--operation-id': 'interrupt-coordinator'
  });
  const key = { '--coordinator-key': opened.coordinatorKey };
  const inbox = () => call<Inbox>('inbox', key);
  const worker = async (index: number, coordinated: boolean) => {
    const launched = await call<{ results: { executionRequestId: string }[] }>(
      'launch-objectives',
      {
        ...(coordinated ? key : { '--coordinate': 'false' }),
        '--objectives-json': JSON.stringify([
          {
            objectiveId: created.objectives[index]!.id,
            agent: 'claude',
            executor: { kind: 'inline' }
          }
        ])
      }
    );
    const requestId = launched.results[0]!.executionRequestId;
    const attached = await call<{ sessionKey: string }>('attach', {
      '--execution-request-id': requestId
    });
    return { requestId, sessionKey: attached.sessionKey };
  };
  const interrupt = (
    sessionKey: string | null,
    native: { prompt_id?: string; source?: string; reason?: string; via?: string }
  ) =>
    call<HookResult>('hook-event', {
      '--hook-type': 'Interrupt',
      ...(sessionKey ? { '--session-key': sessionKey } : {}),
      ...(native.prompt_id ? { '--turn-index': native.prompt_id } : {}),
      ...(native.source ? { '--interrupt-source': native.source } : {}),
      ...(native.reason ? { '--interrupt-reason': native.reason } : {}),
      ...(native.via ? { '--interrupt-via': native.via } : {})
    });
  const stop = (sessionKey: string) =>
    call<HookResult>('hook-event', { '--hook-type': 'Stop', '--session-key': sessionKey });
  const status = () => call<Status>('mission-status');
  return {
    call,
    key,
    inbox,
    worker,
    interrupt,
    stop,
    status,
    missionId,
    objectives: created.objectives
  };
}

async function notifiesOncePerTurn() {
  const { call, inbox, worker, interrupt, stop, status, objectives } = await fixture();
  const a = await worker(0, true);
  const esc = live.payload.escInterrupt;

  const first = await interrupt(a.sessionKey, esc);
  assert.ok(first.eventId);
  assert.equal(first.coordinatorNotified, true);
  assert.deepEqual(first.interruption, {
    by: 'person',
    source: 'user',
    reason: 'stop',
    via: 'terminal',
    promptId: esc.prompt_id
  });

  // A duplicated hook delivery (sequential and concurrent) records nothing new.
  const again = await Promise.all([1, 2, 3].map(() => interrupt(a.sessionKey, esc)));
  for (const result of again) assert.equal(result.eventId, first.eventId);

  const page = await inbox();
  const notices = page.messages.filter(message => message.interruption);
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.equal(notice!.kind, 'interruption');
  assert.equal(notice!.from, a.requestId);
  assert.equal(notice!.to, 'orchestrator');
  assert.equal(notice!.needsReply, false);
  assert.equal(notice!.completion, undefined);
  assert.deepEqual(notice!.interruption, {
    eventId: first.eventId,
    objectiveId: objectives[0]!.id
  });
  assert.match(notice!.body, /interrupted by a person/);
  assert.match(notice!.body, /has not delivered/);

  // Status shows the interruption; the objective is still executing and undelivered.
  const shown = (await status()).objectives.find(item => item.id === objectives[0]!.id)!;
  assert.equal(shown.worker?.interruption?.by, 'person');
  assert.equal(shown.worker?.interruption?.via, 'terminal');

  // A Stop right after the interrupt is not read as finished work.
  assert.equal((await stop(a.sessionKey)).deliveryStatus?.needed, false);

  // Later activity clears the status and restores the reminder.
  await call('update', { '--session-key': a.sessionKey, '--summary': 'Back at it' });
  const cleared = (await status()).objectives.find(item => item.id === objectives[0]!.id)!;
  assert.equal(cleared.worker?.interruption, null);
  assert.equal((await stop(a.sessionKey)).deliveryStatus?.needed, true);

  // A plugin stop on the next turn reports system and is its own notice.
  const plugin = await interrupt(a.sessionKey, live.payload.pluginAbort);
  assert.notEqual(plugin.eventId, first.eventId);
  assert.equal(plugin.interruption?.by, 'system');
  assert.equal(plugin.interruption?.via, null);
  assert.equal((await inbox()).messages.filter(message => message.interruption).length, 2);

  // An interrupt never delivers: delivery still works and stores its own completion.
  await call('deliver', { '--session-key': a.sessionKey, '--summary': 'Finished after interrupt' });
  const after = await inbox();
  assert.equal(after.messages.filter(message => message.completion).length, 1);
  // A delivered (sealed) session's later interrupt writes no notice.
  const late = await interrupt(a.sessionKey, { prompt_id: 'after-delivery', source: 'user' });
  assert.equal(late.coordinatorNotified ?? false, false);
  assert.equal((await inbox()).messages.filter(message => message.interruption).length, 2);
}

async function scopedToTheSession() {
  const { inbox, worker, interrupt } = await fixture();
  // No key, or an unknown key: nothing is recorded or sent.
  assert.equal((await interrupt(null, live.payload.escInterrupt)).eventId, null);
  assert.equal((await interrupt('sess_unknown', live.payload.escInterrupt)).eventId, null);
  // An uncoordinated worker is recorded but tells no coordinator.
  const solo = await worker(1, false);
  const result = await interrupt(solo.sessionKey, {
    prompt_id: 'solo',
    source: 'session',
    reason: 'stop'
  });
  assert.ok(result.eventId);
  assert.equal(result.interruption?.by, 'session');
  assert.equal(result.coordinatorNotified, false);
  // Free text in a native field is not stored; an unknown source classifies as unknown.
  const odd = await interrupt(solo.sessionKey, {
    prompt_id: 'odd',
    source: 'a person typed this',
    reason: 'other'
  });
  assert.deepEqual(odd.interruption, {
    by: 'unknown',
    source: null,
    reason: 'other',
    via: null,
    promptId: 'odd'
  });
  assert.equal((await inbox()).messages.length, 0);
}

for (const adapter of conformanceAdapters())
  describe(`Session interruption [${adapter}]`, () => {
    for (const [name, exercise] of [
      ['records each interrupted turn once and tells the coordinator once', notifiesOncePerTurn],
      ['is scoped to an attached session and its coordinator', scopedToTheSession]
    ] as const)
      it(name, async () => {
        const handle = await open(adapter);
        try {
          await exercise();
        } finally {
          await handle.cleanup();
        }
      });
  });
