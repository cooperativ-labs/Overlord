import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { registeredSession, registerLatchWake } from './latch-wake-runner.ts';
import { latchWakeRegistration } from './latch-wake.ts';

test('registration needs the right Protocol key, owner-only observation and current native conversation', t => {
  const root = mkdtempSync(join(tmpdir(), 'wake-registration-'));
  const old = { ...process.env };
  t.after(() => {
    process.env = old;
  });
  process.env.LATCH_HOME = root;
  process.env.LATCH_SESSION_ID = 'ses_example';
  const dir = join(root, 'sessions', 'ses_example');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bind = (agentSessionId: string) =>
    writeFileSync(
      join(dir, 'conversation-source-binding.json'),
      JSON.stringify({ connector: 'codex', agentSessionId }),
      { mode: 0o600 }
    );
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const route = {
    sessionId: 'worker',
    generation: 1,
    targetId: 'mac',
    connector: 'codex' as const,
    registration: hash('latch-wake:' + hash('key'))
  };
  registerLatchWake('key', 'native');
  assert.equal(registeredSession(route), null);
  bind('other');
  registerLatchWake('key', 'native');
  assert.equal(registeredSession(route), null);
  bind('native');
  registerLatchWake('key', 'native');
  assert.equal(registeredSession(route), 'ses_example');
  const codexRoute = {
    ...route,
    codexThreadId: 'native',
    registration: latchWakeRegistration(hash('key'), 'native')
  };
  assert.equal(registeredSession(codexRoute), 'ses_example');
  assert.equal(registeredSession({ ...codexRoute, codexThreadId: 'other' }), null);
  assert.equal(registeredSession({ ...route, connector: 'claude' }), null);
  assert.equal(registeredSession({ ...route, registration: hash('wrong') }), null);
  bind('replacement');
  assert.equal(registeredSession(route), null);
  assert.equal(registeredSession(codexRoute), null);
  registerLatchWake('key', 'replacement');
  assert.equal(
    registeredSession({
      ...route,
      codexThreadId: 'replacement',
      registration: latchWakeRegistration(hash('key'), 'replacement')
    }),
    null
  );
});
