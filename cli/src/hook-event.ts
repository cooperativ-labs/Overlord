import {
  type CodecEventRule,
  type CodecSpec,
  findCodecRule,
  readPath,
  resolveNativeEventName,
  resolveNativeSessionId
} from '@overlord/core/service/agent-session/pure/codec';
import { isOverlordInboxAlert } from '@overlord/core/service/inbox-alert';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';

import { findAgentSessionCodec } from './agent-session/codec-registry.generated.js';
import { parseNativePayload } from './agent-session/event.js';
import type { BackendClient } from './backend-client.js';
import {
  hasStopReminder,
  isRepeatedHookPrompt,
  markStopReminder,
  nextHookTurnIndex,
  recordHookPrompt,
  resolveHookBinding
} from './hook-binding.js';
import { writeNativeSessionId } from './native-session.js';
import { asRecord, asRecordOrNull } from './records.js';
import {
  bashInlineAttachRequest,
  bindingFromMcpAttach,
  hasSubagentReminder,
  isMcpAttachTool,
  markSubagentReminder,
  readInlineAttachReceipt,
  readSubagentBinding,
  removeSubagentBinding,
  type SubagentBinding,
  writeSubagentBinding
} from './subagent-binding.js';

/**
 * `ovld protocol hook-event --agent <key> --payload-file -` — the native hook entry point.
 *
 * This is the one implementation of the mission-lifecycle hooks. The CLI fallback calls it
 * directly, and the Claude `mcp_tool` hooks reach it because the plugin's local hooks server
 * spawns this same command with the same native payload on stdin. The hooks server adds no logic
 * of its own, so the two paths cannot drift.
 *
 * The result always carries `hookOutput`: the exact JSON object the harness hook must answer
 * with. It is `{}` unless there is something to say. A hook path never fails the harness, so
 * every outcome (unbound, nothing to do, backend error) is a result with `hookOutput: {}`, never
 * an exception.
 */

export const NATIVE_HOOK_TYPES = [
  'UserPromptSubmit',
  'Stop',
  'Interrupt',
  'PostToolUse',
  'SubagentStop'
] as const;

/** Harnesses whose native `Interrupt` event Overlord records (Claude Code 2.1.335+, ADR 0192). */
const INTERRUPT_AGENTS: ReadonlySet<string> = new Set(['claude']);
/**
 * Harnesses whose subagents Overlord reminds to deliver an inline request (ADR 0193): a
 * PostToolUse after a subagent's attach binds it, and its SubagentStop is answered once.
 */
const SUBAGENT_REMINDER_AGENTS: ReadonlySet<string> = new Set(['claude']);
export type NativeHookType = (typeof NATIVE_HOOK_TYPES)[number];

export type NativeHookEventResult = {
  hookType: string | null;
  recorded: boolean;
  skipped?:
    | 'no_codec'
    | 'no_payload'
    | 'event_mismatch'
    | 'unsupported_event'
    | 'unbound'
    | 'empty_prompt'
    | 'initial_prompt'
    | 'repeated_prompt'
    | 'harness_notification'
    | 'stop_hook_active'
    | 'background_tasks_running'
    | 'no_session_key'
    | 'already_reminded'
    | 'backend_error'
    | 'not_subagent'
    | 'not_attach'
    | 'attach_unconfirmed'
    | 'delivered';
  eventId?: string | null;
  objectiveId?: string | null;
  sessionId?: string | null;
  deliveryStatus?: { needed: boolean; reason: string | null };
  interruption?: { by: string; source: string | null; reason: string | null; via: string | null };
  coordinatorNotified?: boolean;
  subagentBinding?: { executionRequestId: string; objectiveId: string | null };
  hookOutput: Record<string, unknown>;
};

/**
 * Whether a Claude Stop payload reports subagents still running in the background.
 *
 * Claude Code fires the main `Stop` while background subagents are still working, then wakes the
 * main agent with a task notification when they finish, which ends in another `Stop`
 * (fixtures/subagent-stop-background.json). That later Stop is the real end of the work.
 * `background_tasks` is an array in the native payload and a JSON string when templated into an
 * `mcp_tool` hook input; both are accepted.
 */
function hasRunningBackgroundTasks(payload: unknown): boolean {
  let tasks = asRecordOrNull(payload)?.background_tasks;
  if (typeof tasks === 'string') {
    try {
      tasks = JSON.parse(tasks) as unknown;
    } catch {
      return false;
    }
  }
  if (!Array.isArray(tasks)) return false;
  return tasks.some(task => asRecordOrNull(task)?.status === 'running');
}

function isNativeHookType(value: string | null): value is NativeHookType {
  return value !== null && (NATIVE_HOOK_TYPES as readonly string[]).includes(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Prompts the harness writes itself and submits through UserPromptSubmit. They are not a user's
 * follow-up and are never recorded as one. Claude Code wakes the main agent with a
 * `<task-notification>` prompt when a background subagent finishes
 * (fixtures/subagent-stop-background.json).
 */
const HARNESS_NOTIFICATION_PROMPT_PREFIXES: Record<string, readonly string[]> = {
  claude: ['<task-notification>']
};

/**
 * Harnesses that Overlord wakes with an inbox alert: Claude (cloud and Latch) and Codex (Latch).
 * An alert reaches UserPromptSubmit as a bare prompt with no field naming its sender, so it is
 * recognized by its whole text, built and matched by one definition (ADR 0191).
 */
const INBOX_ALERT_AGENTS: ReadonlySet<string> = new Set(['claude', 'codex']);

export function isHarnessNotificationPrompt(agent: string, prompt: string): boolean {
  const key = agent.trim().toLowerCase();
  const prefixes = HARNESS_NOTIFICATION_PROMPT_PREFIXES[key] ?? [];
  const text = prompt.trimStart();
  if (prefixes.some(prefix => text.startsWith(prefix))) return true;
  return INBOX_ALERT_AGENTS.has(key) && isOverlordInboxAlert(prompt);
}

/** Claude sends a boolean. A templated `mcp_tool` input arrives as the string "true". */
function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

function isFalse(value: unknown): boolean {
  return value === false || value === 'false';
}

/**
 * The canonical hook type a native event stands for.
 *
 * The protocol has two lifecycle hook types. Claude and Codex name them natively; Antigravity has
 * no per-submission prompt event, and carries the submitted prompt as `lastUserInput` on
 * `PreInvocation`. The codec maps prompt events. Cursor's native `stop` spelling maps to the
 * lifecycle-only Stop event, which has no observation rule in the codec.
 */
function canonicalHookType(codec: CodecSpec, nativeEvent: string | null): NativeHookType | null {
  if (isNativeHookType(nativeEvent)) return nativeEvent;
  if (codec.adapter === 'cursor' && nativeEvent === 'stop') return 'Stop';
  const rule = findCodecRule(codec, nativeEvent);
  return rule?.kind === 'prompt.submitted' ? 'UserPromptSubmit' : null;
}

/** The codec rule that names the prompt: the native event's own, else the codec's prompt rule. */
function promptRule(codec: CodecSpec, nativeEvent: string | null): CodecEventRule | null {
  const own = findCodecRule(codec, nativeEvent);
  if (own?.promptPath) return own;
  return (
    findCodecRule(codec, 'UserPromptSubmit') ??
    codec.events.find(rule => rule.kind === 'prompt.submitted' && rule.promptPath) ??
    null
  );
}

/**
 * Whether the prompt event fires once per model invocation rather than once per submission.
 *
 * Antigravity's `PreInvocation` repeats the same `lastUserInput` before every model call of a
 * turn, so the hook records a prompt only when it differs from the last one recorded for the
 * conversation. A native `UserPromptSubmit` is one submission per call and is never collapsed.
 */
function isPerInvocationPromptEvent(rule: CodecEventRule | null): boolean {
  return rule?.native === 'PreInvocation';
}

/**
 * The working directory a native payload names, when it names an existing absolute directory.
 *
 * A harness may run hook commands from somewhere other than the session's project — Antigravity
 * runs plugin hooks with the plugin folder as their working directory — and the session-key cache
 * is keyed by the project directory. The codec's `projectRootPaths` say where the payload names
 * it. The value only locates the cache entry; the launch environment or the native-session
 * index still decides the binding.
 */
function payloadWorkingDirectory(codec: CodecSpec, payload: unknown): string | null {
  for (const rootPath of codec.projectRootPaths ?? []) {
    const value = readPath(payload, rootPath);
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4_096) continue;
    try {
      if (statSync(value).isDirectory()) return path.resolve(value);
    } catch {
      // Not a directory on this machine; try the next declared path.
    }
  }
  return null;
}

/**
 * The exact Stop answer that continues the agent with `reason`.
 *
 * Claude and Codex continue on `decision: "block"`. Antigravity's Stop hook continues on
 * `decision: "continue"` and injects `reason` as a system message; any other decision lets the
 * stop happen, so Claude's spelling would be a silent no-op there.
 */
const STOP_CONTINUE_DECISION: Readonly<Record<string, string>> = Object.freeze({
  antigravity: 'continue'
});

export function stopContinueOutput(agent: string, reason: string): Record<string, unknown> {
  if (agent === 'cursor') {
    return {
      followup_message: `${reason} Complete the required verification and deliver the attached mission now.`
    };
  }
  return { decision: STOP_CONTINUE_DECISION[agent] ?? 'block', reason };
}

function promptDigest(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex');
}

export async function runNativeHookEvent({
  backend,
  agent,
  hookTypeFlag,
  payloadRaw,
  workingDirectory,
  missionId,
  objectiveId,
  env = process.env
}: {
  backend: Pick<BackendClient, 'post'>;
  agent: string;
  hookTypeFlag: string | null;
  payloadRaw: string | null;
  workingDirectory: string;
  missionId?: string | null;
  objectiveId?: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<NativeHookEventResult> {
  const normalizedAgent = agent.trim().toLowerCase();
  const skip = (
    skipped: NonNullable<NativeHookEventResult['skipped']>,
    hookType: string | null = hookTypeFlag
  ): NativeHookEventResult => ({ hookType, recorded: false, skipped, hookOutput: {} });

  const codec = findAgentSessionCodec(normalizedAgent);
  if (!codec) return skip('no_codec');
  const payload = parseNativePayload(payloadRaw);
  if (!asRecordOrNull(payload)) return skip('no_payload');

  const nativeEvent = resolveNativeEventName(codec, payload);
  const nativeHookType = canonicalHookType(codec, nativeEvent);
  if (hookTypeFlag && nativeEvent && hookTypeFlag !== nativeEvent) {
    if (hookTypeFlag !== nativeHookType) return skip('event_mismatch');
  }
  const hookType = hookTypeFlag ?? nativeHookType ?? nativeEvent;
  if (!isNativeHookType(hookType)) return skip('unsupported_event', hookType);
  if (hookType === 'Interrupt' && !INTERRUPT_AGENTS.has(normalizedAgent)) {
    return skip('unsupported_event', hookType);
  }
  if (hookType === 'PostToolUse' || hookType === 'SubagentStop') {
    // Subagent hooks never use the launch binding or the native-session index: those name the
    // parent's objective. Only the subagent's own inline attach binds it (ADR 0193).
    if (!SUBAGENT_REMINDER_AGENTS.has(normalizedAgent)) return skip('unsupported_event', hookType);
    return hookType === 'PostToolUse'
      ? bindInlineSubagent(normalizedAgent, payload)
      : remindInlineSubagent(backend, normalizedAgent, payload);
  }

  const nativeSessionId =
    resolveNativeSessionId(codec, payload) ??
    (normalizedAgent === 'codex'
      ? env.CODEX_SESSION_ID?.trim() || env.CODEX_THREAD_ID?.trim() || null
      : null);
  // Scope gate: everything above is a bounded parse of the payload already in hand. Nothing
  // below runs for a session Overlord did not launch or attach.
  const binding = resolveHookBinding({
    agent: normalizedAgent,
    nativeSessionId,
    workingDirectory: payloadWorkingDirectory(codec, payload) ?? workingDirectory,
    missionId,
    objectiveId,
    env
  });
  if (!binding) return skip('unbound', hookType);

  const post = async (
    flags: Record<string, string>,
    fileInputs: Record<string, string> = {}
  ): Promise<Record<string, unknown> | null> => {
    try {
      return asRecord(
        await backend.post<unknown>({
          path: '/api/protocol/hook-event',
          body: {
            args: [],
            positional: [],
            flags: {
              '--hook-type': hookType,
              '--mission-id': binding.missionId,
              ...(binding.sessionKey ? { '--session-key': binding.sessionKey } : {}),
              ...(nativeSessionId ? { '--external-session-id': nativeSessionId } : {}),
              ...flags
            },
            fileInputs,
            externalSessionId: nativeSessionId ?? undefined
          }
        })
      );
    } catch {
      return null;
    }
  };

  if (hookType === 'UserPromptSubmit') {
    const rule = promptRule(codec, nativeEvent);
    const prompt =
      stringOrNull(readPath(payload, rule?.promptPath ?? 'prompt'))?.trim() ||
      (normalizedAgent === 'cursor' ? stringOrNull(readPath(payload, 'message'))?.trim() : '') ||
      '';
    if (
      nativeSessionId &&
      binding.source === 'env' &&
      (normalizedAgent === 'codex' || (normalizedAgent === 'cursor' && prompt))
    ) {
      try {
        writeNativeSessionId({
          agent: normalizedAgent,
          missionId: binding.missionId,
          objectiveId: binding.objectiveId,
          workingDirectory: binding.workingDirectory,
          externalSessionId: nativeSessionId
        });
      } catch {
        // Correlation is best-effort. The native id is still available for this request.
      }
    }
    const codexTurn = normalizedAgent === 'codex' ? readPath(payload, 'turn_number') : undefined;
    const codexTurnNumber =
      typeof codexTurn === 'number' && Number.isSafeInteger(codexTurn)
        ? String(codexTurn)
        : typeof codexTurn === 'string' && /^\d+$/.test(codexTurn)
          ? codexTurn
          : null;
    const nativeTurnId = stringOrNull(readPath(payload, rule?.turnIdPath))?.trim();
    if (
      normalizedAgent === 'codex' &&
      (codexTurnNumber === '0' || (!codexTurnNumber && !nativeTurnId))
    ) {
      return skip('initial_prompt', hookType);
    }
    if (!prompt) return skip('empty_prompt', hookType);
    if (isHarnessNotificationPrompt(normalizedAgent, prompt)) {
      return skip('harness_notification', hookType);
    }
    const perInvocation = isPerInvocationPromptEvent(rule);
    const digest = promptDigest(prompt);
    if (perInvocation && nativeSessionId) {
      if (isRepeatedHookPrompt({ agent: normalizedAgent, nativeSessionId, digest })) {
        return skip('repeated_prompt', hookType);
      }
    }
    const turnIndex =
      (normalizedAgent === 'codex' ? codexTurnNumber || nativeTurnId : null) ||
      (nativeSessionId ? nextHookTurnIndex({ agent: normalizedAgent, nativeSessionId }) : null);
    // Prompt text travels as a file input, never as a flag: flags can end up in argv.
    const result = await post(turnIndex === null ? {} : { '--turn-index': String(turnIndex) }, {
      '--prompt-file': prompt
    });
    if (!result) return skip('backend_error', hookType);
    if (perInvocation && nativeSessionId) {
      recordHookPrompt({ agent: normalizedAgent, nativeSessionId, digest });
    }
    return {
      hookType,
      recorded: true,
      eventId: stringOrNull(result.eventId),
      objectiveId: stringOrNull(result.objectiveId),
      sessionId: stringOrNull(result.sessionId),
      hookOutput: {}
    };
  }

  if (hookType === 'Interrupt') {
    // Who stopped the turn, kept as the harness reported it (ADR 0192). Only an attached session
    // with a key is recorded; the native prompt id makes a duplicated hook delivery a no-op.
    if (!binding.sessionKey) return skip('no_session_key', hookType);
    const flags: Record<string, string> = {};
    const promptId = stringOrNull(readPath(payload, 'prompt_id'))?.trim();
    if (promptId) flags['--turn-index'] = promptId;
    for (const [field, flag] of [
      ['source', '--interrupt-source'],
      ['reason', '--interrupt-reason'],
      ['via', '--interrupt-via']
    ] as const) {
      const value = stringOrNull(readPath(payload, field))?.trim();
      if (value) flags[flag] = value;
    }
    const result = await post(flags);
    if (!result) return skip('backend_error', hookType);
    const interruption = asRecordOrNull(result.interruption);
    return {
      hookType,
      recorded: Boolean(stringOrNull(result.eventId)),
      eventId: stringOrNull(result.eventId),
      objectiveId: stringOrNull(result.objectiveId),
      sessionId: stringOrNull(result.sessionId),
      ...(interruption
        ? {
            interruption: {
              by: stringOrNull(interruption.by) ?? 'unknown',
              source: stringOrNull(interruption.source),
              reason: stringOrNull(interruption.reason),
              via: stringOrNull(interruption.via)
            }
          }
        : {}),
      coordinatorNotified: result.coordinatorNotified === true,
      hookOutput: {}
    };
  }

  // Stop: the delivery reminder. `stop_hook_active` means this stop already follows a block,
  // so answering again could loop; the reminder is also shown once per session and objective.
  // Antigravity spells the same guard `continuation_active` (agy 1.5.6): this stop already
  // follows a continuation an earlier Stop hook requested. Cursor counts those loops.
  const loopCount = readPath(payload, 'loop_count');
  if (
    isTrue(readPath(payload, 'stop_hook_active')) ||
    isTrue(readPath(payload, 'continuation_active')) ||
    (normalizedAgent === 'cursor' &&
      typeof loopCount === 'number' &&
      Number.isInteger(loopCount) &&
      loopCount > 0)
  ) {
    return skip('stop_hook_active', hookType);
  }
  // Background subagents still running: Claude wakes the main agent when they finish, and that
  // turn ends in another Stop. Remind then, not before the work is done. Antigravity reports the
  // same state as `fullyIdle: false` (background commands or async tasks still running).
  if (hasRunningBackgroundTasks(payload) || isFalse(readPath(payload, 'fullyIdle'))) {
    return skip('background_tasks_running', hookType);
  }
  if (!binding.sessionKey) return skip('no_session_key', hookType);
  if (hasStopReminder(binding.sessionKey, binding.objectiveId)) {
    return skip('already_reminded', hookType);
  }
  const result = await post({});
  if (!result) return skip('backend_error', hookType);
  const status = asRecord(result.deliveryStatus);
  const deliveryStatus = {
    needed: status.needed === true,
    reason: stringOrNull(status.reason)
  };
  const base = {
    hookType,
    recorded: false,
    objectiveId: stringOrNull(result.objectiveId),
    sessionId: stringOrNull(result.sessionId),
    deliveryStatus
  };
  if (!deliveryStatus.needed) return { ...base, hookOutput: {} };
  markStopReminder(binding.sessionKey, binding.objectiveId);
  const fallbackReason =
    normalizedAgent === 'cursor'
      ? 'Pending Overlord delivery work detected.'
      : 'This objective has not been delivered yet.';
  return {
    ...base,
    hookOutput: stopContinueOutput(
      normalizedAgent,
      `[Overlord] ${deliveryStatus.reason ?? fallbackReason}`
    )
  };
}

/** The subagent identity a hook payload carries: the parent's session id plus its own agent id. */
function subagentIdentity(
  agent: string,
  payload: unknown
): { agent: string; nativeSessionId: string; agentId: string } | null {
  const nativeSessionId = stringOrNull(readPath(payload, 'session_id'))?.trim();
  const agentId = stringOrNull(readPath(payload, 'agent_id'))?.trim();
  if (!nativeSessionId || !agentId || agentId.length > 256) return null;
  return { agent, nativeSessionId, agentId };
}

/**
 * PostToolUse inside a subagent: a successful attach to an inline execution request binds
 * (parent session, agent id) to that request. Local only; nothing is sent to the backend.
 *
 * An MCP attach is confirmed by its response naming the same request. A Bash `ovld protocol
 * attach --execution-request-id` is confirmed by the receipt that attach wrote from the server
 * response. The main agent (no agent id) never binds.
 */
function bindInlineSubagent(agent: string, payload: unknown): NativeHookEventResult {
  const hookType = 'PostToolUse';
  const skip = (skipped: NonNullable<NativeHookEventResult['skipped']>): NativeHookEventResult => ({
    hookType,
    recorded: false,
    skipped,
    hookOutput: {}
  });
  const identity = subagentIdentity(agent, payload);
  if (!identity) return skip('not_subagent');
  const toolName = readPath(payload, 'tool_name');
  let toolInput = readPath(payload, 'tool_input');
  if (typeof toolInput === 'string') {
    try {
      toolInput = JSON.parse(toolInput) as unknown;
    } catch {
      toolInput = null;
    }
  }
  let binding: SubagentBinding | null = null;
  if (toolName === 'Bash') {
    const requestId = bashInlineAttachRequest(asRecordOrNull(toolInput)?.command);
    if (!requestId) return skip('not_attach');
    binding = readInlineAttachReceipt(requestId);
  } else if (isMcpAttachTool(toolName)) {
    if (!asRecordOrNull(toolInput)?.executionRequestId) return skip('not_attach');
    binding = bindingFromMcpAttach(toolInput, readPath(payload, 'tool_response'));
  } else {
    return skip('not_attach');
  }
  if (!binding) return skip('attach_unconfirmed');
  if (!writeSubagentBinding(identity, binding)) return skip('attach_unconfirmed');
  return {
    hookType,
    recorded: false,
    subagentBinding: {
      executionRequestId: binding.executionRequestId,
      objectiveId: binding.objectiveId
    },
    hookOutput: {}
  };
}

/**
 * SubagentStop: remind a bound subagent once per (session, agent, request) while its request is
 * undelivered. The delivered check is the Stop hook's read-only delivery status for the bound
 * session key; nothing is recorded. Every other case answers {}.
 */
async function remindInlineSubagent(
  backend: Pick<BackendClient, 'post'>,
  agent: string,
  payload: unknown
): Promise<NativeHookEventResult> {
  const hookType = 'SubagentStop';
  const skip = (skipped: NonNullable<NativeHookEventResult['skipped']>): NativeHookEventResult => ({
    hookType,
    recorded: false,
    skipped,
    hookOutput: {}
  });
  const identity = subagentIdentity(agent, payload);
  if (!identity) return skip('not_subagent');
  if (isTrue(readPath(payload, 'stop_hook_active'))) return skip('stop_hook_active');
  const binding = readSubagentBinding(identity);
  if (!binding) return skip('unbound');
  if (hasSubagentReminder(identity, binding.executionRequestId)) return skip('already_reminded');
  let result: Record<string, unknown>;
  try {
    result = asRecord(
      await backend.post<unknown>({
        path: '/api/protocol/hook-event',
        body: {
          args: [],
          positional: [],
          flags: {
            '--hook-type': 'Stop',
            '--mission-id': binding.missionId,
            '--session-key': binding.sessionKey
          },
          fileInputs: {}
        }
      })
    );
  } catch {
    return skip('backend_error');
  }
  const status = asRecord(result.deliveryStatus);
  const deliveryStatus = { needed: status.needed === true, reason: stringOrNull(status.reason) };
  const base = {
    hookType,
    recorded: false,
    objectiveId: stringOrNull(result.objectiveId),
    sessionId: stringOrNull(result.sessionId),
    deliveryStatus,
    subagentBinding: {
      executionRequestId: binding.executionRequestId,
      objectiveId: binding.objectiveId
    }
  };
  if (!deliveryStatus.needed) {
    removeSubagentBinding(identity);
    return { ...base, skipped: 'delivered', hookOutput: {} };
  }
  // No marker, no block: without it the reminder could repeat on every stop.
  if (!markSubagentReminder(identity, binding.executionRequestId)) {
    return { ...base, skipped: 'backend_error', hookOutput: {} };
  }
  const objective = binding.objectiveId ? ` for objective ${binding.objectiveId}` : '';
  return {
    ...base,
    hookOutput: stopContinueOutput(
      agent,
      `[Overlord] You attached to inline request ${binding.executionRequestId}${objective} and ` +
        'have not delivered it. If the work is complete, deliver it now (overlord_deliver_session, ' +
        'or `ovld protocol deliver`). If you cannot, say why in your final report. This reminder ' +
        'is shown once.'
    )
  };
}
