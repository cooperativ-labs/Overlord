/**
 * A coordinated delivery stores one completion in its coordinator's inbox
 * (mission coo:1561, ADR 0187), on both adapters.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  bindWebappDatabaseClient,
  bootstrapIntegrationTestDb,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

async function open(adapter: ConformanceAdapter): Promise<{ cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ovld-completion-'));
    await bootstrapIntegrationTestDb({ sqlitePath: path.join(dir, 'Overlord.sqlite') });
    return { cleanup: async () => {} };
  }
  const handle = await createConformanceDatabase(adapter, 'ovld_completion_test');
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
  completion?: { outcome: string; deliveryId: string; objectiveId: string };
};
type Inbox = { messages: Message[]; nextCursor: string; outstandingCount: number };
type Delivered = { deliveryId: string; replayed?: true };

async function fixture(count: number) {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const project = await createProject({ name: `Completion ${crypto.randomUUID()}` });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        Array.from({ length: count }, (_, index) => ({ instructions: `Work ${index}` }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string; displayId: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = async (operationId: string) => {
    const opened = await call<{ orchestrationId: string; coordinatorKey: string }>(
      'open-orchestration',
      { '--operation-id': operationId }
    );
    const key = { '--coordinator-key': opened.coordinatorKey };
    return {
      key,
      orchestrationId: opened.orchestrationId,
      inbox: (flags: Record<string, string> = {}) => call<Inbox>('inbox', { ...key, ...flags })
    };
  };
  /** Launches one objective inline under a coordinator and attaches its worker. */
  const worker = async (key: Record<string, string>, index: number) => {
    const launched = await call<{ results: { executionRequestId: string }[] }>(
      'launch-objectives',
      {
        ...key,
        '--objectives-json': JSON.stringify([
          {
            objectiveId: created.objectives[index]!.id,
            agent: 'codex',
            executor: { kind: 'inline' }
          }
        ])
      }
    );
    const requestId = launched.results[0]!.executionRequestId;
    const attached = await call<{ sessionKey: string }>('attach', {
      '--execution-request-id': requestId
    });
    const session = { '--session-key': attached.sessionKey };
    return {
      requestId,
      session,
      deliver: (flags: Record<string, string> = {}) =>
        call<Delivered>('deliver', { ...session, '--summary': 'Renamed the config file', ...flags })
    };
  };
  return { call, coordinator, worker, missionId, objectives: created.objectives };
}

async function notifiesOnce() {
  const { call, coordinator, worker, missionId, objectives } = await fixture(2);
  const mine = await coordinator('mine');
  const other = await coordinator('other');
  const a = await worker(mine.key, 0);
  const b = await worker(other.key, 1);

  // A waiting coordinator learns of the delivery without polling again.
  const waiting = mine.inbox({ '--wait-ms': '5000' });
  await delay(400);
  const started = performance.now();
  const delivered = await a.deliver({ '--operation-id': 'deliver-a' });
  const accepted = performance.now();
  const page = await waiting;
  const latency = performance.now() - accepted;
  console.log(
    `completion latency: ${Math.round(latency)} ms after acceptance, ${Math.round(performance.now() - started)} ms after the deliver call`
  );
  assert.ok(latency < 2000, `handoff took ${latency} ms`);
  const [message] = page.messages;
  assert.equal(page.messages.length, 1);
  assert.deepEqual(message!.completion, {
    outcome: 'delivered',
    deliveryId: delivered.deliveryId,
    objectiveId: objectives[0]!.id
  });
  assert.equal(message!.executionRequestId, a.requestId);
  assert.equal(message!.from, a.requestId);
  assert.equal(message!.to, 'orchestrator');
  assert.equal(message!.kind, 'completion');
  assert.equal(message!.needsReply, false);
  assert.ok(message!.body.includes(delivered.deliveryId));
  assert.ok(message!.body.includes('Renamed the config file'));
  const reports = await call<{ items: { id: string }[] }>('list-deliveries', {
    '--objective-id': message!.completion!.objectiveId
  });
  assert.deepEqual(
    reports.items.map(item => item.id),
    [delivered.deliveryId]
  );

  // The owner sees who recorded it.
  const { buildWebappServiceContext } = await import('./db.ts');
  const { readOwnerCoordination } = await import('../packages/core/service/mailbox.ts');
  const view = await readOwnerCoordination(buildWebappServiceContext(), missionId);
  const shown = view.orchestrations.flatMap(item => item.threads.flatMap(t => t.messages));
  assert.deepEqual(
    shown.map(item => item.completion),
    [true]
  );

  // Retries, sequential and concurrent, replay the receipt and add nothing.
  const retries = await Promise.all(
    [1, 2, 3].map(() => a.deliver({ '--operation-id': 'deliver-a' }))
  );
  for (const retry of retries) assert.equal(retry.deliveryId, delivered.deliveryId);
  assert.equal((await mine.inbox()).outstandingCount, 1);
  // The other coordinator's inbox is its own.
  assert.equal((await other.inbox()).outstandingCount, 0);

  // Offline during the delivery and its concurrent retries: one completion on return.
  const racing = await Promise.all(
    [1, 2, 3].map(() => b.deliver({ '--operation-id': 'deliver-b' }))
  );
  const back = await other.inbox();
  assert.deepEqual(
    back.messages.map(item => [item.executionRequestId, item.completion?.deliveryId]),
    [[b.requestId, racing[0]!.deliveryId]]
  );
  await call('ack', {
    ...other.key,
    '--message-ids-json': JSON.stringify([back.messages[0]!.messageId])
  });
  assert.equal((await other.inbox()).outstandingCount, 0);

  // Follow-up work on the delivered execution does not complete it again.
  const followUp = await call<{ sessionKey: string }>('resume-follow-up', {
    '--objective-id': objectives[1]!.id,
    '--summary': 'Follow-up'
  });
  await call('deliver', { '--session-key': followUp.sessionKey, '--summary': 'Follow-up done' });
  assert.equal((await other.inbox()).outstandingCount, 0);
}

async function onlyAcceptedDelivery() {
  const { call, coordinator, worker, objectives } = await fixture(3);
  const { requireDatabaseClient, buildWebappServiceContext } = await import('./db.ts');
  const { markExecutionFailed } = await import('../packages/core/service/execution-requests.ts');
  const db = requireDatabaseClient();
  const mine = await coordinator('states');

  // Progress, silence and an ended session are not deliveries.
  const ended = await worker(mine.key, 0);
  await call('update', { ...ended.session, '--summary': 'All done', '--phase': 'review' });
  await call('heartbeat', ended.session);
  await db.run(
    'UPDATE agent_sessions SET ended_at = ? WHERE id = (SELECT launched_session_id FROM execution_requests WHERE id = ?)',
    [new Date().toISOString(), ended.requestId]
  );
  await assert.rejects(ended.deliver());
  // Neither is a failed launch; mission-status reports it.
  const failed = await call<{ results: { executionRequestId: string }[] }>('launch-objectives', {
    ...mine.key,
    '--objectives-json': JSON.stringify([
      { objectiveId: objectives[1]!.id, agent: 'codex', executor: { kind: 'inline' } }
    ])
  });
  const failedId = failed.results[0]!.executionRequestId;
  await db.run("UPDATE execution_requests SET status = 'launching' WHERE id = ?", [failedId]);
  await markExecutionFailed({
    ctx: { ...buildWebappServiceContext(), source: 'runner' },
    requestId: failedId,
    error: 'boom'
  });
  assert.equal((await mine.inbox()).outstandingCount, 0);

  // An agent message of the same kind never carries the server's field, and
  // agents cannot use the reserved operation ID.
  const last = await worker(mine.key, 2);
  const claim = (operationId: string) =>
    call('send-message', {
      ...last.session,
      '--to': 'orchestrator',
      '--operation-id': operationId,
      '--kind': 'completion',
      '--body': 'I delivered, honest'
    });
  await claim('fake');
  await assert.rejects(claim('delivery:fake'), { code: 'invalid_input' });
  const forged = await mine.inbox();
  assert.equal(forged.messages.length, 1);
  assert.equal(forged.messages[0]!.completion, undefined);

  // A closed coordinator and the off switch still get the result.
  await call('close-orchestration', mine.key);
  const prior = process.env.OVERLORD_COORDINATION_DISABLED;
  process.env.OVERLORD_COORDINATION_DISABLED = 'true';
  try {
    // 4-byte characters keep the body within the mailbox limit.
    const delivered = await last.deliver({ '--summary': '🚀'.repeat(5000) });
    const page = await mine.inbox();
    assert.equal(page.messages.at(-1)!.completion?.deliveryId, delivered.deliveryId);
    assert.ok(Buffer.byteLength(page.messages.at(-1)!.body) <= 8192);
  } finally {
    if (prior === undefined) delete process.env.OVERLORD_COORDINATION_DISABLED;
    else process.env.OVERLORD_COORDINATION_DISABLED = prior;
  }
}

for (const adapter of conformanceAdapters())
  describe(`Coordinator completion [${adapter}]`, () => {
    for (const [name, exercise] of [
      ['reaches a waiting or returning coordinator exactly once', notifiesOnce],
      ['reports only an accepted delivery', onlyAcceptedDelivery]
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
