import { writeFileSync } from 'node:fs';

import { readBoundedPayloadFile, readBoundedStdin } from '../agent-session/event.js';
import { flagBoolean, flagValue, parseArgs } from '../args.js';
import { captureChangeFromPayload } from '../capture-change.js';
import { isLoopbackBackendUrl } from '../config.js';
import { discoverProjectOnClient } from '../discover-project-local.js';
import { CliError } from '../errors.js';
import { runNativeHookEvent } from '../hook-event.js';
import { printJson } from '../output.js';
import { type CliRuntime } from '../runtime.js';

import { collectAnnouncementClaimFlags } from './protocol-inputs.js';
import {
  prepareChangeSync,
  prepareDelivery,
  prepareUpdate,
  readLocalChanges
} from './protocol-ledger.js';
import { pointToMission, supplyPreferredTarget } from './protocol-session.js';
import { asRecord, type JsonRecord } from './shared.js';

export interface ProtocolContext {
  runtime: CliRuntime;
  subcommand: string;
  parsed: ReturnType<typeof parseArgs>;
  flags: Record<string, string | true>;
  stdin?: string;
  workingDirectory: string;
  missionId?: string;
  objectiveRef?: string;
}

export interface ProtocolRequest extends ProtocolContext {
  fileInputs: Record<string, string>;
}

export type PreparedProtocolRequest = { handled: true } | { finalize: () => void };

// Only commands with CLI-specific work need entries. The generated definitions
// in PROTOCOL_COMMANDS drive lookup and flag validation before these handlers run.
interface ProtocolHandler {
  normalizeFlags?: (input: { args: string[]; flags: ProtocolContext['flags'] }) => void;
  beforeFiles?: (context: ProtocolContext) => Promise<boolean>;
  local?: (context: ProtocolContext) => void | Promise<void>;
  beforeAttempt?: (context: ProtocolRequest) => ((result: JsonRecord) => void) | undefined;
  prepareRequest?: (context: ProtocolRequest) => Promise<PreparedProtocolRequest | void>;
  afterResponse?: (result: JsonRecord) => void;
  afterSession?: (context: ProtocolContext, result: JsonRecord) => void;
  output?: (
    context: ProtocolContext,
    result: unknown,
    resultRecord: JsonRecord
  ) => boolean | Promise<boolean>;
}

export const protocolHandlers: Readonly<Partial<Record<string, ProtocolHandler>>> = {
  'announcement-post': { normalizeFlags: collectAnnouncementClaimFlags },
  'announcement-update': { normalizeFlags: collectAnnouncementClaimFlags },
  attach: { prepareRequest: supplyPreferredTarget, afterSession: pointToMission },
  connect: { afterSession: pointToMission },
  'load-context': { prepareRequest: supplyPreferredTarget },
  'resume-follow-up': { prepareRequest: supplyPreferredTarget, afterSession: pointToMission },
  'hook-event': { beforeFiles: runHookEvent },
  'capture-change': { local: captureChange },
  changes: { local: readLocalChanges },
  'sync-changes': { beforeAttempt: prepareChangeSync },
  update: { prepareRequest: prepareUpdate },
  deliver: { prepareRequest: prepareDelivery },
  'discover-project': { prepareRequest: discoverHostedProject },
  create: { afterResponse: printCreationWarnings },
  prompt: { afterResponse: printCreationWarnings },
  'attachment-download-url': { output: printAttachmentDownload },
  'attachment-list': { output: printAttachmentList }
};

// Native hook mode: the harness's own payload on stdin, decoded by the connector codec. The
// Claude `mcp_tool` hooks spawn exactly this command, so the CLI fallback and the MCP path share
// one implementation. Prints only JSON whose `hookOutput` is the harness answer, or with
// `--hook-output` exactly that answer on one line, so a shell hook can pass it through without
// a JSON parser (Antigravity command hooks).
async function runHookEvent({
  parsed,
  runtime,
  stdin,
  workingDirectory,
  missionId,
  objectiveRef
}: ProtocolContext): Promise<boolean> {
  const hookAgent = flagValue(parsed.flags, '--agent');
  const hookPayloadFile = flagValue(parsed.flags, '--payload-file');
  if (hookAgent && hookPayloadFile) {
    const result = await runNativeHookEvent({
      backend: runtime.backend,
      agent: hookAgent,
      hookTypeFlag: flagValue(parsed.flags, '--hook-type') ?? null,
      payloadRaw:
        stdin !== undefined && hookPayloadFile === '-'
          ? stdin
          : readBoundedPayloadFile(hookPayloadFile),
      workingDirectory,
      missionId: missionId ?? null,
      objectiveId: objectiveRef ?? null
    });
    if (flagBoolean(parsed.flags, '--hook-output')) {
      process.stdout.write(`${JSON.stringify(result.hookOutput)}\n`);
    } else {
      printJson(result);
    }
    return true;
  }
  return false;
}

// Local-only: reduce a connector post-tool payload into direct path evidence.
// There is no backend call and no worktree scan on this latency-sensitive path.
function captureChange({ parsed, stdin, objectiveRef, workingDirectory }: ProtocolContext): void {
  // The hook payload arrives as raw piped stdin, not a --*-file flag, so read
  // fd 0 directly rather than going through resolveProtocolFileInputs (which
  // only reads stdin when a --*-file flag is literally '-').
  const rawPayload = stdin ?? (process.stdin.isTTY ? null : readBoundedStdin());
  const result = captureChangeFromPayload({
    agent: flagValue(parsed.flags, '--agent') ?? '',
    rawPayload,
    objectiveOverride: objectiveRef ?? process.env.OVERLORD_OBJECTIVE_ID,
    fallbackCwd: workingDirectory
  });
  printJson(result);
}

// Hosted backends cannot walk the agent machine's filesystem for discovery.
async function discoverHostedProject({
  runtime,
  parsed,
  workingDirectory
}: ProtocolRequest): Promise<{ handled: true } | undefined> {
  if (isLoopbackBackendUrl(runtime.backend.baseUrl)) return;
  const discovery = await discoverProjectOnClient({
    backend: runtime.backend,
    workingDirectory: flagValue(parsed.flags, '--directory') ?? workingDirectory,
    projectId: flagValue(parsed.flags, '--project-id')
  });
  printJson(discovery);
  return { handled: true };
}

function printCreationWarnings(resultRecord: JsonRecord): void {
  const objectives = Array.isArray(resultRecord.objectives) ? resultRecord.objectives : [];
  const warnings = [
    ...(Array.isArray(resultRecord.warnings) ? resultRecord.warnings : []),
    ...objectives.flatMap(objective => {
      const { warnings } = asRecord(objective);
      return Array.isArray(warnings) ? warnings : [];
    })
  ];
  for (const entry of warnings) {
    const { code, message } = asRecord(entry);
    if (code === 'objective_fields_swapped' && typeof message === 'string') {
      console.error(`Warning (${code}): ${message}`);
    }
  }
}

// Make attachment URLs absolute by prepending the backend base URL so agents
// can use them directly with curl without guessing the backend address.
async function printAttachmentDownload(
  { runtime, flags }: ProtocolContext,
  _result: unknown,
  resultRecord: JsonRecord
): Promise<boolean> {
  const relUrl = resultRecord.url;
  if (typeof relUrl === 'string' && relUrl.startsWith('/')) {
    const output = flags['--output'];
    if (output !== undefined) {
      if (typeof output !== 'string' || !output.trim()) {
        throw new CliError({ message: '--output requires a file path.' });
      }
      if (!relUrl.startsWith('/api/storage/attachments/')) {
        throw new CliError({ message: 'Unexpected attachment download path.' });
      }
      const bytes = await runtime.backend.getBytes(relUrl);
      try {
        writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        throw new CliError({
          message: `Could not create attachment file ${output}: ${String(error)}`
        });
      }
      printJson({
        id: resultRecord.id,
        filename: resultRecord.filename,
        output,
        sizeBytes: bytes.length
      });
      return true;
    }
    printJson({ ...resultRecord, url: `${runtime.backend.baseUrl}${relUrl}` });
    return true;
  }
  return false;
}

function printAttachmentList({ runtime }: ProtocolContext, result: unknown): boolean {
  if (!Array.isArray(result)) return false;
  const baseUrl = runtime.backend.baseUrl;
  const enhanced = result.map(entry => {
    const rec = asRecord(entry);
    const relUrl = rec.url;
    return typeof relUrl === 'string' && relUrl.startsWith('/')
      ? { ...rec, url: `${baseUrl}${relUrl}` }
      : rec;
  });
  printJson(enhanced);
  return true;
}
