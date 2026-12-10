import assert from 'node:assert/strict';
import test from 'node:test';

import { ServiceError } from '../packages/core/service/errors.ts';

import { reportObservationFailures } from './terminal-session-observer.ts';

function recorder() {
  const lines: Array<{ level: 'info' | 'warn'; args: unknown[] }> = [];
  return {
    lines,
    log: {
      info: (...args: unknown[]) => lines.push({ level: 'info', args }),
      warn: (...args: unknown[]) => lines.push({ level: 'warn', args })
    }
  };
}

test('concurrent-update conflicts are summarized in one info line, not a stack each', () => {
  const conflict = new ServiceError(
    'Terminal session changed; retry',
    'terminal_session_conflict',
    409
  );
  const { lines, log } = recorder();
  const counts = reportObservationFailures(
    [
      { status: 'rejected', reason: conflict },
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: conflict }
    ],
    log
  );
  assert.deepEqual(counts, { conflicts: 2, failures: 0 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.level, 'info');
  assert.match(String(lines[0]!.args[0]), /2 observation\(s\) raced/);
});

test('any other rejection is still logged in full as a warning', () => {
  const boom = new Error('boom');
  const other = new ServiceError('nope', 'forbidden', 403);
  const { lines, log } = recorder();
  const counts = reportObservationFailures(
    [
      { status: 'rejected', reason: boom },
      { status: 'rejected', reason: other }
    ],
    log
  );
  assert.deepEqual(counts, { conflicts: 0, failures: 2 });
  assert.deepEqual(
    lines.map(line => [line.level, line.args[1]]),
    [
      ['warn', boom],
      ['warn', other]
    ]
  );
});

test('a clean sweep logs nothing', () => {
  const { lines, log } = recorder();
  assert.deepEqual(reportObservationFailures([{ status: 'fulfilled', value: 1 }], log), {
    conflicts: 0,
    failures: 0
  });
  assert.equal(lines.length, 0);
});
