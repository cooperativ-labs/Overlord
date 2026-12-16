import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  executionRequestStatusLabel,
  hasRunnerQueueError,
  isBackgroundRunnerRequest,
  runnerQueueErrorMessage,
  runnerRequestLabel
} from './runner-status.ts';

describe('hasRunnerQueueError', () => {
  it('keeps a data-less queue failure visible while React Query retries it', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: false,
        isFetching: true,
        data: undefined,
        errorUpdateCount: 1
      }),
      true
    );
  });

  it('does not report an error while the first queue request is pending', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: false,
        isFetching: true,
        data: undefined,
        errorUpdateCount: 0
      }),
      false
    );
  });

  it('reports a settled loading error with no queue data', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: true,
        isFetching: false,
        data: undefined,
        errorUpdateCount: 1
      }),
      true
    );
  });

  it('clears the retained error after a successful queue response', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: false,
        isFetching: false,
        data: { activeCount: 0 },
        errorUpdateCount: 1
      }),
      false
    );
  });

  it('does not hide a healthy queue behind a background refetch failure', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: false,
        isFetching: false,
        data: { queue: [], activeCount: 0 },
        errorUpdateCount: 2
      }),
      false
    );
  });

  it('does not stay unavailable while idle with no prior failure', () => {
    assert.equal(
      hasRunnerQueueError({
        isLoadingError: false,
        isFetching: false,
        data: undefined,
        errorUpdateCount: 0
      }),
      false
    );
  });
});

describe('executionRequestStatusLabel', () => {
  it('maps wire queued status to delegated to runner', () => {
    assert.equal(executionRequestStatusLabel('queued'), 'delegated to runner');
    assert.equal(executionRequestStatusLabel('claimed'), 'claimed');
  });

  it('labels an inline delegation apart from a runner-queued request', () => {
    assert.equal(executionRequestStatusLabel('delegated'), 'reserved by agent');
    assert.notEqual(
      executionRequestStatusLabel('delegated'),
      executionRequestStatusLabel('queued')
    );
  });
});

describe('runnerQueueErrorMessage', () => {
  it('returns an Error message', () => {
    assert.equal(
      runnerQueueErrorMessage(new Error('Authentication required')),
      'Authentication required'
    );
  });

  it('returns null for empty errors', () => {
    assert.equal(runnerQueueErrorMessage(null), null);
    assert.equal(runnerQueueErrorMessage(''), null);
  });
});

it('distinguishes background session checks from agent launches', () => {
  const check = {
    requestedSource: 'local_target_mutation',
    requestedAgent: null,
    metadata: { 'overlord.localTargetMutation': { capability: 'inspectLatchSession' } }
  };
  const launch = { ...check, requestedSource: 'manual_run', requestedAgent: 'codex' };
  assert.equal(isBackgroundRunnerRequest(check), true);
  assert.equal(runnerRequestLabel(check), 'Session check');
  assert.equal(isBackgroundRunnerRequest(launch), false);
  assert.equal(runnerRequestLabel(launch), 'codex');
});
