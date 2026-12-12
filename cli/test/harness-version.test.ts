import assert from 'node:assert/strict';
import test from 'node:test';

import {
  harnessVersionFromResult,
  harnessVersionGates,
  readHarnessVersion,
  requireHarnessMinimum,
  requireHarnessVerified
} from '../src/harness-version.js';

test('readHarnessVersion parses the version line and passes timeout and env through', () => {
  const calls: Array<{ bin: string; args: string[]; timeout: number; env?: unknown }> = [];
  const version = readHarnessVersion('codex', {
    env: { PATH: '/x' },
    timeoutMs: 1234,
    run: (bin, args, options) => {
      calls.push({ bin, args, timeout: options.timeout, env: options.env });
      return { status: 0, stdout: 'codex-cli 0.170.0\n' };
    }
  });
  assert.equal(version, '0.170.0');
  assert.deepEqual(calls, [
    { bin: 'codex', args: ['--version'], timeout: 1234, env: { PATH: '/x' } }
  ]);
});

test('readHarnessVersion is null for a missing binary, a failed probe or unparseable output', () => {
  assert.equal(
    readHarnessVersion('x', { run: () => ({ status: null, error: new Error('ENOENT') }) }),
    null
  );
  assert.equal(readHarnessVersion('x', { run: () => ({ status: 1, stdout: '1.2.3' }) }), null);
  assert.equal(readHarnessVersion('x', { run: () => ({ status: 0, stdout: 'no version' }) }), null);
  assert.equal(harnessVersionFromResult({ status: 0, stdout: 'Claude Code 2.1.329' }), '2.1.329');
});

test('harness version gates come from the adapter descriptors', () => {
  assert.deepEqual(harnessVersionGates('codex-app-server'), {
    minimum: '0.170.0',
    verified: '0.171.0'
  });
  assert.equal(harnessVersionGates('antigravity').minimum, '1.5.4');
  assert.equal(requireHarnessMinimum('claude'), harnessVersionGates('claude').minimum);
  assert.equal(requireHarnessVerified('codex-app-server'), '0.171.0');
  assert.deepEqual(harnessVersionGates('no-such-adapter'), { minimum: null, verified: null });
  assert.throws(() => requireHarnessMinimum('no-such-adapter'));
});
