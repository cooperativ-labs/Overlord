import {
  isCodexLocalThreadUrl,
  type OpenCodexConversationRequest,
  type OpenCodexConversationResult
} from '@overlord/contract';
import { missionConversationLinkDtoSchema } from '@overlord/contract/api';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Codex routes must never go through the ordinary navigation handoff. */
export function canDispatchExternalNavigation(url: URL | null): boolean {
  return url !== null && url.protocol !== 'codex:';
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && ID.test(value);
}

function isOpenRequest(payload: unknown): payload is OpenCodexConversationRequest {
  if (!payload || typeof payload !== 'object') return false;
  const { missionId, objectiveId, linkId } = payload as Partial<OpenCodexConversationRequest>;
  return isId(missionId) && isId(objectiveId) && isId(linkId);
}

/** Re-read the owner projection and native target before invoking the OS. */
export async function openCodexConversation({
  payload,
  isTrustedSender,
  platform,
  readApi,
  openExternal
}: {
  payload: unknown;
  isTrustedSender: () => boolean;
  platform: string;
  readApi: (path: string) => Promise<unknown>;
  openExternal: (url: string) => Promise<void>;
}): Promise<OpenCodexConversationResult> {
  if (platform !== 'darwin' || !isOpenRequest(payload) || !isTrustedSender()) {
    return 'unavailable';
  }
  const { missionId, objectiveId, linkId } = payload;
  let url: string;
  try {
    const mission = (await readApi(`/api/missions/${missionId}`)) as {
      id?: unknown;
      workspaceId?: unknown;
      conversationLinksByObjective?: Record<string, unknown>;
    } | null;
    if (
      mission?.id !== missionId ||
      !(isId(mission.workspaceId) || mission.workspaceId === 'local-workspace')
    ) {
      return 'unavailable';
    }
    const links = mission.conversationLinksByObjective?.[objectiveId];
    if (!Array.isArray(links)) return 'unavailable';
    const link = missionConversationLinkDtoSchema.safeParse(
      links.find(candidate => candidate?.id === linkId)
    );
    if (!link.success || !isCodexLocalThreadUrl(link.data.url)) return 'unavailable';
    const settings = (await readApi(`/api/workspaces/${mission.workspaceId}/launch-settings`)) as {
      executionTargetId?: unknown;
    } | null;
    if (
      !isId(link.data.executionTargetId) ||
      settings?.executionTargetId !== link.data.executionTargetId ||
      !isTrustedSender()
    ) {
      return 'unavailable';
    }
    url = link.data.url;
  } catch {
    return 'unavailable';
  }

  try {
    await openExternal(url);
    return 'opened';
  } catch {
    return 'os-rejected';
  }
}
