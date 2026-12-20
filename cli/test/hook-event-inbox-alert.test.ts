import { codexInboxAlert, inboxAlert } from '@overlord/core/service/inbox-alert';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { BackendClient } from '../src/backend-client.ts';
import { isHarnessNotificationPrompt, runNativeHookEvent } from '../src/hook-event.ts';

const missionId = 'coo:1';
const objectiveId = 'coo:1.abcd';
const launchEnv = { OVERLORD_MISSION_ID: missionId, OVERLORD_OBJECTIVE_ID: objectiveId };

type Fixture = {
  claudeCodeVersion: string;
  cloudAlertPrompt: Record<string, unknown> & { prompt: string };
  latchVariants: string[];
  humanLookalikes: string[];
};

/** cloudAlertPrompt is a live 2.1.353 observation; latchVariants and humanLookalikes are replays. */
const fixture = (
  JSON.parse(
    readFileSync(
      new URL('../../connectors/adapters/claude/fixtures/inbox-alert-prompt.json', import.meta.url),
      'utf8'
    )
  ) as { payload: Fixture }
).payload;

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'hook-alert-'));
  const workingDirectory = path.join(root, 'checkout');
  mkdirSync(workingDirectory);
  const previous = process.env.OVLD_HOME;
  process.env.OVLD_HOME = path.join(root, 'data');
  t.after(() => {
    if (previous === undefined) delete process.env.OVLD_HOME;
    else process.env.OVLD_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const requests: Array<Record<string, unknown>> = [];
  const backend = {
    post: async <T>(request: Parameters<BackendClient['post']>[0]): Promise<T> => {
      requests.push(request.body as Record<string, unknown>);
      return { eventId: 'event-1' } as T;
    }
  };
  const prompt = (agent: 'claude' | 'codex', text: string, turn: number) =>
    runNativeHookEvent({
      backend,
      workingDirectory,
      agent,
      hookTypeFlag: 'UserPromptSubmit',
      env: launchEnv,
      payloadRaw: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: `${agent}-root`,
        cwd: workingDirectory,
        prompt: text,
        // Codex skips its launch prompt (turn 0); later turns carry a number.
        ...(agent === 'codex' ? { turn_number: turn, turn_id: `turn-${turn}` } : {})
      })
    });
  return { requests, prompt, workingDirectory, backend };
}

test('live Claude cloud alert payload records no follow-up', async t => {
  const { requests, workingDirectory, backend } = setup(t);
  assert.equal(fixture.claudeCodeVersion, '2.1.353');
  const result = await runNativeHookEvent({
    backend,
    workingDirectory,
    agent: 'claude',
    hookTypeFlag: 'UserPromptSubmit',
    env: launchEnv,
    payloadRaw: JSON.stringify({ ...fixture.cloudAlertPrompt, cwd: workingDirectory })
  });
  assert.equal(result.recorded, false);
  assert.equal(result.skipped, 'harness_notification');
  assert.deepEqual(result.hookOutput, {});
  assert.deepEqual(requests, []);
});

test('every alert Overlord sends is skipped for Claude and Codex, with and without wake ids', async t => {
  const { requests, prompt } = setup(t);
  const generated = [
    inboxAlert(true),
    inboxAlert(false),
    inboxAlert(true, 'wake-1'),
    inboxAlert(false, 'wake-2'),
    codexInboxAlert({ orchestrationId: 'orch-1', missionId })
  ];
  // The fixture's replayed Latch Claude texts are exactly what the generator produces today.
  assert.deepEqual(fixture.latchVariants.slice(0, 2), [inboxAlert(true), inboxAlert(false)]);
  let turn = 1;
  for (const agent of ['claude', 'codex'] as const) {
    for (const text of [...generated, ...fixture.latchVariants, fixture.cloudAlertPrompt.prompt]) {
      const result = await prompt(agent, text, turn++);
      assert.equal(result.skipped, 'harness_notification', `${agent}: ${text}`);
    }
  }
  assert.deepEqual(requests, []);
});

test('ordinary prompts and look-alike user text are still recorded', async t => {
  const { requests, prompt } = setup(t);
  const human = ['Please also update the README.', ...fixture.humanLookalikes];
  let turn = 1;
  for (const agent of ['claude', 'codex'] as const) {
    for (const text of human) {
      const result = await prompt(agent, text, turn++);
      assert.equal(result.recorded, true, `${agent}: ${text}`);
    }
  }
  // Each recorded prompt went to the backend as a follow-up with its text intact; attach builds
  // directives only from these, so alerts can no longer crowd them out.
  assert.equal(requests.length, human.length * 2);
  const texts = requests.map(r => (r.fileInputs as Record<string, string>)['--prompt-file']);
  for (const text of human) assert.ok(texts.includes(text.trim()), text);
});

test('only harnesses Overlord wakes skip alerts', () => {
  const alert = inboxAlert(true);
  assert.equal(isHarnessNotificationPrompt('claude', alert), true);
  assert.equal(isHarnessNotificationPrompt('Codex', alert), true);
  // Cursor, Antigravity and Pi get no Overlord alert, so their prompts are never second-guessed.
  for (const agent of ['cursor', 'antigravity', 'pi']) {
    assert.equal(isHarnessNotificationPrompt(agent, alert), false, agent);
  }
  // The existing Claude <task-notification> rule is unchanged.
  assert.equal(
    isHarnessNotificationPrompt('claude', '<task-notification>x</task-notification>'),
    true
  );
  assert.equal(
    isHarnessNotificationPrompt('codex', '<task-notification>x</task-notification>'),
    false
  );
});
