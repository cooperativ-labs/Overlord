import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CLOUD_WAIT_MAX_SECONDS,
  INBOX_WAIT_HOST_FIT,
  INBOX_WAIT_OUTCOMES,
  WORKER_WAIT_BASH_TIMEOUT_MS,
  WORKER_WAIT_SECONDS
} from './inbox-wait-guidance.js';
import { coordinationInstructions } from './protocol.js';

test('the worker wait fits every host it can run in', () => {
  // claude -p: the Bash timeout must outlast the wait, or the host stops it before exit 2.
  assert.ok(WORKER_WAIT_BASH_TIMEOUT_MS > WORKER_WAIT_SECONDS * 1000);
  // Claude cloud: the worker wait stays inside the default 30-minute background limit.
  assert.ok(WORKER_WAIT_SECONDS <= CLOUD_WAIT_MAX_SECONDS);
  assert.equal(CLOUD_WAIT_MAX_SECONDS, 1800);
});

test('CLI attach guidance distinguishes mail, timeout and host termination', () => {
  const cli = coordinationInstructions('cli');
  assert.match(cli, /ovld protocol inbox --wait-for 900/);
  assert.ok(cli.includes(INBOX_WAIT_OUTCOMES));
  assert.match(cli, /exit 0 means mail/);
  assert.match(cli, /exit 2 means no reply yet/);
  assert.match(cli, /your host stopped the wait: nothing was acknowledged/);
  assert.match(cli, /run `ovld protocol inbox` once without a wait/);
});

test('CLI attach guidance names each host', () => {
  const cli = coordinationInstructions('cli');
  assert.ok(cli.includes(INBOX_WAIT_HOST_FIT));
  // Headless Claude: background Bash with a timeout that covers the wait.
  assert.match(cli, /background Bash command with `timeout` 960000/);
  assert.match(cli, /`claude -p` run otherwise stops it after 10 minutes/);
  // Claude cloud: 30-minute default.
  assert.match(cli, /within 1800 seconds in a Claude cloud session/);
  // Local Latch and interactive sessions keep their behavior.
  assert.match(cli, /interactive or Latch-hosted session has no limit/);
  // The escalation rule is unchanged.
  assert.match(cli, /If no answer arrives within 15 minutes of sending, run `ovld protocol ask/);
});

test('MCP attach guidance is unchanged: bounded server waits, no shell host limits', () => {
  const mcp = coordinationInstructions('mcp');
  assert.match(mcp, /`overlord_inbox` with `waitMs` 5000 repeatedly for up to 15 minutes/);
  assert.doesNotMatch(mcp, /--wait-for|claude -p|timeout/);
});
