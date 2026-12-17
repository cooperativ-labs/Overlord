import type { ExecutionRequestDto, ObjectiveDto } from '@overlord/contract';
import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveLaunchSiblingGuard } from './launch-sibling-guard.ts';

test('a runner job does not count as a pending launch of its objective', () => {
  const objective = { id: 'first', state: 'draft', resourceKey: null } as ObjectiveDto;
  const job = {
    objectiveId: 'first',
    status: 'queued',
    requestedSource: 'local_target_mutation'
  } as ExecutionRequestDto;
  const launch = { ...job, requestedSource: 'webapp' } as ExecutionRequestDto;
  const resolve = (executionRequests: ExecutionRequestDto[]) =>
    resolveLaunchSiblingGuard({
      objective,
      siblings: [objective],
      executionRequests,
      allowParallelObjectives: false,
      primaryResourceKey: 'primary'
    }).activeRequest;

  assert.equal(resolve([job]), null);
  assert.equal(resolve([job, launch]), launch);
});
