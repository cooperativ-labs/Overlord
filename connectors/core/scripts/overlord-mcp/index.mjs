/**
 * Source entry for the local MCP shim. `yarn connectors:mcp-tools` bundles these modules, the
 * shared tool catalog and the Protocol binding interpreter into `../overlord-mcp.mjs`, the one
 * standalone file `ovld agent-setup` renders per adapter. Nothing here runs unbundled.
 */
import { HOOKS_MODE } from './config.mjs';
import { callOverlordTool } from './dispatch.mjs';
import { callHookTool } from './hooks.mjs';
import {
  handleStatusLineMethod,
  STATUS_LINE_ENABLED,
  STATUS_LINE_TOOL_NAME,
  STATUS_LINE_URI,
  statusLineTool
} from './status-line.mjs';
import { tools } from './tools.mjs';
import { listen, send } from './transport.mjs';

const PROTOCOL_VERSION = '2025-11-25';

async function handleMessage(message) {
  if (!message || typeof message !== 'object' || !('id' in message)) return;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: STATUS_LINE_ENABLED
          ? { tools: { listChanged: false }, resources: { listChanged: false } }
          : { tools: { listChanged: false } },
        serverInfo: {
          name: 'overlord-__OVERLORD_ADAPTER_KEY__',
          version: process.env.OVERLORD_CONNECTOR_VERSION
        }
      }
    });
    return;
  }
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      // Hook tools are answered on tools/call but never listed: the harness hook names them
      // directly, and the model must not see or call them.
      result: { tools: HOOKS_MODE ? [] : STATUS_LINE_ENABLED ? [...tools, statusLineTool] : tools }
    });
    return;
  }
  if (STATUS_LINE_ENABLED && typeof message.method === 'string') {
    if (message.method.startsWith('resources/')) {
      try {
        const result = await handleStatusLineMethod(message);
        if (result !== undefined) {
          send({ jsonrpc: '2.0', id: message.id, result });
          return;
        }
      } catch (error) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: typeof error?.code === 'number' ? error.code : -32603,
            message: error instanceof Error ? error.message : String(error)
          }
        });
        return;
      }
    }
    if (message.method === 'tools/call' && message.params?.name === STATUS_LINE_TOOL_NAME) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: `The Overlord status line is the resource ${STATUS_LINE_URI}. Select "Overlord mission" in /statusline to show it in the footer.`
            }
          ]
        }
      });
      return;
    }
  }
  if (message.method === 'tools/call') {
    const toolName = message.params?.name;
    const args = message.params?.arguments ?? {};
    try {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: HOOKS_MODE
          ? await callHookTool(toolName, args)
          : await callOverlordTool(toolName, args)
      });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: error instanceof Error ? error.message : String(error) }
      });
    }
    return;
  }
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  send({
    jsonrpc: '2.0',
    id: message.id,
    error: { code: -32601, message: `Method not found: ${message.method}` }
  });
}

listen(handleMessage);
