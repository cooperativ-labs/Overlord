import { type McpToolDefinition, overlordMcpToolDefinitions } from '@overlord/contract/mcp-tools';

export type McpTaskSupport = 'forbidden' | 'optional' | 'required';

export type ToolDefinition = McpToolDefinition & {
  _meta?: Record<string, unknown>;
  /** MCP 2025-11-25 tool-level task negotiation; absent means `forbidden`. */
  execution?: { taskSupport: McpTaskSupport };
};

/** Agent identifier recorded when a hosted MCP caller attaches without naming one. */
export const HOSTED_MCP_DEFAULT_AGENT = 'hosted-mcp';

/**
 * MCP Apps widget each hosted tool renders with; the local shim has no widgets. Mission data
 * is drawn only by the read-only render tools (ADR 0130): the search and context data tools
 * mount nothing, so a background lookup by the model never opens a widget.
 */
export const HOSTED_TOOL_WIDGETS: Readonly<Record<string, string>> = {
  overlord_resolve_project: 'ui://overlord/project-selector.html',
  overlord_render_mission_cards: 'ui://overlord/mission-cards.html',
  overlord_render_project_missions: 'ui://overlord/project-missions.html',
  overlord_render_human_action_items: 'ui://overlord/action-items.html',
  overlord_render_queue: 'ui://overlord/objective-queue.html',
  overlord_deliver_session: 'ui://overlord/file-changes.html',
  overlord_record_work: 'ui://overlord/file-changes.html'
};

/**
 * Hosted tools a task-capable client may run in the background (MCP 2025-11-25 tasks). Only the
 * slow finalization writes: `overlord_deliver_session` seals the report and summarizes the
 * delivery, `overlord_record_work` also creates the mission and runs the Gemini summarizer. Both
 * are replay-safe through a caller-retained `operationId`. Reads stay synchronous because the
 * model needs their answer before it can continue. The local connector shim offers no tasks.
 */
export const HOSTED_TASK_TOOLS: ReadonlySet<string> = new Set([
  'overlord_deliver_session',
  'overlord_record_work'
]);

/**
 * Which tool set a hosted MCP caller gets (ADR 0140). `agent` is every hosted tool. `chat` is
 * the conversational surface for a chat assistant that is not an attached coding agent: it
 * has no agent session to post on the announcement board, record work or publish delivery
 * summaries with, and bulk deletes stay out of it.
 */
export type HostedMcpAudience = 'agent' | 'chat';

/** OAuth redirect origin of ChatGPT connectors; a token approved for it gets the chat tools. */
export const CHATGPT_OAUTH_REDIRECT_ORIGIN = 'https://chatgpt.com';

/**
 * The chat tool set (ADR 0140): the tools `tools/list` offers to, and `tools/call` accepts
 * from, a `chat` caller. It includes every tool a widget calls, since a widget reaches the
 * server through the same client. `mcp/docs/chatgpt-app-publication.md` lists exactly these.
 */
export const HOSTED_CHAT_TOOLS: ReadonlySet<string> = new Set([
  'overlord_resolve_project',
  'overlord_list_project_statuses',
  'overlord_search_missions',
  'overlord_load_mission_context',
  'overlord_render_mission_cards',
  'overlord_render_project_missions',
  'overlord_render_human_action_items',
  'overlord_render_queue',
  'overlord_resolve_items',
  'overlord_restore_items',
  'overlord_answer_request',
  'overlord_launch_objective',
  'overlord_reorder_run_queue',
  'overlord_queue_objective',
  'overlord_create_mission',
  'overlord_add_objectives',
  'overlord_update_objective',
  'overlord_attach_session',
  'overlord_update_session',
  'overlord_deliver_session'
]);

/** The audience for a caller whose token recorded `oauthRedirectOrigin` (null: none). */
export function hostedMcpAudienceForOrigin(oauthRedirectOrigin: string | null): HostedMcpAudience {
  return oauthRedirectOrigin === CHATGPT_OAUTH_REDIRECT_ORIGIN ? 'chat' : 'agent';
}

function widget(uri: string): Record<string, unknown> {
  return { ui: { resourceUri: uri } };
}

export const hostedMcpToolDefinitions: ToolDefinition[] = overlordMcpToolDefinitions({
  defaultAgent: HOSTED_MCP_DEFAULT_AGENT
}).map(tool => {
  const uri = HOSTED_TOOL_WIDGETS[tool.name];
  return {
    ...tool,
    ...(uri ? { _meta: widget(uri) } : {}),
    ...(HOSTED_TASK_TOOLS.has(tool.name) ? { execution: { taskSupport: 'optional' as const } } : {})
  };
});
