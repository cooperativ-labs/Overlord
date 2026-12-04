/** The exact private desktop route verified against Codex's Copy chat deep link. */
const CODEX_LOCAL_THREAD_URL =
  /^codex:\/\/threads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Check the raw spelling before handing the URL to a parser or system handler. */
export function isCodexLocalThreadUrl(url: unknown): url is string {
  return typeof url === 'string' && url.length === 52 && CODEX_LOCAL_THREAD_URL.test(url);
}

export type OpenCodexConversationRequest = {
  missionId: string;
  objectiveId: string;
  linkId: string;
};

export type OpenCodexConversationResult = 'opened' | 'unavailable' | 'os-rejected';
