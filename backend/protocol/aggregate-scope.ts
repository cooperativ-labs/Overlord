import type { Permission } from '@overlord/auth';

import {
  resolveMissionId,
  resolveProjectId,
  type ServiceContext
} from '../../packages/core/service/context.ts';
import { serviceDatabaseClient } from '../db.ts';
import { ApiError } from '../errors.ts';
import { requireWorkspacePermission } from '../rbac.ts';
import {
  authorizedWorkspaceScopesInActiveOrganization,
  readLiveProjectName,
  readMissionLabel
} from '../repository.ts';

import { readProtocolAddress } from './addressing.ts';
import { protocolContextFor } from './context.ts';
import type { ProtocolRequestBody } from './flags.ts';

// ---- Aggregate view sources ---------------------------------------------------
//
// `action-items` and `objective-queue` read one named project (or, for action items, one
// named mission) or every workspace of the caller's active organization. This module owns
// that choice: which workspaces a view reads, each authorized for the view's permission, and
// the scope the response reports. Each view keeps its own per-source reads.

export type AggregateViewSource = {
  ctx: ServiceContext;
  /** Set for a named project or mission. */
  projectId?: string;
  /** Set for a named mission. */
  missionId?: string;
};

export type AggregateViewScope =
  | { kind: 'all'; label: string }
  | { kind: 'project'; label: string; projectId: string }
  | {
      kind: 'mission';
      label: string;
      projectId: string;
      missionId: string;
      missionDisplayId: string;
    };

/**
 * The sources of an aggregate read, each authorized for `permission`:
 * - a named project (`--project-id`), or with `missions` a named mission (`--mission-id`,
 *   optionally with its project), resolves in the dispatch workspace `ctx`, which must grant
 *   `permission`;
 * - otherwise every workspace of the caller's active organization that grants `permission`
 *   (a hosted MCP connection: only the consented workspaces). A workspace without it is out
 *   of scope and never fails the others.
 */
export async function aggregateViewSources(
  ctx: ServiceContext,
  body: ProtocolRequestBody,
  permission: Permission,
  options: { missions: boolean }
): Promise<{ sources: AggregateViewSource[]; scope: AggregateViewScope }> {
  const { missionRef: addressedMission, projectRef } = readProtocolAddress(body);
  const missionRef = options.missions ? addressedMission : null;
  if (missionRef || projectRef) {
    await requireWorkspacePermission({ workspaceId: ctx.workspace.id, permission });
    const mission = missionRef ? await resolveMissionId(ctx, missionRef) : null;
    const projectId = mission ? mission.projectId : await resolveProjectId(ctx, projectRef!);
    if (mission && projectRef && (await resolveProjectId(ctx, projectRef)) !== projectId) {
      throw new ApiError(404, 'Mission not found in that project', undefined, 'mission_not_found');
    }
    const projectName = await readLiveProjectName(ctx.db, projectId);
    if (projectName === null) throw new ApiError(404, 'Project not found');
    if (mission) {
      const label = await readMissionLabel(ctx.db, mission.id);
      return {
        sources: [{ ctx, projectId, missionId: mission.id }],
        scope: {
          kind: 'mission',
          label: `${label?.displayId ?? ''} ${label?.title ?? ''}`.trim(),
          projectId,
          missionId: mission.id,
          missionDisplayId: label?.displayId ?? ''
        }
      };
    }
    return {
      sources: [{ ctx, projectId }],
      scope: { kind: 'project', label: projectName, projectId }
    };
  }

  const client = serviceDatabaseClient();
  const sources: AggregateViewSource[] = [];
  for (const scope of await authorizedWorkspaceScopesInActiveOrganization(permission, client)) {
    sources.push({
      ctx: await protocolContextFor(scope.workspaceId, scope.workspaceUserId, client)
    });
  }
  return { sources, scope: { kind: 'all', label: 'all projects' } };
}
