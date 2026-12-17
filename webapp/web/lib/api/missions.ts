import type {
  ActivityFeedDto,
  AgentRequestListResponse,
  AgentRequestPagedListResponse,
  ArtifactDto,
  BranchActionBody,
  CreateArtifactBody,
  CreateInboxItemBody,
  CreateMissionBody,
  ForgetTerminalSessionBody,
  ForgetTerminalSessionResultDto,
  GenerateCommitMessageBody,
  GenerateCommitMessageResultDto,
  InboxItemDto,
  InboxMissionsResponse,
  MarkMissionSummarySeenBody,
  MissionBranchListDto,
  MissionDeliveriesDto,
  MissionDetailDto,
  MissionDto,
  MissionEventDto,
  MissionFileChangesDto,
  MissionScheduleDto,
  MissionSearchDateField,
  MissionSummaryResponse,
  MissionSummarySeenResponse,
  ObjectiveAttachmentDto,
  ObjectiveFileChangesDto,
  OkResponse,
  PurgeMergedWorktreesBody,
  PurgeWorktreesResultDto,
  RedeliverAgentRequestResultDto,
  RemoveWorktreeBody,
  ReorderBoardColumnBody,
  ResolveAgentRequestResultDto,
  ScheduleInput,
  SearchObjectiveState,
  SearchResponseV3,
  SearchResultEntityType,
  SharedContextEntryDto,
  UpdateArtifactBody,
  UpdateInboxItemBody,
  UpdateMissionBody,
  UpsertSharedContextBody,
  WorktreeDto
} from '@overlord/contract';
import type {
  AgentRequestDismissalBody,
  AgentRequestDismissalResultDto,
  CoordinationAttentionPageDto,
  CoordinationEscalationDto,
  MissionCoordinationDto,
  ReissueOrchestrationResponse200,
  RevokeOrchestrationResponse200
} from '@overlord/contract/api';

import { request } from './request.ts';

export const missionsApi = {
  listMissions: (
    projectId: string,
    options: { includeObjectives?: boolean; includeAllCompleted?: boolean } = {}
  ) => {
    const params = new URLSearchParams();
    if (options.includeObjectives) params.set('includeObjectives', '1');
    if (options.includeAllCompleted) params.set('includeAllCompleted', '1');
    const query = params.toString();
    return request<MissionDto[]>(
      'GET',
      `/api/projects/${projectId}/missions${query ? `?${query}` : ''}`
    );
  },
  reorderBoardColumn: (projectId: string, body: ReorderBoardColumnBody) =>
    request<MissionDto[]>('PATCH', `/api/projects/${projectId}/board/reorder`, body),
  searchMissionsV3: (
    query: string,
    options: {
      projectIds?: string[];
      resourceKeys?: string[];
      dateField?: MissionSearchDateField;
      from?: string;
      to?: string;
      limit?: number;
      entityTypes?: SearchResultEntityType[];
      objectiveStates?: SearchObjectiveState[];
      matchesPerResult?: number;
    } = {}
  ) => {
    const params = new URLSearchParams({ q: query });
    if (options.projectIds?.length) params.set('projectIds', options.projectIds.join(','));
    if (options.resourceKeys?.length) params.set('resourceKeys', options.resourceKeys.join(','));
    if (options.dateField) params.set('dateField', options.dateField);
    if (options.from) params.set('from', options.from);
    if (options.to) params.set('to', options.to);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.entityTypes?.length) params.set('entityTypes', options.entityTypes.join(','));
    if (options.objectiveStates?.length) {
      params.set('objectiveStates', options.objectiveStates.join(','));
    }
    if (options.matchesPerResult !== undefined) {
      params.set('matchesPerResult', String(options.matchesPerResult));
    }
    return request<SearchResponseV3>('GET', `/api/search/v3?${params.toString()}`);
  },
  getMission: (id: string) => request<MissionDetailDto>('GET', `/api/missions/${id}`),
  createMission: (body: CreateMissionBody) =>
    request<MissionDetailDto>('POST', '/api/missions', body),
  listInboxItems: () => request<InboxItemDto[]>('GET', '/api/inbox'),
  /** Cross-workspace recent + agent-Next missions for the Inbox column (coo:826). */
  listInboxMissions: () => request<InboxMissionsResponse>('GET', '/api/inbox/missions'),
  getActivityFeed: (before?: string | null) => {
    const params = new URLSearchParams();
    if (before) params.set('before', before);
    const query = params.toString();
    return request<ActivityFeedDto>('GET', `/api/activity-feed${query ? `?${query}` : ''}`);
  },
  createInboxItem: (body: CreateInboxItemBody) => request<InboxItemDto>('POST', '/api/inbox', body),
  updateInboxItem: (id: string, body: UpdateInboxItemBody) =>
    request<InboxItemDto>('PATCH', `/api/inbox/${id}`, body),
  deleteInboxItem: (id: string) => request<{ ok: true }>('DELETE', `/api/inbox/${id}`),
  promoteInboxItem: (id: string, projectId: string) =>
    request<MissionDetailDto>('POST', `/api/inbox/${id}/promote`, { projectId }),
  listInboxItemAttachments: (inboxItemId: string) =>
    request<ObjectiveAttachmentDto[]>('GET', `/api/inbox/${inboxItemId}/attachments`),
  /**
   * Upload a single File to a private Inbox capture. Same raw-body shape as
   * `uploadObjectiveAttachment`; promotion later moves the file onto the
   * created mission's first objective.
   */
  uploadInboxItemAttachment: (inboxItemId: string, file: File) =>
    request<ObjectiveAttachmentDto>('POST', `/api/inbox/${inboxItemId}/attachments`, file, {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Upload-Filename': encodeURIComponent(file.name)
    }),
  deleteInboxItemAttachment: (inboxItemId: string, attachmentId: string) =>
    request<ObjectiveAttachmentDto[]>(
      'DELETE',
      `/api/inbox/${inboxItemId}/attachments/${attachmentId}`
    ),
  updateMission: (id: string, body: UpdateMissionBody) =>
    request<MissionDetailDto>('PATCH', `/api/missions/${id}`, body),
  getMissionSchedule: (id: string) =>
    request<MissionScheduleDto>('GET', `/api/missions/${id}/schedule`),
  upsertMissionSchedule: (id: string, body: ScheduleInput) =>
    request<MissionScheduleDto>('PUT', `/api/missions/${id}/schedule`, body),
  clearMissionSchedule: (id: string) =>
    request<OkResponse>('DELETE', `/api/missions/${id}/schedule`),
  deleteMission: (id: string) => request<OkResponse>('DELETE', `/api/missions/${id}`),
  generateMissionTitle: (id: string) =>
    request<MissionDetailDto>('POST', `/api/missions/${id}/generate-title`),
  generateCommitMessage: (id: string, body?: GenerateCommitMessageBody) =>
    request<GenerateCommitMessageResultDto>(
      'POST',
      `/api/missions/${id}/generate-commit-message`,
      body
    ),
  branchAction: (id: string, body: BranchActionBody) =>
    request<MissionDetailDto>('POST', `/api/missions/${id}/branch/action`, body),
  listMissionBranches: (id: string) =>
    request<MissionBranchListDto>('GET', `/api/missions/${id}/branches`),
  listWorktrees: () => request<WorktreeDto[]>('GET', '/api/worktrees'),
  removeWorktree: (body: RemoveWorktreeBody) =>
    request<PurgeWorktreesResultDto>('POST', '/api/worktrees/remove', body),
  purgeMergedWorktrees: (body?: PurgeMergedWorktreesBody) =>
    request<PurgeWorktreesResultDto>('POST', '/api/worktrees/purge-merged', body),
  listMissionEvents: (id: string) =>
    request<MissionEventDto[]>('GET', `/api/missions/${id}/events`),
  forgetMissionLatchSession: (missionId: string, body: ForgetTerminalSessionBody) =>
    request<ForgetTerminalSessionResultDto>(
      'POST',
      `/api/missions/${missionId}/terminal-sessions/forget`,
      body
    ),
  listMissionDeliveries: (id: string) =>
    request<MissionDeliveriesDto>('GET', `/api/missions/${id}/deliveries`),
  /** Operator-only mission summary envelope; `eligible` is the only eligibility signal (v166). */
  getMissionSummary: (id: string) =>
    request<MissionSummaryResponse>('GET', `/api/missions/${id}/summary`),
  markMissionSummarySeen: (id: string, body: MarkMissionSummarySeenBody) =>
    request<MissionSummarySeenResponse>('PUT', `/api/missions/${id}/summary/seen`, body),
  /** Owner inspection (ADR 0178): threads for the owner's web session, otherwise only the flag. */
  getMissionCoordination: (id: string) =>
    request<MissionCoordinationDto>('GET', `/api/missions/${id}/orchestrations`),
  /** Owner Needs attention list (ADR 0178): unresolved questions, oldest first; empty for anyone else. */
  getMissionAttention: (
    missionId: string,
    options: { cursor?: string | null; limit?: number } = {}
  ) => {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.cursor) params.set('cursor', options.cursor);
    const query = params.toString();
    return request<CoordinationAttentionPageDto>(
      'GET',
      `/api/missions/${missionId}/attention${query ? `?${query}` : ''}`
    );
  },
  /** Owner lookup (ADR 0184): the private question behind an escalated human request; 404 otherwise. */
  getMissionEscalation: (missionId: string, requestId: string) =>
    request<CoordinationEscalationDto>(
      'GET',
      `/api/missions/${missionId}/escalations/${encodeURIComponent(requestId)}`
    ),
  /** Owner-only key reissue; the new key is in this one response and is never stored. */
  reissueOrchestration: (missionId: string, orchestrationId: string, generation: number) =>
    request<ReissueOrchestrationResponse200>(
      'POST',
      `/api/missions/${missionId}/orchestrations/${encodeURIComponent(orchestrationId)}/reissue`,
      { generation }
    ),
  revokeOrchestration: (missionId: string, orchestrationId: string) =>
    request<RevokeOrchestrationResponse200>(
      'POST',
      `/api/missions/${missionId}/orchestrations/${encodeURIComponent(orchestrationId)}/revoke`,
      {}
    ),
  listMissionArtifacts: (id: string) =>
    request<ArtifactDto[]>('GET', `/api/missions/${id}/artifacts`),
  createMissionArtifact: (missionId: string, body: CreateArtifactBody) =>
    request<ArtifactDto>('POST', `/api/missions/${missionId}/artifacts`, body),
  updateMissionArtifact: (missionId: string, artifactId: string, body: UpdateArtifactBody) =>
    request<ArtifactDto>('PATCH', `/api/missions/${missionId}/artifacts/${artifactId}`, body),
  deleteMissionArtifact: (missionId: string, artifactId: string) =>
    request<OkResponse>('DELETE', `/api/missions/${missionId}/artifacts/${artifactId}`),
  listMissionSharedContext: (id: string) =>
    request<SharedContextEntryDto[]>('GET', `/api/missions/${id}/context`),
  upsertMissionSharedContext: (missionId: string, body: UpsertSharedContextBody) =>
    request<SharedContextEntryDto>('PUT', `/api/missions/${missionId}/context`, body),
  listMissionFileChanges: (id: string) =>
    request<MissionFileChangesDto>('GET', `/api/missions/${id}/file-changes`),
  listObjectiveFileChanges: (missionId: string, objectiveId: string) =>
    request<ObjectiveFileChangesDto>(
      'GET',
      `/api/missions/${missionId}/file-changes?objectiveId=${encodeURIComponent(objectiveId)}`
    ),

  listAgentRequests: (missionId: string, objectiveId?: string | null) =>
    request<AgentRequestListResponse>(
      'GET',
      `/api/agent-requests?missionId=${encodeURIComponent(missionId)}${
        objectiveId ? `&objectiveId=${encodeURIComponent(objectiveId)}` : ''
      }`
    ),
  /**
   * One page of a mission's (or one objective's) open requests, oldest first. Status is filtered
   * on the server before the page limit; follow `page.nextCursor` until `page.complete`.
   */
  listOpenAgentRequestsPage: (
    missionId: string,
    options: { objectiveId?: string | null; cursor?: string | null; limit?: number } = {}
  ) => {
    const params = new URLSearchParams({ missionId, status: 'open' });
    if (options.objectiveId) params.set('objectiveId', options.objectiveId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.cursor) params.set('cursor', options.cursor);
    return request<AgentRequestPagedListResponse>(
      'GET',
      `/api/agent-requests?${params.toString()}`
    );
  },
  dismissAgentRequest: (requestId: string, body: AgentRequestDismissalBody) =>
    request<AgentRequestDismissalResultDto>(
      'POST',
      `/api/agent-requests/${encodeURIComponent(requestId)}/dismissal`,
      body
    ),
  restoreAgentRequest: (requestId: string) =>
    request<AgentRequestDismissalResultDto>(
      'DELETE',
      `/api/agent-requests/${encodeURIComponent(requestId)}/dismissal`
    ),
  /**
   * Answer a request. `expectedRevision` is required by the server: a stale card must lose
   * rather than overwrite a decision someone else already made.
   */
  resolveAgentRequest: (
    requestId: string,
    body: { resolution: Record<string, unknown>; expectedRevision: number }
  ) =>
    request<ResolveAgentRequestResultDto>(
      'POST',
      `/api/agent-requests/${encodeURIComponent(requestId)}/resolve`,
      body
    ),
  /**
   * Send a recorded answer again after a failed or unconfirmed delivery (ADR 0065).
   * `expectedAttempt` is the `delivery.attempt` the card read, so two clients start one attempt.
   * An unconfirmed delivery needs `confirmUnconfirmed: true` after the person checked the session.
   */
  redeliverAgentRequest: (
    requestId: string,
    body: { expectedAttempt: number; confirmUnconfirmed?: boolean }
  ) =>
    request<RedeliverAgentRequestResultDto>(
      'POST',
      `/api/agent-requests/${encodeURIComponent(requestId)}/redeliver`,
      body
    )
};
