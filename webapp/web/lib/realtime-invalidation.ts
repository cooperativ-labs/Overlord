import type { EntityChangeDto } from '@overlord/contract';

import { invalidateNonEverhourQueries } from './query-invalidation.ts';
import { keys } from './query-keys.ts';

type QueryKey = readonly unknown[];

interface QueryInvalidator {
  invalidateQueries(filters?: {
    queryKey?: QueryKey;
    predicate?: (query: { queryKey: QueryKey }) => boolean;
  }): unknown;
  /** `QueryClient.isFetching`; optional so lightweight test doubles need not implement it. */
  isFetching?(filters?: { queryKey?: QueryKey }): number;
}

/** How long a feed invalidation waits before re-checking whether the feed is still loading. */
const FEED_INVALIDATION_RETRY_MS = 500;
const ACTIVITY_FEED_KEY = JSON.stringify(keys.activityFeed);
/** Clients with a feed invalidation already waiting for an in-flight load to finish. */
const deferredFeedInvalidations = new WeakSet<QueryInvalidator>();

/**
 * The activity feed is a multi-page, cross-workspace read, and almost every
 * mission event in every workspace invalidates it. `invalidateQueries` cancels
 * and restarts an in-flight fetch by default, so under a steady event stream the
 * first load (or a scroll's `fetchNextPage`) could be cancelled over and over
 * and never settle. While the feed is loading, hold the invalidation and apply
 * it once — however many changes arrived — after the load finishes, so the
 * change that landed mid-fetch is still picked up (coo:1344).
 */
function invalidateActivityFeed(queryClient: QueryInvalidator): void {
  if (deferredFeedInvalidations.has(queryClient)) return;
  if ((queryClient.isFetching?.({ queryKey: keys.activityFeed }) ?? 0) > 0) {
    deferredFeedInvalidations.add(queryClient);
    setTimeout(() => {
      deferredFeedInvalidations.delete(queryClient);
      invalidateActivityFeed(queryClient);
    }, FEED_INVALIDATION_RETRY_MS);
    return;
  }
  void queryClient.invalidateQueries({ queryKey: keys.activityFeed });
}

export type RealtimeInvalidationMode = 'targeted' | 'full';

const BRANCH_FIELDS = new Set([
  'active_branch',
  'branch',
  'branch_override',
  'worktree_preference'
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringOrNull(value: unknown): string | null {
  return isNonEmptyString(value) ? value : null;
}

function hasBranchField(change: EntityChangeDto): boolean {
  return (
    change.operation === 'delete' || change.changedFields.some(field => BRANCH_FIELDS.has(field))
  );
}

function unique(keysToInvalidate: QueryKey[]): QueryKey[] {
  const seen = new Set<string>();
  return keysToInvalidate.filter(queryKey => {
    const key = JSON.stringify(queryKey);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function invalidate(queryClient: QueryInvalidator, queryKeys: QueryKey[]): void {
  for (const queryKey of unique(queryKeys)) {
    if (JSON.stringify(queryKey) === ACTIVITY_FEED_KEY) {
      invalidateActivityFeed(queryClient);
      continue;
    }
    void queryClient.invalidateQueries({ queryKey });
  }
}

function projectRepositoryPrefix(projectId: string): QueryKey {
  return ['project', projectId, 'repository'] as const;
}

function allProjectScopedQueries(): QueryKey {
  return ['project'] as const;
}

function missionIdFor(change: EntityChangeDto): string | null {
  return stringOrNull(change.missionId);
}

function objectiveIdFor(change: EntityChangeDto): string | null {
  return stringOrNull(change.objectiveId);
}

function projectIdFor(change: EntityChangeDto): string | null {
  return stringOrNull(change.projectId);
}

function missionWorkflowKeys(change: EntityChangeDto): QueryKey[] | null {
  const missionId = missionIdFor(change);
  const projectId = projectIdFor(change);
  if (!missionId || !projectId) return null;

  const queryKeys: QueryKey[] = [
    keys.mission(missionId),
    keys.missions(projectId),
    // Objective state, session, and execution-request rows all flow through here,
    // and each of them can change what the Feed page activity feed shows.
    keys.activityFeed,
    // Status, provenance, and due-date changes all reshape the Inbox triage list.
    keys.inboxMissions
  ];

  if (hasBranchField(change)) {
    queryKeys.push(keys.missionBranches(missionId), keys.worktrees);
  }

  return queryKeys;
}

function routeChange(change: EntityChangeDto): QueryKey[] | null {
  switch (change.entityType) {
    case 'mission': {
      const workflowKeys = missionWorkflowKeys(change);
      if (change.changedFields.includes('project_id')) {
        return workflowKeys
          ? [...workflowKeys, allProjectScopedQueries()]
          : [allProjectScopedQueries()];
      }
      return workflowKeys;
    }
    case 'objective': {
      const objectiveId = objectiveIdFor(change);
      if (!objectiveId) return null;
      return missionWorkflowKeys(change);
    }
    case 'mission_event': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      // A new `ask` event is a feed item, and any event can be the "latest" line
      // on an executing objective's card.
      return [keys.missionEvents(missionId), keys.missionDeliveries(missionId), keys.activityFeed];
    }
    case 'delivery': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      // A delivery changes the summary envelope's evidence and watermark.
      return [keys.missionDeliveries(missionId), keys.activityFeed, keys.missionSummary(missionId)];
    }
    case 'mission_item': {
      // An item write (a delivery's items, a supersede, or a person's or agent's
      // decision) changes the delivery card that shows it and the summary lists.
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.missionDeliveries(missionId), keys.missionSummary(missionId)];
    }
    case 'mission_summary': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.missionSummary(missionId)];
    }
    case 'changed_file': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.missionFileChanges(missionId)];
    }
    case 'agent_session': {
      if (change.changedFields.includes('conversation_links')) {
        const missionId = missionIdFor(change);
        return missionId ? [keys.mission(missionId)] : null;
      }
      // Capture binding, first callback and health live on the session row and
      // ride on the objective file-change read, so refresh it with the workflow.
      // A session ending turns its unsealed draft from open to abandoned, and
      // that state is derived from the session row, so refresh the draft read too.
      const workflowKeys = missionWorkflowKeys(change);
      const missionId = missionIdFor(change);
      if (!missionId) return workflowKeys;
      const objectiveId = objectiveIdFor(change);
      const draftKeys = objectiveId ? [keys.objectiveReportDrafts(objectiveId)] : [];
      return [...(workflowKeys ?? []), keys.missionFileChanges(missionId), ...draftKeys];
    }
    case 'delivery_report_draft': {
      // Provisional draft evidence (ADR 0078) refreshes only its objective read: it is never a
      // mission item, summary input, badge, seen marker or completion signal.
      const objectiveId = objectiveIdFor(change);
      if (!objectiveId) return null;
      return [keys.objectiveReportDrafts(objectiveId)];
    }
    case 'execution_request': {
      return missionWorkflowKeys(change);
    }
    case 'agent_request': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      // Open questions and choices move the summary watermark.
      return [keys.missionAgentRequests(missionId), keys.missionSummary(missionId)];
    }
    case 'agent_session_input':
    case 'agent_session_channel': {
      // A channel transition changes what the mission panel may still offer (its state and
      // capability snapshot ride on the inputs query), and it releases open requests.
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.missionAgentSessionInputs(missionId), keys.missionAgentRequests(missionId)];
    }
    case 'attachment': {
      const objectiveId = objectiveIdFor(change);
      if (!objectiveId) return null;
      return [keys.objectiveAttachments(objectiveId)];
    }
    case 'shared_context_entry': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.missionSharedContext(missionId)];
    }
    case 'project': {
      const projectId = projectIdFor(change);
      if (!projectId) return null;
      return [['workspace'], keys.project(projectId), keys.missions(projectId)];
    }
    case 'project_resource': {
      const projectId = projectIdFor(change);
      if (!projectId) return null;
      return [
        keys.projectResources(projectId),
        projectRepositoryPrefix(projectId),
        keys.projectExecutionTarget(projectId),
        keys.worktrees
      ];
    }
    case 'target_resource_observation': {
      const projectId = projectIdFor(change);
      if (!projectId) return null;
      return [keys.projectResources(projectId), projectRepositoryPrefix(projectId)];
    }
    case 'mission_branch_observation': {
      const missionId = missionIdFor(change);
      if (!missionId) return null;
      return [keys.mission(missionId), keys.missionBranches(missionId)];
    }
    case 'project_tag': {
      const projectId = projectIdFor(change);
      if (!projectId) return null;
      return [keys.projectTags(projectId), keys.missions(projectId)];
    }
    case 'project_status': {
      const projectId = projectIdFor(change);
      if (!projectId) return null;
      return [keys.projectStatuses(projectId), keys.missions(projectId)];
    }
    case 'workspace':
    case 'workspace_user': {
      return [keys.workspaces, keys.meta, keys.profile];
    }
    case 'workspace_invitation': {
      // No workspace id travels on the change record, so invalidate every
      // `['workspace', ...]`-prefixed query (members, invitations, statuses).
      return [keys.workspaces, keys.meta, ['workspace'] as const];
    }
    case 'profile': {
      return [keys.profile, keys.meta];
    }
    case 'notification': {
      return [keys.notifications];
    }
    case 'user_token': {
      return [keys.userTokens];
    }
    case 'webhook_subscription': {
      return [keys.webhooksPrefix];
    }
    case 'user_image': {
      return [keys.profile, keys.meta];
    }
    case 'workspace_image': {
      return [keys.workspaces, keys.meta];
    }
    case 'device':
    case 'execution_target':
    case 'workspace_user_execution_target':
    case 'user_execution_target_preference': {
      // `keys.launchSettings()` → `['launch-settings']`, which as an invalidation
      // prefix also matches the workspace-scoped `['launch-settings', workspaceId]`
      // entries (coo:331 Phase 0).
      return [keys.launchSettings(), allProjectScopedQueries()];
    }
    default:
      return null;
  }
}

function isEntityChangeDto(value: unknown): value is EntityChangeDto {
  if (!value || typeof value !== 'object') return false;
  const change = value as Partial<EntityChangeDto>;
  return (
    typeof change.seq === 'number' &&
    isNonEmptyString(change.workspaceId) &&
    isNonEmptyString(change.entityType) &&
    isNonEmptyString(change.entityId) &&
    isNonEmptyString(change.operation) &&
    Array.isArray(change.changedFields) &&
    change.changedFields.every(field => typeof field === 'string')
  );
}

export function invalidateRealtimeChanges(
  queryClient: QueryInvalidator,
  changes: unknown
): RealtimeInvalidationMode {
  if (!Array.isArray(changes)) {
    invalidateNonEverhourQueries(queryClient);
    return 'full';
  }

  const queryKeys: QueryKey[] = [];
  for (const change of changes) {
    if (!isEntityChangeDto(change)) {
      invalidateNonEverhourQueries(queryClient);
      return 'full';
    }
    const routed = routeChange(change);
    if (!routed) {
      invalidateNonEverhourQueries(queryClient);
      return 'full';
    }
    queryKeys.push(...routed);
  }

  invalidate(queryClient, queryKeys);
  return 'targeted';
}
