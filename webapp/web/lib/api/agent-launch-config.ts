import type {
  AgentCatalogDto,
  ExecutionRequestDto,
  LaunchObjectiveBody,
  LaunchPreferenceDto,
  LaunchSettingsDto,
  ObjectiveEffectiveLaunchConfigDto,
  ObjectiveLaunchCommandDto,
  ProjectExecutionTargetDto,
  UpdateAgentCatalogBody,
  UpdateAgentLaunchConfigBody,
  UpdateLaunchPreferenceBody,
  UpdateLaunchSessionDefaultsBody,
  UpdateProjectExecutionTargetBody,
  UpdateTerminalProfileBody
} from '@overlord/contract';

import { request } from './request.ts';

export const agentLaunchConfigApi = {
  launchObjective: (id: string, body: LaunchObjectiveBody) =>
    request<ExecutionRequestDto>('POST', `/api/objectives/${id}/launch`, body),
  getObjectiveLaunchCommand: ({
    id,
    agent,
    model,
    reasoningEffort,
    executionTargetId
  }: {
    id: string;
    agent: string;
    model?: string | null;
    reasoningEffort?: string | null;
    executionTargetId?: string | null;
  }) => {
    const params = new URLSearchParams({ agent });
    if (model) params.set('model', model);
    if (reasoningEffort) params.set('reasoningEffort', reasoningEffort);
    if (executionTargetId) params.set('executionTargetId', executionTargetId);
    return request<ObjectiveLaunchCommandDto>(
      'GET',
      `/api/objectives/${id}/launch-command?${params.toString()}`
    );
  },
  getObjectiveEffectiveLaunchConfig: ({
    id,
    agent,
    executionTargetId
  }: {
    id: string;
    agent: string;
    executionTargetId?: string | null;
  }) => {
    const params = new URLSearchParams({ agent });
    if (executionTargetId) params.set('executionTargetId', executionTargetId);
    return request<ObjectiveEffectiveLaunchConfigDto>(
      'GET',
      `/api/objectives/${id}/effective-launch-config?${params.toString()}`
    );
  },

  getAgentCatalog: (workspaceId: string) =>
    request<AgentCatalogDto>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-catalog`
    ),
  updateAgentCatalog: (body: UpdateAgentCatalogBody, workspaceId: string) =>
    request<AgentCatalogDto>(
      'PUT',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-catalog`,
      body
    ),
  refreshAgentCatalog: (workspaceId: string) =>
    request<AgentCatalogDto>(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-catalog/refresh`
    ),
  getLaunchSettings: (workspaceId: string) =>
    request<LaunchSettingsDto>(
      'GET',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/launch-settings`
    ),
  updateAgentLaunchConfig: (
    agentKey: string,
    body: UpdateAgentLaunchConfigBody,
    workspaceId: string
  ) =>
    request<LaunchSettingsDto>(
      'PATCH',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/launch-settings/agents/${encodeURIComponent(agentKey)}`,
      body
    ),
  updateTerminalProfile: (body: UpdateTerminalProfileBody, workspaceId: string) =>
    request<LaunchSettingsDto>(
      'PATCH',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/launch-settings/terminal-profile`,
      body
    ),
  // The user-level provider/viewer default a new execution target inherits is
  // stored on the profile and can be set before the machine declares a target.
  updateLaunchSessionDefaults: (body: UpdateLaunchSessionDefaultsBody, workspaceId: string) =>
    request<LaunchSettingsDto>(
      'PATCH',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/launch-settings/session-defaults`,
      body
    ),
  getLaunchPreference: (projectId: string) =>
    request<LaunchPreferenceDto>('GET', `/api/projects/${projectId}/launch-preference`),
  updateLaunchPreference: (projectId: string, body: UpdateLaunchPreferenceBody) =>
    request<LaunchPreferenceDto>('PUT', `/api/projects/${projectId}/launch-preference`, body),
  getProjectExecutionTarget: (projectId: string) =>
    request<ProjectExecutionTargetDto>('GET', `/api/projects/${projectId}/execution-target`),
  updateProjectExecutionTarget: (projectId: string, body: UpdateProjectExecutionTargetBody) =>
    request<ProjectExecutionTargetDto>('PUT', `/api/projects/${projectId}/execution-target`, body)
};
