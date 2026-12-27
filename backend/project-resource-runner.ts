import type { ServiceContext } from '../packages/core/service/context.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import { targetMetadata } from '../packages/core/service/local-target/registry.ts';
import {
  type RunnerQueueContext,
  RunnerQueueProvider
} from '../packages/core/service/local-target/runner-queue-provider.ts';
import type { TargetMetadata } from '../packages/core/service/local-target/types.ts';
import type { ProjectResourceReadSource } from '../packages/core/service/project-resource-read-bindings.ts';

import { createCompletionListenerFactory } from './execution/local-target-completion-notify.ts';

/** The owning runner of a project resource source, addressed through the queue. */
export function projectResourceTarget(executionTargetId: string | null): TargetMetadata {
  return targetMetadata({ executionTargetId, type: 'local', reachable: true }, 'runner_queue');
}

/**
 * Per-call queue options: reads pass `signal` and `readTimeoutMs`, writes pass
 * `operationId` and `writeTimeoutMs`. Only the keys given reach the provider.
 */
export type ProjectResourceRunnerOptions = Pick<
  RunnerQueueContext,
  'signal' | 'readTimeoutMs' | 'operationId' | 'writeTimeoutMs'
>;

/** A queue provider for one read or write on the request's owning runner. */
export function projectResourceRunner(
  ctx: ServiceContext,
  projectId: string,
  request: Pick<ProjectResourceReadSource, 'executionTargetId' | 'resourceKey'>,
  options: ProjectResourceRunnerOptions
): RunnerQueueProvider {
  return new RunnerQueueProvider(projectResourceTarget(request.executionTargetId), {
    ctx,
    projectId,
    resourceKey: request.resourceKey,
    ...options,
    createCompletionListener: createCompletionListenerFactory()
  });
}

export function projectResourceSourceNotFound(): never {
  throw new ServiceError('Project resource source not found or changed.', 'not_found', 404);
}
