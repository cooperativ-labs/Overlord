import type { ProjectListLifecycle, ProjectResourceReadRequest } from '@overlord/contract';

/**
 * How much of a board's terminal (`complete` / `cancelled`) history is loaded.
 * Boards open on `recent` — the server's rolling completed-mission window — and
 * switch to `all-completed` when the operator asks for older missions.
 */
export type MissionBoardScope = 'recent' | 'all-completed';

export const keys = {
  meta: ['meta'] as const,
  /** Sign-in accounts linked to the signed-in user (auth service, not REST). */
  linkedAccounts: ['auth', 'linked-accounts'] as const,
  hostedMcpConnection: (apiBaseUrl: string) => ['hosted-mcp-connection', apiBaseUrl] as const,
  /** One Git tab read; `request` is a placeholder string while the read is disabled. */
  projectResourceRead: (
    accountId: string | null,
    projectId: string,
    request: ProjectResourceReadRequest | string | undefined
  ) => ['project-resource-read', accountId, projectId, request] as const,
  projectResourceReadCatalog: (accountId: string | null, projectId: string) =>
    ['project-resource-read-catalog', accountId, projectId] as const,
  projectResourceWriteReceipt: (
    accountId: string | null,
    projectId: string,
    operationId: string | undefined
  ) => ['project-resource-write-receipt', accountId, projectId, operationId] as const,
  profile: ['profile'] as const,
  userTokens: ['user-tokens'] as const,
  /** Prefix for invalidating webhook subscriptions across all workspaces. */
  webhooksPrefix: ['webhooks'] as const,
  webhookSubscriptions: (workspaceId: string) => ['webhooks', workspaceId] as const,
  webhookDeliveries: (id: string) => ['webhooks', id, 'deliveries'] as const,
  organizations: ['organizations'] as const,
  organizationAdmins: (id: string) => ['organization', id, 'admins'] as const,
  defaultProject: ['profile', 'default-project'] as const,
  inbox: ['inbox'] as const,
  /**
   * Files on one private Inbox capture. Deliberately outside the `inbox` prefix
   * so refreshing the capture list does not refetch every open card's files.
   */
  inboxItemAttachments: (inboxItemId: string) =>
    ['inbox-item', inboxItemId, 'attachments'] as const,
  /** Cross-workspace recent + agent-Next missions shown in the Inbox column. */
  inboxMissions: ['inbox-missions'] as const,
  /** Cross-workspace objective activity feed rendered on the Feed page. */
  activityFeed: ['activity-feed'] as const,
  notifications: ['notifications'] as const,
  notificationPreferences: ['profile', 'notification-preferences'] as const,
  workspaces: ['workspaces'] as const,
  workspaceMembers: (id: string) => ['workspace', id, 'members'] as const,
  workspaceExecutionTargets: (id: string) => ['workspace', id, 'execution-targets'] as const,
  workspaceInvitations: (id: string) => ['workspace', id, 'invitations'] as const,
  projects: (workspaceId?: string, lifecycle: ProjectListLifecycle = 'active') =>
    workspaceId
      ? (['workspace', workspaceId, 'projects', lifecycle] as const)
      : (['projects', lifecycle] as const),
  project: (id: string) => ['project', id] as const,
  runQueues: (projectId: string) => ['project', projectId, 'run-queues'] as const,
  projectStatuses: (projectId: string) => ['project', projectId, 'statuses'] as const,
  workspaceProjectStatuses: (workspaceId: string) =>
    ['workspace', workspaceId, 'project-statuses'] as const,
  projectResources: (id: string) => ['project', id, 'resources'] as const,
  projectTags: (id: string) => ['project', id, 'tags'] as const,
  projectRepository: (id: string, executionTargetId: string | null, resourceKey?: string | null) =>
    [
      'project',
      id,
      'repository',
      executionTargetId ?? 'primary',
      resourceKey ?? 'primary'
    ] as const,
  missions: (projectId: string) => ['project', projectId, 'missions'] as const,
  /**
   * One project board's missions for a given completed-mission scope (coo:941).
   * `recent` holds the default rolling window; `all-completed` holds the
   * expanded archive. Both sit under `missions(projectId)`, so every existing
   * prefix invalidation still refreshes them together.
   */
  missionsScoped: (projectId: string, scope: MissionBoardScope) =>
    ['project', projectId, 'missions', scope] as const,
  mission: (id: string) => ['mission', id] as const,
  missionSchedule: (id: string) => ['mission', id, 'schedule'] as const,
  missionBranches: (id: string) => ['mission', id, 'branches'] as const,
  worktrees: ['worktrees'] as const,
  missionEvents: (id: string) => ['mission', id, 'events'] as const,
  missionDeliveries: (id: string) => ['mission', id, 'deliveries'] as const,
  /** Operator-only mission summary envelope (`GET /api/missions/:id/summary`). */
  missionSummary: (id: string) => ['mission', id, 'summary'] as const,
  missionCoordination: (id: string) => ['mission', id, 'coordination'] as const,
  missionAttention: (id: string) => ['mission', id, 'coordination', 'attention'] as const,
  missionEscalation: (missionId: string, requestId: string) =>
    ['mission', missionId, 'coordination', 'escalation', requestId] as const,
  missionArtifacts: (id: string) => ['mission', id, 'artifacts'] as const,
  missionSharedContext: (id: string) => ['mission', id, 'context'] as const,
  missionFileChanges: (id: string) => ['mission', id, 'file-changes'] as const,
  /**
   * Server objective read (`?objectiveId=`). Nested under `missionFileChanges`
   * so invalidating the mission prefix refreshes every objective's list.
   */
  objectiveFileChanges: (missionId: string, objectiveId: string) =>
    ['mission', missionId, 'file-changes', 'objective', objectiveId] as const,
  /** Answerable agent-session requests (permission / question / choice / retry) for a mission. */
  missionAgentRequests: (id: string, objectiveId?: string | null) =>
    objectiveId
      ? (['mission', id, 'agent-requests', objectiveId] as const)
      : (['mission', id, 'agent-requests'] as const),
  /**
   * The complete open-request collection (every page) for a mission, or one objective. Nested
   * under `missionAgentRequests(id)` so realtime and answer invalidation of the mission prefix
   * refresh it with the legacy reads.
   */
  missionOpenAgentRequests: (id: string, objectiveId?: string | null) =>
    ['mission', id, 'agent-requests', 'open-collection', objectiveId ?? null] as const,
  /** Inbound instructions queued from Overlord into a mission's live session. */
  objectiveAttachments: (objectiveId: string) => ['objective', objectiveId, 'attachments'] as const,
  /**
   * Provisional draft evidence for one objective (`GET /api/objectives/:id/report-drafts`).
   * Outside every mission prefix on purpose: a draft write refreshes only this read, never the
   * mission, summary, badges or seen state.
   */
  objectiveReportDrafts: (objectiveId: string) =>
    ['objective', objectiveId, 'report-drafts'] as const,
  objectiveEffectiveLaunchConfig: (
    objectiveId: string,
    agent: string,
    executionTargetId?: string | null
  ) =>
    [
      'objective',
      objectiveId,
      'effective-launch-config',
      agent,
      executionTargetId ?? 'selected'
    ] as const,
  agentCatalog: (workspaceId?: string | null) =>
    workspaceId ? (['agent-catalog', workspaceId] as const) : (['agent-catalog'] as const),
  runnerStatus: ['runner', 'status'] as const,
  runnerServiceStatus: ['runner', 'service-status'] as const,
  launchSettings: (workspaceId?: string | null) =>
    workspaceId ? (['launch-settings', workspaceId] as const) : (['launch-settings'] as const),
  launchPreference: (projectId: string) => ['project', projectId, 'launch-preference'] as const,
  projectExecutionTarget: (projectId: string) =>
    ['project', projectId, 'execution-target'] as const,
  /** `GET /api/connections?scope=all`: every connected account and provider availability. */
  accountConnections: ['connections', 'all'] as const,
  projectEverhourLink: (projectId: string) => ['project', projectId, 'everhour-link'] as const,
  projectEverhour: (projectId: string) => ['project', projectId, 'everhour'] as const,
  missionEverhour: (id: string) => ['mission', id, 'everhour'] as const,
  githubIntegration: (workspaceId: string) => ['integrations', 'github', workspaceId] as const,
  projectGitHubLink: (projectId: string) => ['project', projectId, 'github-link'] as const,
  missionGitHubPullRequest: (id: string) => ['mission', id, 'github-pull-request'] as const
};
