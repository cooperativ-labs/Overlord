import type { WorkspaceExecutionTargetDto } from '@overlord/contract';

export function accessibleSourceTargets(targets: WorkspaceExecutionTargetDto[] = []) {
  return targets.filter(
    target => target.type === 'local' && target.status === 'active' && target.hasCurrentUserAccess
  );
}
