import {
  EMPTY_TERMINAL_PROFILE,
  parseTerminalProfileJson,
  type TerminalProfile
} from '@overlord/core/service/terminal-profile-types';

import type { BackendClient } from './backend-client.js';
import {
  fetchLaunchSettings,
  launchSettingsPath,
  requireLaunchSettingsWorkspaceId
} from './launch-settings.js';

type LaunchSettingsResponse = {
  executionTargetId: string;
  deviceLabel: string;
  terminalProfile?: TerminalProfile;
};

function terminalProfileFromResponse(body: LaunchSettingsResponse): TerminalProfile {
  const profile = body.terminalProfile;
  if (!profile) return { ...EMPTY_TERMINAL_PROFILE };
  return {
    launcher: profile.launcher ?? null,
    placement: profile.placement ?? 'window',
    chord: profile.chord ?? null,
    background: profile.background ?? false
  };
}

/**
 * Read this device's terminal profile from the workspace-scoped launch-settings
 * route. `workspaceId` is the claimed request's / mission's workspace when the
 * caller knows it; otherwise the acting user's active workspace is resolved.
 */
export async function fetchTerminalProfile({
  backend,
  workspaceId
}: {
  backend: BackendClient;
  workspaceId?: string | null;
}): Promise<TerminalProfile & { executionTargetId: string; deviceLabel: string }> {
  const response = await fetchLaunchSettings<LaunchSettingsResponse>({ backend, workspaceId });
  const profile = terminalProfileFromResponse(response);
  return {
    ...profile,
    executionTargetId: response.executionTargetId,
    deviceLabel: response.deviceLabel
  };
}

export async function saveTerminalProfile({
  backend,
  profile,
  workspaceId
}: {
  backend: BackendClient;
  profile: TerminalProfile;
  workspaceId?: string | null;
}): Promise<TerminalProfile & { executionTargetId: string; deviceLabel: string }> {
  const resolved = await requireLaunchSettingsWorkspaceId({ backend, workspaceId });
  const response = await backend.patch<LaunchSettingsResponse>({
    path: launchSettingsPath(resolved, '/terminal-profile'),
    body: profile
  });
  const saved = terminalProfileFromResponse(response);
  return {
    ...saved,
    executionTargetId: response.executionTargetId,
    deviceLabel: response.deviceLabel
  };
}

export function terminalProfileToLaunchSettings(profile: TerminalProfile): {
  terminalLauncher: string | null;
  terminalLaunchPlacement: TerminalProfile['placement'];
  terminalLaunchChord: string | null;
  terminalLaunchBackground: boolean;
} {
  return {
    terminalLauncher: profile.launcher,
    terminalLaunchPlacement: profile.placement,
    terminalLaunchChord: profile.chord,
    terminalLaunchBackground: profile.background ?? false
  };
}

export { EMPTY_TERMINAL_PROFILE, parseTerminalProfileJson, type TerminalProfile };
