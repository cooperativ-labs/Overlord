import type { NextFunction, Request, Response } from 'express';

import { webPublicBaseUrl } from '../backend/public-url.ts';

import { dispatchMcpRequest, failure, mcpRequestContext } from './dispatch.ts';
import { isRecord } from './records.ts';

export {
  dispatchMcpRequest,
  type McpRequestContext,
  mcpRequestContext,
  onHostedMcpTaskSettled,
  toolErrorText,
  withoutUiMeta
} from './dispatch.ts';

export async function handleMcpPost(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const body: unknown = req.body;
    if (Array.isArray(body)) {
      res.status(400).json(failure(null, { code: -32600, message: 'Invalid JSON-RPC request' }));
      return;
    }
    const context = mcpRequestContext(req.get('mcp-session-id'));
    context.webBaseUrl = webPublicBaseUrl(req);
    const response = await dispatchMcpRequest(isRecord(body) ? body : {}, context);
    if (context.issuedSessionId) res.setHeader('Mcp-Session-Id', context.issuedSessionId);
    res.json(response ?? { jsonrpc: '2.0', result: null });
  } catch (err) {
    next(err);
  }
}
