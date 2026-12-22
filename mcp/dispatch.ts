import { bindMcpProtocol } from '@overlord/contract/mcp-tools';

import { getActiveProfileId, getActiveTokenId, getActorWorkspaceUserId } from '../backend/db.ts';
import type { ProtocolRequestBody } from '../backend/protocol.ts';
import { runProtocolSubcommand } from '../backend/protocol.ts';

import {
  type McpClientSession,
  McpClientSessionStore,
  type McpUiSupport
} from './client-sessions.ts';
import { isRecord } from './records.ts';
import { renderHumanActionItems } from './render-action-items.ts';
import { stringArg } from './render-common.ts';
import {
  isRenderedToolResult,
  renderMissionCards,
  renderProjectMissions
} from './render-missions.ts';
import { renderObjectiveQueue } from './render-queue.ts';
import { compactRunQueueResponse } from './run-queue-detail.ts';
import { compactSearchResponse } from './search-detail.ts';
import { McpTaskError, McpTaskStore, MODEL_IMMEDIATE_RESPONSE_META_KEY } from './tasks.ts';
import {
  hostedMcpProtocolBindings,
  hostedMcpToolDefinitions,
  type ToolDefinition
} from './tool-catalog.ts';
import { hostedMcpWidgetResources, readHostedMcpWidget } from './widgets.ts';

const MCP_PROTOCOL_VERSION = '2025-11-25';

// Kept in this exact shape so scripts/sync-connector-versions.mjs can find and bump it.
const HOSTED_SERVER_IDENTITY = { serverInfo: { name: 'overlord', version: '0.3.130' } };

// MCP 2025-11-25 Implementation display metadata. Without `icons`, agent apps fall back to a
// favicon lookup on the server's domain, which can show a stale brand mark.
const HOSTED_SERVER_BRANDING = {
  title: 'Overlord',
  websiteUrl: 'https://www.ovld.ai',
  icons: [
    {
      src: 'https://app.ovld.ai/images/overlord-logo-transparent-256.png',
      mimeType: 'image/png',
      sizes: ['256x256']
    },
    {
      src: 'https://app.ovld.ai/images/apple-touch-icon.png',
      mimeType: 'image/png',
      sizes: ['180x180']
    }
  ]
};

// The request as received, before it is checked. The checked request and the response
// are described by contract/api/openapi.yaml (JsonRpcRequest, JsonRpcResponse in
// @overlord/contract); these local shapes stay looser because they type unchecked input.
type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
};

type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

type ToolCallResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

/**
 * What a handler knows about the client calling it. `ui` comes from the client's
 * `initialize` (`capabilities.extensions["io.modelcontextprotocol/ui"]`), read through the
 * `Mcp-Session-Id` the server issued then. A render tool omits its UI metadata when `ui`
 * is `unsupported`, so a text-only client gets text and structured content only.
 */
export type McpRequestContext = {
  ui: McpUiSupport;
  /** The session the request belongs to, or null when the client sent none we hold. */
  sessionId: string | null;
  /** Set by `initialize`: the session id the HTTP layer returns as `Mcp-Session-Id`. */
  issuedSessionId?: string;
  /**
   * The web app's public origin for this request (`webPublicBaseUrl`), used by render tools
   * for `Open in Overlord` links. Absent outside an HTTP request (tests).
   */
  webBaseUrl?: string | null;
};

const UNKNOWN_CLIENT: Readonly<McpRequestContext> = Object.freeze({
  ui: 'unknown',
  sessionId: null
});

type ToolHandler = (args: Record<string, unknown>, context: McpRequestContext) => Promise<unknown>;

type ToolEntry = ToolDefinition & {
  handler: ToolHandler;
};

function protocolBody(flags: Record<string, string | boolean>): ProtocolRequestBody {
  return { flags };
}

export function manageRunQueueProtocolCall(args: Record<string, unknown>): {
  subcommand: string;
  body: ProtocolRequestBody;
} {
  const action = stringArg(args, 'action');
  if (action === null) throw new Error('action is required');
  const projectRef = stringArg(args, 'projectId');
  const queue = stringArg(args, 'queue');
  const queueName = stringArg(args, 'name');

  if (action === 'create') {
    if (!projectRef) throw new Error("action 'create' requires projectId");
    if (!queueName) throw new Error("action 'create' requires name");
    return {
      subcommand: 'create-run-queue',
      body: protocolBody({ '--project-id': projectRef, '--name': queueName })
    };
  }

  if (action === 'update') {
    if (!queue) throw new Error("action 'update' requires queue");
    const paused = args.paused;
    if (paused !== undefined && typeof paused !== 'boolean') {
      throw new Error('paused must be a boolean');
    }
    if (!queueName && paused === undefined) {
      throw new Error("action 'update' requires name or paused");
    }
    return {
      subcommand: 'update-run-queue',
      body: protocolBody({
        '--queue': queue,
        ...(projectRef ? { '--project-id': projectRef } : {}),
        ...(queueName ? { '--name': queueName } : {}),
        ...(paused === true ? { '--pause': true } : {}),
        ...(paused === false ? { '--resume': true } : {})
      })
    };
  }

  if (action === 'delete') {
    if (!queue) throw new Error("action 'delete' requires queue");
    const moveEntriesTo = stringArg(args, 'moveEntriesTo');
    return {
      subcommand: 'delete-run-queue',
      body: protocolBody({
        '--queue': queue,
        ...(projectRef ? { '--project-id': projectRef } : {}),
        ...(moveEntriesTo ? { '--move-entries-to': moveEntriesTo } : {})
      })
    };
  }

  if (action === 'retry_entry') {
    const entry = stringArg(args, 'entry');
    const objectiveRef = stringArg(args, 'objectiveId');
    if (!entry && !objectiveRef) {
      throw new Error("action 'retry_entry' requires entry or objectiveId");
    }
    return {
      subcommand: 'retry-queue-entry',
      body: protocolBody({
        ...(entry ? { '--entry': entry } : {}),
        ...(objectiveRef ? { '--objective-id': objectiveRef } : {}),
        ...(projectRef ? { '--project-id': projectRef } : {})
      })
    };
  }

  if (action === 'reorder_queues') {
    if (!projectRef) throw new Error("action 'reorder_queues' requires projectId");
    if (
      !Array.isArray(args.orderedQueues) ||
      args.orderedQueues.length === 0 ||
      !args.orderedQueues.every(item => typeof item === 'string')
    ) {
      throw new Error("action 'reorder_queues' requires orderedQueues as an array of strings");
    }
    return {
      subcommand: 'reorder-project-run-queues',
      body: protocolBody({
        '--project-id': projectRef,
        '--ordered-queues-json': JSON.stringify(args.orderedQueues)
      })
    };
  }

  throw new Error(`Unsupported Run Queue action: ${action}`);
}

function jsonText(value: unknown): ToolCallResult {
  // Every tool declares an object outputSchema, and MCP clients validate the
  // result's `structuredContent` against it. A bare array or primitive (e.g. the
  // add-objectives handler returns `ObjectiveSummary[]`) fails client-side with
  // "structuredContent: Input should be a valid dictionary" even though the write
  // succeeded server-side. Wrap non-dictionary results so structuredContent is
  // always a dictionary; the text content mirrors it.
  const structured = isRecord(value) ? value : { results: value };
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(structured, null, 2)
      }
    ],
    structuredContent: structured
  };
}

export function toolErrorText(error: unknown): ToolCallResult {
  const message =
    error instanceof Error ? error.message : 'Overlord could not complete this tool call.';
  // A self-servicing error (for example mission_summary_conflict, whose details
  // carry the fresh summary baseline) keeps its code and details for the agent.
  const record = isRecord(error) ? error : {};
  const code = typeof record.code === 'string' ? record.code : null;
  const details = record.details;
  const text =
    code !== null && details !== undefined
      ? `${message}\n${JSON.stringify({ code, details }, null, 2)}`
      : message;
  return {
    content: [{ type: 'text', text }],
    isError: true
  };
}

/**
 * Ranked filters supplied alongside `reference` are forwarded so Protocol rejects the
 * combination instead of the MCP layer silently dropping them.
 */
const specialHandlers: Record<string, ToolHandler> = {
  overlord_render_mission_cards: (args, context) =>
    renderMissionCards(args, { webBaseUrl: context.webBaseUrl ?? null }, runProtocolSubcommand),
  overlord_render_project_missions: (args, context) =>
    renderProjectMissions(args, { webBaseUrl: context.webBaseUrl ?? null }, runProtocolSubcommand),
  overlord_render_human_action_items: (args, context) =>
    renderHumanActionItems(args, { webBaseUrl: context.webBaseUrl ?? null }, runProtocolSubcommand),
  overlord_render_queue: (args, context) =>
    renderObjectiveQueue(args, { webBaseUrl: context.webBaseUrl ?? null }, runProtocolSubcommand),
  overlord_manage_run_queue: args => {
    const { subcommand, body } = manageRunQueueProtocolCall(args);
    return runProtocolSubcommand(subcommand, body);
  }
};

function boundToolHandler(
  binding: NonNullable<ReturnType<typeof hostedMcpProtocolBindings.get>>
): ToolHandler {
  return async args => {
    const { subcommand, body, compact } = bindMcpProtocol(binding, args);
    const result = await runProtocolSubcommand(subcommand, body, 'mcp');
    if (compact === 'search') return compactSearchResponse(result);
    if (compact === 'run-queue') return compactRunQueueResponse(result);
    return result;
  };
}

const tools: ToolEntry[] = hostedMcpToolDefinitions.map(definition => {
  const binding = hostedMcpProtocolBindings.get(definition.name);
  const handler = binding ? boundToolHandler(binding) : specialHandlers[definition.name];
  if (!handler) throw new Error(`Missing MCP tool handler: ${definition.name}`);
  return { ...definition, handler };
});

const extraHandlers = Object.keys(specialHandlers).filter(
  name => hostedMcpProtocolBindings.get(name) !== null
);
if (extraHandlers.length > 0) {
  throw new Error(`MCP tool handlers without catalog entries: ${extraHandlers.join(', ')}`);
}

/** MCP Apps keys a tool definition carries (the standard `_meta.ui`). */
const UI_META_KEYS = ['ui'] as const;

/** A tool definition without its widget link, for a client that cannot mount widgets. */
export function withoutUiMeta(definition: ToolDefinition): ToolDefinition {
  if (!definition._meta) return definition;
  const meta = { ...definition._meta };
  for (const key of UI_META_KEYS) delete meta[key];
  const rest = { ...definition };
  delete rest._meta;
  return Object.keys(meta).length > 0 ? { ...rest, _meta: meta } : rest;
}

function toolDefinitions(context: McpRequestContext = UNKNOWN_CLIENT): ToolDefinition[] {
  const definitions = tools.map(({ handler: _handler, ...definition }) => definition);
  return context.ui === 'unsupported' ? definitions.map(withoutUiMeta) : definitions;
}

function success(id: JsonRpcId | undefined, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

export function failure(id: JsonRpcId | undefined, error: JsonRpcError): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error };
}

async function runTool(
  tool: ToolEntry,
  args: Record<string, unknown>,
  context: McpRequestContext
): Promise<ToolCallResult> {
  try {
    const value = await tool.handler(args, context);
    // Render tools answer with readable text and the widget's compact structured
    // content; every other tool mirrors its JSON result into the text.
    if (isRenderedToolResult(value)) {
      return {
        content: [{ type: 'text', text: value.text }],
        structuredContent: value.structuredContent
      };
    }
    return jsonText(value);
  } catch (error) {
    return toolErrorText(error);
  }
}

/**
 * Hosted task store (MCP 2025-11-25 tasks). It lives in this process: the backend runs one
 * replica, and every task-capable tool is replay-safe through `operationId` and readable with
 * `overlord_delivery_receipt`, so a task lost to a restart loses only its bookkeeping.
 */
let taskSettledListener: (() => void) | null = null;
const taskStore = new McpTaskStore({ onSettled: () => taskSettledListener?.() });

/**
 * Registers the callback run when a background task finishes (the backend nudges its poll loops,
 * as it does after a synchronous `/mcp` call).
 */
export function onHostedMcpTaskSettled(listener: (() => void) | null): void {
  taskSettledListener = listener;
}

/**
 * The authorization context a task is bound to: the authenticated profile and the credential
 * (USER_TOKEN id, or a browser session), or the workspace actor when no profile resolved. A task
 * is visible only to the same owner.
 */
function taskOwner(): string {
  const profileId = getActiveProfileId();
  return JSON.stringify([
    profileId,
    getActiveTokenId(),
    profileId === null ? getActorWorkspaceUserId() : null
  ]);
}

function immediateTaskResponse(toolName: string, taskId: string): string {
  return `Overlord started ${toolName} in the background as task ${taskId}. Its result arrives when the task finishes. If the task is lost, read the outcome with overlord_delivery_receipt using the operationId you sent.`;
}

async function callTool(
  params: unknown,
  context: McpRequestContext
): Promise<Record<string, unknown>> {
  if (!isRecord(params) || !isRecord(params.arguments)) {
    throw new Error('tools/call requires params.name and params.arguments');
  }
  const name = typeof params.name === 'string' ? params.name : '';
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Unknown MCP tool: ${name}`);
  const args = params.arguments;
  const taskSupport = tool.execution?.taskSupport ?? 'forbidden';

  if (params.task === undefined) {
    if (taskSupport === 'required') {
      throw new McpTaskError(-32601, `Tool ${name} must be called as a task`);
    }
    return runTool(tool, args, context);
  }
  if (taskSupport === 'forbidden') {
    throw new McpTaskError(-32601, `Tool ${name} does not support task-augmented execution`);
  }
  const ttl = taskStore.grantedTtl(params.task)!;
  const task = taskStore.create(taskOwner(), ttl, () => runTool(tool, args, context));
  return {
    task,
    _meta: { [MODEL_IMMEDIATE_RESPONSE_META_KEY]: immediateTaskResponse(name, task.taskId) }
  };
}

function taskIdParam(params: unknown): unknown {
  return isRecord(params) ? params.taskId : undefined;
}

function readResource(params: unknown): Record<string, unknown> {
  if (!isRecord(params) || typeof params.uri !== 'string') {
    throw new Error('resources/read requires params.uri');
  }
  const resource = readHostedMcpWidget(params.uri);
  if (!resource) throw new Error(`Unknown MCP resource: ${params.uri}`);
  return {
    contents: [
      {
        uri: resource.uri,
        name: resource.name,
        mimeType: resource.mimeType,
        text: resource.text,
        _meta: resource._meta
      }
    ]
  };
}

/**
 * Client sessions (Streamable HTTP `Mcp-Session-Id`). The server issues one on `initialize` to
 * remember the client's UI capability between requests. Like the task store it lives in this
 * process; a lost session reads as `unknown`, which keeps the UI metadata.
 */
const clientSessions = new McpClientSessionStore();

/**
 * The request context for a caller's `Mcp-Session-Id`, bound to the same owner as tasks so one
 * caller cannot read another's session.
 */
export function mcpRequestContext(sessionId: string | null | undefined): McpRequestContext {
  const session: McpClientSession | null = clientSessions.get(sessionId, taskOwner());
  // Always a fresh object: `initialize` records the session it issues on the context.
  return session ? { ui: session.ui, sessionId: session.id } : { ...UNKNOWN_CLIENT };
}

/**
 * Answers one JSON-RPC message from an authenticated `/mcp` caller. Exported for tests; the HTTP
 * route calls it through `handleMcpPost`, which supplies the context for the caller's
 * `Mcp-Session-Id`.
 */
export async function dispatchMcpRequest(
  request: JsonRpcRequest,
  context: McpRequestContext = { ...UNKNOWN_CLIENT }
): Promise<Record<string, unknown> | null> {
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return failure(request.id, { code: -32600, message: 'Invalid JSON-RPC request' });
  }

  try {
    switch (request.method) {
      case 'initialize': {
        const session = clientSessions.create(taskOwner(), request.params);
        context.issuedSessionId = session.id;
        context.sessionId = session.id;
        context.ui = session.ui;
        return success(request.id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { ...HOSTED_SERVER_IDENTITY.serverInfo, ...HOSTED_SERVER_BRANDING },
          instructions:
            'Overlord manages explicit user-authorized work. Resolve project identity before creating work, use read tools before writes, and call session lifecycle tools only when the user explicitly asks to begin, update, or deliver mission work.',
          capabilities: {
            tools: {},
            resources: {},
            // Task-augmented tools/call (MCP 2025-11-25). No `cancel`: a delivery cannot be
            // withdrawn once its handler runs, so the server never claims to stop one.
            tasks: { list: {}, requests: { tools: { call: {} } } }
          }
        });
      }
      case 'notifications/initialized':
        return null;
      case 'ping':
        return success(request.id, {});
      case 'tools/list':
        return success(request.id, { tools: toolDefinitions(context) });
      case 'tools/call':
        return success(request.id, await callTool(request.params, context));
      case 'tasks/get':
        return success(request.id, taskStore.get(taskOwner(), taskIdParam(request.params)));
      case 'tasks/result':
        return success(
          request.id,
          await taskStore.result(taskOwner(), taskIdParam(request.params))
        );
      case 'tasks/list':
        return success(
          request.id,
          taskStore.list(taskOwner(), isRecord(request.params) ? request.params.cursor : undefined)
        );
      case 'resources/list':
        // A client without the UI extension cannot mount these, so it is not offered them.
        return success(request.id, {
          resources: context.ui === 'unsupported' ? [] : hostedMcpWidgetResources
        });
      case 'resources/read':
        return success(request.id, readResource(request.params));
      default:
        return failure(request.id, {
          code: -32601,
          message: `Method not found: ${request.method}`
        });
    }
  } catch (err) {
    if (err instanceof McpTaskError) {
      return failure(request.id, { code: err.code, message: err.message });
    }
    return failure(request.id, {
      code: -32000,
      message: err instanceof Error ? err.message : 'MCP tool failed'
    });
  }
}
