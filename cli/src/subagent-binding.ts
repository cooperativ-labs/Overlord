import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { resolveGlobalDataDir } from './config.js';
import { readBoundedUtf8File, writeOwnerOnlyFileAtomically } from './local-file-storage.js';
import { asRecordOrNull } from './records.js';

/**
 * Inline subagent binding (ADR 0193): which inline execution request a Claude subagent attached
 * to, so its SubagentStop can remind it once to deliver.
 *
 * Hooks inside a subagent carry the parent's `session_id` plus the subagent's own `agent_id`
 * (fixtures/subagent-identity.json). A subagent's Bash environment carries no agent id
 * (fixtures/subagent-stop-mcp-tool.json), so attach itself cannot write this binding; the
 * PostToolUse hook after a successful attach does. The binding is keyed by agent, native session
 * and agent id, so another session with the same agent id never matches.
 *
 * The binding holds the protocol session key the attach returned, in an owner-only file like the
 * session-key cache. It is never consulted by the parent's own hooks.
 */

const BINDING_DIR = 'hook-subagent-bindings';
const REMINDER_DIR = 'hook-subagent-reminders';
const RECEIPT_DIR = 'inline-attach-receipts';
const MAX_FILE_BYTES = 4096;
const EXECUTION_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export type SubagentBinding = {
  executionRequestId: string;
  missionId: string;
  objectiveId: string | null;
  sessionKey: string;
};

function digest(material: string): string {
  return createHash('sha256').update(material).digest('hex');
}

/** `<global data dir>/hook-subagent-bindings/<sha256(agent \0 native session \0 agent id)>`. */
export function subagentBindingPath({
  agent,
  nativeSessionId,
  agentId,
  dataDir = resolveGlobalDataDir()
}: {
  agent: string;
  nativeSessionId: string;
  agentId: string;
  dataDir?: string;
}): string {
  return path.join(
    dataDir,
    BINDING_DIR,
    digest(`${agent.toLowerCase()}\0${nativeSessionId}\0${agentId}`)
  );
}

function parseBinding(contents: string | null): SubagentBinding | null {
  if (!contents) return null;
  try {
    const raw = asRecordOrNull(JSON.parse(contents));
    if (!raw) return null;
    const { executionRequestId, missionId, objectiveId, sessionKey } = raw;
    if (
      typeof executionRequestId !== 'string' ||
      !EXECUTION_REQUEST_ID.test(executionRequestId) ||
      typeof missionId !== 'string' ||
      !missionId.trim() ||
      typeof sessionKey !== 'string' ||
      !sessionKey.trim()
    ) {
      return null;
    }
    return {
      executionRequestId,
      missionId: missionId.trim(),
      objectiveId:
        typeof objectiveId === 'string' && objectiveId.trim() ? objectiveId.trim() : null,
      sessionKey: sessionKey.trim()
    };
  } catch {
    return null;
  }
}

export function writeSubagentBinding(
  key: { agent: string; nativeSessionId: string; agentId: string },
  binding: SubagentBinding
): boolean {
  try {
    writeOwnerOnlyFileAtomically(subagentBindingPath(key), JSON.stringify(binding));
    return true;
  } catch {
    return false;
  }
}

export function readSubagentBinding(key: {
  agent: string;
  nativeSessionId: string;
  agentId: string;
}): SubagentBinding | null {
  try {
    const filePath = subagentBindingPath(key);
    if (!existsSync(filePath)) return null;
    return parseBinding(readBoundedUtf8File(filePath, MAX_FILE_BYTES));
  } catch {
    return null;
  }
}

/** Removed once the bound request reads as delivered; a stale file only costs one read. */
export function removeSubagentBinding(key: {
  agent: string;
  nativeSessionId: string;
  agentId: string;
}): void {
  try {
    rmSync(subagentBindingPath(key), { force: true });
  } catch {
    // Cleanup only.
  }
}

function reminderPath(
  key: { agent: string; nativeSessionId: string; agentId: string },
  executionRequestId: string
): string {
  return path.join(
    resolveGlobalDataDir(),
    REMINDER_DIR,
    digest(
      `${key.agent.toLowerCase()}\0${key.nativeSessionId}\0${key.agentId}\0${executionRequestId}`
    )
  );
}

/** The SubagentStop reminder is shown at most once per session, agent and request. */
export function hasSubagentReminder(
  key: { agent: string; nativeSessionId: string; agentId: string },
  executionRequestId: string
): boolean {
  return existsSync(reminderPath(key, executionRequestId));
}

export function markSubagentReminder(
  key: { agent: string; nativeSessionId: string; agentId: string },
  executionRequestId: string
): boolean {
  try {
    writeOwnerOnlyFileAtomically(reminderPath(key, executionRequestId), new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

function receiptPath(executionRequestId: string): string {
  return path.join(resolveGlobalDataDir(), RECEIPT_DIR, digest(executionRequestId));
}

/**
 * Written by `ovld protocol attach --execution-request-id <id>` after a successful attach, so the
 * PostToolUse binding for a Bash attach reads the session key the server returned, not a parse of
 * the command's (possibly truncated) output.
 */
export function writeInlineAttachReceipt(binding: SubagentBinding): void {
  if (!EXECUTION_REQUEST_ID.test(binding.executionRequestId)) return;
  try {
    writeOwnerOnlyFileAtomically(receiptPath(binding.executionRequestId), JSON.stringify(binding));
  } catch {
    // Best-effort: without it a Bash attach in a subagent is simply not reminded.
  }
}

export function readInlineAttachReceipt(executionRequestId: string): SubagentBinding | null {
  if (!EXECUTION_REQUEST_ID.test(executionRequestId)) return null;
  try {
    const filePath = receiptPath(executionRequestId);
    if (!existsSync(filePath)) return null;
    const binding = parseBinding(readBoundedUtf8File(filePath, MAX_FILE_BYTES));
    return binding?.executionRequestId === executionRequestId ? binding : null;
  } catch {
    return null;
  }
}

/** `ovld protocol attach ... --execution-request-id <id>` (also `=<id>`), as a Bash command. */
const BASH_INLINE_ATTACH =
  /\bprotocol\s+attach\b[^\n;&|]*?--execution-request-id(?:\s+|=)['"]?([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})/;
/** The MCP attach tool under any server name (plugin, hosted connector, local). */
const MCP_ATTACH_TOOL = /^mcp__.+__overlord_attach_session$/;

export function isMcpAttachTool(toolName: unknown): boolean {
  return typeof toolName === 'string' && MCP_ATTACH_TOOL.test(toolName);
}

/** The inline request id a Bash command attaches to, or null. */
export function bashInlineAttachRequest(command: unknown): string | null {
  if (typeof command !== 'string' || command.length > 16_384) return null;
  return BASH_INLINE_ATTACH.exec(command)?.[1] ?? null;
}

/**
 * The attach result inside an MCP tool response. Claude templates `tool_response` as the MCP
 * content array (`[{type: "text", text: "<json>"}]`); an object with `content`, or the result
 * object itself, is accepted too.
 */
function mcpAttachResult(response: unknown): Record<string, unknown> | null {
  let value = response;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  const record = asRecordOrNull(value);
  if (record && (record.sessionKey !== undefined || record.session !== undefined)) return record;
  const content = Array.isArray(value)
    ? value
    : Array.isArray(record?.content)
      ? record.content
      : [];
  for (const block of content) {
    const text = asRecordOrNull(block)?.text;
    if (typeof text !== 'string') continue;
    try {
      const parsed = asRecordOrNull(JSON.parse(text));
      if (parsed) return parsed;
    } catch {
      // Not the JSON result block.
    }
  }
  return null;
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The binding an MCP attach call confirms: the response names the same execution request the
 * call asked for, plus a session key and mission. Anything else binds nothing.
 */
export function bindingFromMcpAttach(
  toolInput: unknown,
  toolResponse: unknown
): SubagentBinding | null {
  const requested = stringField(asRecordOrNull(toolInput)?.executionRequestId);
  if (!requested || !EXECUTION_REQUEST_ID.test(requested)) return null;
  const result = mcpAttachResult(toolResponse);
  if (!result) return null;
  const confirmed = stringField(asRecordOrNull(result.coordination)?.executionRequestId);
  if (confirmed !== requested) return null;
  const session = asRecordOrNull(result.session);
  const sessionKey = stringField(session?.sessionKey) ?? stringField(result.sessionKey);
  const mission = asRecordOrNull(result.mission);
  const missionId = stringField(mission?.displayId) ?? stringField(mission?.id);
  if (!sessionKey || !missionId) return null;
  const objective = asRecordOrNull(result.objective);
  return {
    executionRequestId: requested,
    missionId,
    objectiveId: stringField(objective?.displayId) ?? stringField(objective?.id),
    sessionKey
  };
}
