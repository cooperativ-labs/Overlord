import { type McpToolDefinition, overlordMcpToolCatalog } from '@overlord/contract/mcp-tools';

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

function widget(uri: string): Record<string, unknown> {
  return { ui: { resourceUri: uri } };
}

const catalog = overlordMcpToolCatalog({ defaultAgent: HOSTED_MCP_DEFAULT_AGENT });

export const hostedMcpProtocolBindings = new Map(
  catalog.map(({ name, protocol }) => [name, protocol])
);

export const hostedMcpToolDefinitions: ToolDefinition[] = catalog.map(
  ({ protocol: _protocol, ...tool }) => {
    const uri = HOSTED_TOOL_WIDGETS[tool.name];
    return {
      ...tool,
      ...(uri ? { _meta: widget(uri) } : {}),
      ...(HOSTED_TASK_TOOLS.has(tool.name)
        ? { execution: { taskSupport: 'optional' as const } }
        : {})
    };
  }
);
