import {
  type AgentLaunchFlagDto,
  missionDisplayIdFromObjectiveRef,
  normalizeAgentLaunchFlags,
  parseAgentLaunchFlagText,
  parseObjectiveRef
} from '@overlord/contract';
import {
  readProjectJsonLinks,
  writeProjectJson
} from '@overlord/core/service/local-target/project-metadata';
import {
  executeLocalTargetMutation,
  parseMutationFromMetadata
} from '@overlord/core/service/local-target-mutation-runner';
import { assessObjectiveSummaryPlacement } from '@overlord/core/service/objective-summary-placement';
import { launchSessionSnapshotFromMetadata } from '@overlord/core/service/terminal-profile-types';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolveCodexAttachBinding } from './agent-session/codex-app-server/conversation.js';
import { resolveCodexHarnessMode } from './agent-session/codex-app-server/launch.js';
import {
  CODEX_APP_SERVER_ADAPTER_KEY,
  CONTROL_PLANE_SURFACE_ENV
} from './agent-session/codex-app-server/protocol.js';
import { writeCodexAttachReceipt } from './agent-session/codex-app-server/state.js';
import { readBoundedPayloadFile, readBoundedStdin } from './agent-session/event.js';
import { clearActiveMissionPointer, writeActiveMissionPointer } from './active-mission.js';
import {
  diagnoseObjectiveBinding,
  finalizeActiveSession,
  readActiveSessions,
  readObjectiveSessions,
  writeActiveSession
} from './active-objective-sessions.js';
import {
  flagBoolean,
  flagOptionalBoolean,
  flagValue,
  parseArgs,
  rejectOversizedInlineJson,
  repeatedFlagValues
} from './args.js';
import { type BranchAutomationPayload, prepareMissionBranch } from './branch-preparation.js';
import { captureChangeFromPayload } from './capture-change.js';
import {
  changeLedgerCaptureFingerprint,
  changeLedgerCapturePayload,
  type ChangeLedgerSnapshot,
  declareChangePaths,
  type LedgerEvidence,
  markChangeEvidenceSynced,
  markChangeLedgerCaptureSynced,
  prepareDeclaredChangeEvidence,
  readChangeLedgerSnapshot,
  readUnsyncedChangeEvidence,
  recordChangeLedgerBinding
} from './change-ledger.js';
import { isLoopbackBackendUrl, loadConfig, resolveBackendUrl } from './config.js';
import { clientDeviceIdentity } from './device-identity.js';
import {
  discoverProjectOnClient,
  listAccessibleProjects,
  resolvePreferredExecutionTargetId,
  resolveProjectByIdOrName
} from './discover-project-local.js';
import {
  CliError,
  announcementErrorOutput,
  finalizationErrorOutput,
  isUnlinkableExecutionRequestError,
  missionSummaryConflictOutput,
  reportDraftErrorOutput
} from './errors.js';
import {
  harnessNativeSession,
  removeNativeSessionIndex,
  writeNativeSessionIndex
} from './hook-binding.js';
import { runNativeHookEvent } from './hook-event.js';
import { launchAgent, type LaunchAgentResult } from './launch.js';
import { recoverLaunchBootstrapFromProjectTmp } from './launch-bootstrap.js';
import { fetchAgentHarnessMode, fetchLaunchSettings } from './launch-settings.js';
import { buildLocalObjectiveChanges } from './local-objective-changes.js';
import { resolveNativeSessionId } from './native-session.js';
import {
  attemptKindFor,
  markAttemptAccepted,
  prepareOperationAttempt,
  settleFailedAttempt
} from './operation-attempts.js';
import { runOrgSetupCommand } from './org-setup.js';
import { printJson, printKeyValue } from './output.js';
import {
  ensureHarnessScratchDir,
  isSessionScratchDir,
  projectTmpDir,
  pruneStaleProjectTmp,
  removeLaunchBriefing,
  safeTmpNamePart
} from './project-tmp.js';
import { hasProtocolSubcommandHelp, printProtocolHelp } from './protocol-help.js';
import { redactSecrets } from './redact-secrets.js';
import { reportRunnerResourceObservations } from './resource-observations.js';
import { runnerRegistrationPayload } from './runner-identity.js';
import {
  applyPollJitter,
  buildRunnerServiceEnv,
  captureRunnerSupervisorIdentity,
  FALLBACK_POLL_INTERVAL_MS,
  inspectInstalledLaunchdPlist,
  patchRunnerServiceState,
  readRunnerServiceState,
  resolveOvldInvocation,
  resolveServiceManager,
  runnerServiceReinstallHint,
  shouldRestartRunnerSupervisor,
  writeRunnerServiceState
} from './runner-service.js';
import type { CliRuntime } from './runtime.js';
import { promptForProject } from './select-prompt.js';
import {
  clearCachedSessionKey,
  readCachedSessionKey,
  writeCachedSessionKey
} from './session-key.js';
import type { TerminalLaunchSettings } from './terminal-launcher.js';
import { fetchTerminalProfile, terminalProfileToLaunchSettings } from './terminal-profile.js';

/**
 * Normalize an `--access` flag into a `{ accessMode }` request fragment (coo:368).
 * Accepts `read` / `ro` and `read_write` / `read-write` / `rw`; anything else
 * (including absent) omits the field so the backend applies its default (primary
 * → read_write, non-primary → read).
 */
/**
 * `--workspace-resource-id <id>` links the new or existing resource to a shared
 * workspace resource identity (coo:1478); without it the resource keeps (or
 * gets) its own.
 */
function workspaceResourceIdBody(value: string | true | undefined): {
  workspaceResourceId?: string;
} {
  if (value === undefined) return {};
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new CliError({ message: 'Missing value for --workspace-resource-id <id>.' });
  }
  return { workspaceResourceId: trimmed };
}

function resourceAccessModeBody(value: string | true | undefined): {
  accessMode?: 'read' | 'read_write';
} {
  if (typeof value !== 'string') return {};
  const normalized = value.trim().toLowerCase();
  if (normalized === 'read' || normalized === 'ro') return { accessMode: 'read' };
  if (normalized === 'read_write' || normalized === 'read-write' || normalized === 'rw') {
    return { accessMode: 'read_write' };
  }
  throw new CliError({
    message: `Invalid --access "${value}". Use "read" or "read_write".`
  });
}

function writeProjectJsonFromResource({
  directory,
  projectId,
  projectName,
  resource
}: {
  directory: string;
  projectId: string;
  projectName?: string | null;
  resource: unknown;
}): void {
  const record = asRecord(resource);
  if (typeof record.id !== 'string') return;
  // coo:368: `read` (reference) resources are never linked into
  // `.overlord/project.json` — only read & write resources are.
  if (record.accessMode === 'read') return;
  writeProjectJson({
    directoryPath: directory,
    projectId,
    projectName,
    resourceId: record.id,
    resourceKey: typeof record.resourceKey === 'string' ? record.resourceKey : undefined,
    executionTargetId:
      typeof record.executionTargetId === 'string' ? record.executionTargetId : undefined,
    isPrimary: record.isPrimary !== false
  });
}

type JsonRecord = Record<string, unknown>;

type ChangeEvidenceIdentity = Pick<LedgerEvidence, 'idempotencyKey' | 'filePath'>;

const SYNC_CHANGE_EVIDENCE_KEYS = new Set([
  'filePath',
  'idempotencyKey',
  'source',
  'observedAt',
  'hookHealth'
]);

function changeEvidenceIdentityKey(identity: ChangeEvidenceIdentity): string {
  return JSON.stringify([identity.idempotencyKey, identity.filePath]);
}

function canonicalChangeEvidenceTuple(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as JsonRecord;
  if (Object.keys(record).some(key => !SYNC_CHANGE_EVIDENCE_KEYS.has(key))) return null;
  if (
    typeof record.idempotencyKey !== 'string' ||
    typeof record.filePath !== 'string' ||
    (record.source !== 'declared_edit' && record.source !== 'agent_declared') ||
    typeof record.observedAt !== 'string' ||
    (record.hookHealth !== undefined && typeof record.hookHealth !== 'string')
  ) {
    return null;
  }
  return JSON.stringify([
    record.idempotencyKey,
    record.filePath,
    record.source,
    record.observedAt,
    record.hookHealth ?? null
  ]);
}

/**
 * Accept only caller-supplied rows that exactly reproduce a current local
 * ledger tuple. A reused key with a different path or metadata must never mark
 * the real local row synchronized merely because the backend accepted it.
 */
function changeBatchEvidenceIdentities(
  raw: string | undefined,
  unsynced: LedgerEvidence[]
): Set<string> {
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    const localByTuple = new Map(
      unsynced.flatMap(entry => {
        const tuple = canonicalChangeEvidenceTuple(entry);
        return tuple ? [[tuple, entry] as const] : [];
      })
    );
    return new Set(
      parsed.flatMap(item => {
        const tuple = canonicalChangeEvidenceTuple(item);
        const local = tuple ? localByTuple.get(tuple) : undefined;
        return local ? [changeEvidenceIdentityKey(local)] : [];
      })
    );
  } catch {
    return new Set();
  }
}

/**
 * Best-effort drain for normal lifecycle commands. Evidence is synchronized in
 * bounded batches until the ledger is empty or the backend makes no progress.
 * A failed drain is advisory and must not change the lifecycle operation.
 */
/**
 * Liveness check for `.overlord/tmp/sessions/<name>` directories: a directory is
 * live when its name starts with the slug of any objective bound to an active
 * session in this checkout.
 */
function sessionLivenessCheck(
  entries: ReadonlyArray<{ objectiveId: string; objectiveAliases: string[] }>
): (sessionDirName: string) => boolean {
  const prefixes = new Set<string>();
  for (const entry of entries) {
    for (const alias of [entry.objectiveId, ...entry.objectiveAliases]) {
      const slug = safeTmpNamePart(alias);
      if (slug) prefixes.add(`objective-${slug}-`);
    }
  }
  return name => [...prefixes].some(prefix => name.startsWith(prefix));
}

const OBJECTIVE_DISPLAY_ID_RE = /^[a-z0-9]+:\d+\.[a-z0-9]+$/i;

/** Path of the launch briefing written for the delivered objective, if it can be named. */
function deliveredBriefingPath({
  workingDirectory,
  objectiveAliases,
  missionId
}: {
  workingDirectory: string;
  objectiveAliases: string[];
  missionId: string;
}): string | null {
  const displayId = objectiveAliases.find(alias => OBJECTIVE_DISPLAY_ID_RE.test(alias.trim()));
  const stem = displayId
    ? `objective-${safeTmpNamePart(displayId.trim())}`
    : missionId.includes(':') && !missionId.includes('.')
      ? `mission-${safeTmpNamePart(missionId.trim())}`
      : null;
  if (!stem) return null;
  const candidate = path.join(projectTmpDir(workingDirectory), `${stem}.md`);
  return isSessionScratchDir(workingDirectory, candidate) ? null : candidate;
}

async function syncObjectiveLedger({
  runtime,
  workingDirectory,
  missionId,
  sessionKey,
  active
}: {
  runtime: CliRuntime;
  workingDirectory: string;
  missionId: string;
  sessionKey: string;
  active: { missionId: string; objectiveId: string; sessionKey: string };
}): Promise<{ synced: number; warning?: string }> {
  const identity = { workingDirectory, objectiveId: active.objectiveId, sessionKey };
  let synced = 0;
  let captureAttempted = false;
  while (true) {
    const changes = readUnsyncedChangeEvidence(identity).slice(0, 25);
    // Capture diagnostics (binding, first callback, bounded health) travel once
    // per drain with the first batch, or alone, when they changed since the
    // backend last accepted them.
    const snapshot = captureAttempted ? null : readChangeLedgerSnapshot(identity);
    const captureFingerprint = snapshot ? changeLedgerCaptureFingerprint(snapshot) : null;
    const sendCapture =
      snapshot !== null && captureFingerprint !== snapshot.capture.syncedFingerprint;
    captureAttempted = true;
    if (changes.length === 0 && !sendCapture) return { synced };

    try {
      const result = await runtime.backend.post<unknown>({
        path: '/api/protocol/sync-changes',
        body: {
          fileInputs: {},
          args: [],
          positional: [],
          externalSessionId: null,
          flags: {
            '--session-key': sessionKey,
            '--mission-id': missionId,
            '--changes-json': JSON.stringify(changes),
            ...(sendCapture && snapshot
              ? { '--capture-json': JSON.stringify(changeLedgerCapturePayload(snapshot)) }
              : {})
          }
        }
      });
      const captureStatus = asRecord(asRecord(result).capture).status;
      if (
        sendCapture &&
        captureFingerprint &&
        (captureStatus === 'accepted' || captureStatus === 'ignored')
      ) {
        markChangeLedgerCaptureSynced({ ...identity, fingerprint: captureFingerprint });
      }
      if (changes.length === 0) return { synced };
      const outcomes = asRecord(result).outcomes;
      const batch = new Map(
        changes.map(change => [changeEvidenceIdentityKey(change), change] as const)
      );
      const accepted = new Map<string, ChangeEvidenceIdentity>(
        Array.isArray(outcomes)
          ? outcomes.flatMap(outcome => {
              const record = asRecord(outcome);
              if (
                (record.status !== 'accepted' && record.status !== 'ignored') ||
                typeof record.idempotencyKey !== 'string' ||
                typeof record.filePath !== 'string'
              ) {
                return [];
              }
              const identity = {
                idempotencyKey: record.idempotencyKey,
                filePath: record.filePath
              };
              const key = changeEvidenceIdentityKey(identity);
              return batch.has(key) ? [[key, identity] as const] : [];
            })
          : []
      );
      if (accepted.size === 0) {
        return { synced, warning: 'change ledger sync made no progress' };
      }
      markChangeEvidenceSynced({
        workingDirectory,
        objectiveId: active.objectiveId,
        sessionKey,
        evidence: [...accepted.values()]
      });
      const remainingBatch = new Set(
        readUnsyncedChangeEvidence({
          workingDirectory,
          objectiveId: active.objectiveId,
          sessionKey
        })
          .map(changeEvidenceIdentityKey)
          .filter(key => batch.has(key))
      );
      const progress = changes.filter(
        change => !remainingBatch.has(changeEvidenceIdentityKey(change))
      ).length;
      if (progress === 0) {
        return { synced, warning: 'change ledger sync made no progress' };
      }
      synced += progress;
    } catch {
      return { synced, warning: 'change ledger sync unavailable' };
    }
  }
}

type LaunchSettingsShape = {
  worktreeBranchAutomationEnabled?: unknown;
};

function repeatedLaunchFlags(args: string[], name: string): AgentLaunchFlagDto[] {
  const flags: AgentLaunchFlagDto[] = [];
  for (let index = 0; index < args.length; index += 1) {
    // `--flag=--sandbox=read-only` carries a value that itself starts with `--`, which the
    // two-token form cannot (the argument parser would read it as an unknown `ovld` flag).
    const inline = args[index]?.startsWith(`${name}=`) ? args[index]!.slice(name.length + 1) : null;
    if (inline !== null) {
      const parsed = parseAgentLaunchFlagText(inline);
      if (parsed) flags.push(parsed);
      continue;
    }
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (value !== undefined) {
      const parsed = parseAgentLaunchFlagText(value);
      if (parsed) flags.push(parsed);
      index += 1;
    }
  }
  return flags;
}

/**
 * The stored terminal profile for this device, as launch settings.
 *
 * A read failure is reported, never swallowed: falling back to
 * `terminalLauncher: null` makes the agent run **inline** in the runner's own
 * process, which under `ovld runner service` (no TTY) is exactly the
 * "Launch command exited with status 1" failure, and under a foreground
 * `ovld runner start` blocks the poll loop behind the agent. The caller passes
 * the workspace it already knows (the claimed request's, or the mission's) so
 * the workspace-scoped launch-settings route is used — see `launch-settings.ts`.
 */
async function resolveTerminalLaunchSettings({
  runtime,
  flags,
  workspaceId
}: {
  runtime: CliRuntime;
  flags: Map<string, string | true>;
  workspaceId?: string | null;
}): Promise<TerminalLaunchSettings> {
  if (flagBoolean(flags, '--no-terminal')) {
    return { terminalLauncher: null };
  }

  const override = flagValue(flags, '--terminal');
  try {
    const profile = await fetchTerminalProfile({ backend: runtime.backend, workspaceId });
    if (!override) return terminalProfileToLaunchSettings(profile);
    return {
      terminalLauncher: override,
      terminalLaunchPlacement: profile.placement,
      terminalLaunchChord: profile.chord,
      terminalLaunchBackground: profile.background ?? false
    };
  } catch (error) {
    console.error(
      `[overlord] Could not read your terminal profile (${
        error instanceof Error ? error.message : String(error)
      }). ${
        override
          ? `Launching with --terminal ${override} and default placement.`
          : 'The agent will run inline in this process instead of a new terminal window/tab.'
      }`
    );
    return override ? { terminalLauncher: override } : { terminalLauncher: null };
  }
}

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' ? (value as JsonRecord) : {};
}

/** Unwrap `{ items, total, limit }` mission evidence pages; keep a legacy bare array. */
function missionEvidenceItems(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && 'items' in value) {
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) return items;
  }
  return null;
}

/** Coerce an unknown API/claim value to a clean list of pre-launch command strings. */
function parsePreLaunchCommandsValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** Coerce an unknown API/claim value to a clean name→value launch env-var map. */
function parseLaunchEnvVarsValue(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const vars: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.trim() && typeof raw === 'string') vars[key] = raw;
  }
  return vars;
}

/**
 * Whether the acting user's worktree/branch automation default is on. It is a
 * user preference is resolved through the launch settings for the mission or
 * claim's workspace. Read failures are reported rather than silently disabling
 * automation, which
 * previously made a runner prepare no branch at all and launch straight into
 * the main checkout.
 */
export async function readWorktreeBranchAutomationEnabled({
  runtime,
  workspaceId
}: {
  runtime: CliRuntime;
  workspaceId: string | null;
}): Promise<boolean> {
  try {
    const settings = await fetchLaunchSettings<LaunchSettingsShape>({
      backend: runtime.backend,
      workspaceId
    });
    return settings.worktreeBranchAutomationEnabled === true;
  } catch (error) {
    console.error(
      `[overlord] Could not read launch settings (${
        error instanceof Error ? error.message : String(error)
      }); continuing with worktree branch automation disabled.`
    );
    return false;
  }
}

async function recordBranchPrepared({
  runtime,
  missionId,
  requestId,
  branchAutomation
}: {
  runtime: CliRuntime;
  missionId: string;
  requestId?: string | null;
  branchAutomation: BranchAutomationPayload | null;
}): Promise<void> {
  if (!branchAutomation) return;
  await runtime.backend.post({
    path: `/api/missions/${encodeURIComponent(missionId)}/branch-prepared`,
    body: { requestId: requestId ?? null, branchAutomation }
  });
}

export function firstObjectiveId(mission: unknown): string | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const first = objectives[0];
  const id = asRecord(first).id;
  return typeof id === 'string' ? id : undefined;
}

/** Match server `resolveActiveObjective` for local spawn / mission-launch. */
export function resolveActiveObjectiveId(mission: unknown): string | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const states = ['executing', 'launching', 'pending_delivery', 'draft'];
  for (const state of states) {
    const match = objectives.find(objective => asRecord(objective).state === state);
    const id = asRecord(match).id;
    if (typeof id === 'string') return id;
  }
  const next = objectives.find(objective => asRecord(objective).state !== 'complete');
  const id = asRecord(next).id;
  return typeof id === 'string' ? id : undefined;
}

/** Objectives the queue will accept (`launchObjective` LAUNCHABLE_STATES). */
export function queueableObjectiveId(mission: unknown): string | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const launchableStates = ['submitted', 'launching', 'draft'];
  for (const state of launchableStates) {
    const match = objectives.find(objective => asRecord(objective).state === state);
    const id = asRecord(match).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/**
 * Find an objective on a fetched mission payload by any of the references a
 * caller may hold: UUID, full display id (`coo:756.k7xm`), or the bare display
 * key. Matching only the UUID would silently miss a `--objective-id` that used
 * the public form, which is the form every prompt and launch command prints.
 */
function findObjectiveByRef(
  mission: unknown,
  objectiveRef: string
): Record<string, unknown> | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const parsed = parseObjectiveRef(objectiveRef);
  const wanted = objectiveRef.trim().toLowerCase();
  return objectives
    .map(objective => asRecord(objective))
    .find(objective => {
      const id = typeof objective.id === 'string' ? objective.id.toLowerCase() : null;
      const displayId =
        typeof objective.displayId === 'string' ? objective.displayId.toLowerCase() : null;
      const displayKey =
        typeof objective.displayKey === 'string' ? objective.displayKey.toLowerCase() : null;
      if (id === wanted || displayId === wanted) return true;
      if (parsed.kind === 'display_id' && displayKey === parsed.displayKey) return true;
      if (parsed.kind === 'display_key' && displayKey === parsed.displayKey) return true;
      return false;
    });
}

/** The objective UUID for any reference form, falling back to the reference itself. */
function objectiveIdForRef(mission: unknown, objectiveRef: string): string {
  const id = asRecord(findObjectiveByRef(mission, objectiveRef)).id;
  return typeof id === 'string' && id.trim() ? id : objectiveRef;
}

/** The agent already assigned to an objective on a fetched mission payload, if any. */
function objectiveAssignedAgent(mission: unknown, objectiveRef: string): string | undefined {
  const agent = asRecord(findObjectiveByRef(mission, objectiveRef)).assignedAgent;
  return typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
}

function missionDisplayId(mission: unknown): string {
  const record = asRecord(mission);
  return typeof record.displayId === 'string'
    ? record.displayId
    : typeof record.id === 'string'
      ? record.id
      : 'unknown';
}

function createdObjectiveLines(mission: unknown): string[] {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return [];
  return objectives.map((entry, index) => {
    const objective = asRecord(entry);
    const identifier =
      (typeof objective.displayId === 'string' && objective.displayId) ||
      (typeof objective.id === 'string' && objective.id) ||
      `#${index + 1}`;
    const assignedAgent =
      typeof objective.assignedAgent === 'string' ? objective.assignedAgent : 'project default';
    const model = typeof objective.model === 'string' ? objective.model : 'project default';
    const resource =
      typeof objective.resourceKey === 'string' ? objective.resourceKey : 'project default';
    const fields = [
      `agent=${assignedAgent}`,
      `model=${model}`,
      `reasoningEffort=${typeof objective.reasoningEffort === 'string' ? objective.reasoningEffort : 'default'}`,
      `resource=${resource}`,
      `autoAdvance=${objective.autoAdvance === true}`
    ];
    const title = typeof objective.title === 'string' && objective.title.trim();
    return `  Objective ${identifier}${title ? ` (${title})` : ''}: ${fields.join(', ')}`;
  });
}

/** One `objectives[]` entry in the REST `POST /api/missions` body. */
type CreateObjectiveInput = {
  /** The complete brief the executing agent receives. */
  instructions: string;
  title?: string | null;
  /** Short overview for people; null or blank removes it (never sent to the agent). */
  summary?: string | null;
  autoAdvance?: boolean;
  agent?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  resourceKey?: string | null;
};

const PROTOCOL_FILE_FLAGS = [
  '--summary-file',
  '--question-file',
  '--options-file',
  '--payload-file',
  '--artifacts-file',
  '--objectives-file',
  '--reviews-file',
  '--changes-file',
  '--declared-paths-file',
  '--mission-summary-file',
  '--report-draft-file',
  '--close-items-file',
  '--item-ids-file',
  '--expected-change-file',
  '--expected-decision-file',
  '--version-claims-file',
  '--adr-claims-file',
  '--claim-updates-file',
  '--repository-rule-file',
  '--body-file',
  '--paths-file',
  '--value-file',
  '--content-text-file',
  '--prompt-file',
  '--ordered-entries-file',
  '--ordered-queues-file',
  '--ordered-objective-ids-file',
  '--mission-ids-file',
  '--objective-ids-file',
  '--instruction-text-file',
  '--objective-instructions-file',
  '--objective-summary-file'
] as const;

/** Repeatable one-claim flags and the array inputs the Protocol Layer accepts. */
const ANNOUNCEMENT_CLAIM_FLAGS = [
  { flag: '--version-claim', jsonFlag: '--version-claims-json', fileFlag: '--version-claims-file' },
  { flag: '--adr-claim', jsonFlag: '--adr-claims-json', fileFlag: '--adr-claims-file' }
] as const;

/**
 * Collect each `--version-claim` / `--adr-claim` object into the matching
 * `--*-claims-json` array, so claims need no hand-written array. Field
 * validation stays with the backend.
 */
function collectAnnouncementClaimFlags({
  args,
  flags
}: {
  args: string[];
  flags: Record<string, string | true>;
}): void {
  for (const { flag, jsonFlag, fileFlag } of ANNOUNCEMENT_CLAIM_FLAGS) {
    const values = repeatedFlagValues(args, flag);
    if (values.length === 0) continue;
    if (jsonFlag in flags || fileFlag in flags) {
      throw new CliError({ message: `Use either ${flag} or ${jsonFlag}/${fileFlag}, not both.` });
    }
    const claims = values.map(value => {
      let claim: unknown = null;
      try {
        if (typeof value === 'string') claim = JSON.parse(value);
      } catch {
        // Reported below with the expected shape.
      }
      if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
        throw new CliError({ message: `${flag} takes one JSON object per occurrence.` });
      }
      return claim;
    });
    delete flags[flag];
    flags[jsonFlag] = JSON.stringify(claims);
  }
}

/** Protocol subcommands that require a session key the cache can auto-inject. */
const SESSION_KEY_SUBCOMMANDS = new Set([
  'announcement-list',
  'announcement-show',
  'announcement-post',
  'announcement-update',
  'announcement-flag-claim',
  'announcement-reply',
  'project-items',
  'mission-items',
  'report-draft',
  'close-items',
  'add-artifact',
  'update',
  'heartbeat',
  'ask',
  'deliver',
  'hook-event',
  'sync-changes'
]);

/**
 * Subcommands whose `--objective-id` may be auto-filled from the launch
 * environment (`OVERLORD_OBJECTIVE_ID`) or the recovered launch bootstrap.
 *
 * These are the commands that operate on the objective the session is already
 * running, so inheriting it is what the caller meant. Deliberately excluded:
 * `update-objective` (the id names the row being mutated, so guessing it would
 * silently edit the wrong objective), `discuss-objective` (it wants a *draft*,
 * never the executing objective the env points at), and the mission-creation
 * commands, where an objective reference has no meaning.
 */
const OBJECTIVE_SCOPED_SUBCOMMANDS = new Set([
  'announcement-list',
  'announcement-show',
  'announcement-post',
  'announcement-update',
  'announcement-flag-claim',
  'announcement-reply',
  'add-artifact',
  'report-draft',
  'ask',
  'attachment-download-url',
  'attachment-list',
  'changes',
  'project-items',
  'mission-items',
  'close-items',
  'connect',
  'deliver',
  'heartbeat',
  'hook-event',
  'load-context',
  'objective-changes',
  'read-context',
  'capture-change',
  'resume-follow-up',
  'sync-changes',
  'attach',
  'update',
  'update-artifact',
  'write-context'
]);

// These reads may inspect another mission while execution remains bound to the
// launch objective. `changes` is intentionally excluded: it drains the attached
// objective's ledger. `list-deliveries` never inherits an objective at all.
const READ_ONLY_MISSION_SUBCOMMANDS = new Set([
  'load-context',
  'objective-changes',
  'read-context',
  'attachment-list',
  'attachment-download-url'
]);

const RETIRED_RATIONALE_FLAGS = ['--change-rationales-json', '--change-rationales-file'] as const;
const RETIRED_CHANGED_FILES_FLAGS = ['--changed-files-json', '--changed-files-file'] as const;
const RETIRED_CHANGE_TRACKING_FLAGS: Record<string, readonly string[]> = {
  update: ['--track-changed-files', ...RETIRED_CHANGED_FILES_FLAGS, ...RETIRED_RATIONALE_FLAGS],
  deliver: [
    ...RETIRED_CHANGED_FILES_FLAGS,
    ...RETIRED_RATIONALE_FLAGS,
    '--observed-dirty-paths-json',
    '--observed-dirty-paths-file',
    '--no-file-changes',
    '--skip-rationale-for-json',
    '--skip-rationale-for-file'
  ],
  'record-work': [...RETIRED_CHANGED_FILES_FLAGS, ...RETIRED_RATIONALE_FLAGS]
};

const MAX_DECLARED_OUTPUT_PATHS = 512;

/**
 * Read `--paths a,b` and/or `--paths-file <path|->` (a JSON array of path
 * strings, so commas and long lists round-trip) into one declaration list.
 */
function declaredOutputPathInputs({
  flags,
  fileInputs
}: {
  flags: Record<string, string | true>;
  fileInputs: Record<string, string>;
}): string[] | null {
  const inline = flags['--paths'];
  const fileContent = fileInputs['--paths-file'];
  if (inline === undefined && fileContent === undefined) return null;
  const paths: string[] = [];
  if (inline !== undefined) {
    if (typeof inline !== 'string' || inline.trim() === '') {
      throw new CliError({ message: '--paths requires a comma-separated list of output paths.' });
    }
    paths.push(
      ...inline
        .split(',')
        .map(entry => entry.trim())
        .filter(Boolean)
    );
  }
  if (fileContent !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fileContent);
    } catch {
      throw new CliError({ message: '--paths-file must contain a JSON array of path strings.' });
    }
    if (!Array.isArray(parsed) || parsed.some(entry => typeof entry !== 'string')) {
      throw new CliError({ message: '--paths-file must contain a JSON array of path strings.' });
    }
    paths.push(...(parsed as string[]));
  }
  if (paths.length === 0) {
    throw new CliError({ message: '--paths/--paths-file requires at least one output path.' });
  }
  if (paths.length > MAX_DECLARED_OUTPUT_PATHS) {
    throw new CliError({
      message: `--paths/--paths-file accepts at most ${MAX_DECLARED_OUTPUT_PATHS} paths per call.`
    });
  }
  return paths;
}

/**
 * Declarations are deliberately narrow: paths the agent knows it changed that
 * native capture could not name (shell/script/generator outputs, deletes, both
 * rename endpoints). They are recorded locally as `agent_declared` before the
 * normal ledger drain, so no raw list crosses the lifecycle request and the
 * local read shows them immediately. When local state is unavailable, the same
 * path policy feeds the existing authenticated sync endpoint directly. This is
 * not VCS reconciliation. Rejected
 * paths are reported and never block the lifecycle call.
 */
async function appendDeclaredOutputPaths({
  flags,
  fileInputs,
  active,
  runtime,
  missionId,
  objectiveRef,
  sessionKey,
  workingDirectory
}: {
  runtime: CliRuntime;
  missionId: string;
  objectiveRef: string | undefined;
  sessionKey: string | null;
  flags: Record<string, string | true>;
  fileInputs: Record<string, string>;
  active: { objectiveId: string; sessionKey: string } | undefined;
  workingDirectory: string;
}): Promise<void> {
  const paths = declaredOutputPathInputs({ flags, fileInputs });
  delete flags['--paths'];
  delete flags['--paths-file'];
  delete fileInputs['--paths-file'];
  if (paths === null) return;
  if (!sessionKey || (!active && !objectiveRef)) {
    throw new CliError({
      message:
        '--paths/--paths-file requires --session-key and --objective-id (or a cached attached session). Run protocol attach from this checkout.'
    });
  }
  const identity = {
    workingDirectory,
    objectiveId: active?.objectiveId ?? objectiveRef!,
    sessionKey
  };
  const result = active ? declareChangePaths({ ...identity, filePaths: paths }) : null;
  if (!result?.recorded) {
    const prepared = prepareDeclaredChangeEvidence({ ...identity, filePaths: paths });
    console.error(
      `[overlord] ${diagnoseObjectiveBinding(workingDirectory, identity.objectiveId)}. Submitting declared paths directly through the authenticated session. Re-run protocol attach in this checkout; check OVLD_HOME permissions if capture remains unavailable.`
    );
    for (const rejected of prepared.rejected.slice(0, 20)) {
      console.error(
        `[overlord] Ignored declared path ${JSON.stringify(rejected.path)}: ${rejected.reason}`
      );
    }
    for (let offset = 0; offset < prepared.evidence.length; offset += 25) {
      const batch = prepared.evidence.slice(offset, offset + 25);
      try {
        const response = asRecord(
          await runtime.backend.post<unknown>({
            path: '/api/protocol/sync-changes',
            body: {
              args: [],
              positional: [],
              fileInputs: {},
              externalSessionId: null,
              flags: {
                '--mission-id': missionId,
                '--objective-id': identity.objectiveId,
                '--session-key': sessionKey,
                '--changes-json': JSON.stringify(batch)
              }
            }
          })
        );
        const outcomes = Array.isArray(response.outcomes) ? response.outcomes.map(asRecord) : [];
        if (
          batch.some(
            entry =>
              !outcomes.some(
                outcome =>
                  outcome.idempotencyKey === entry.idempotencyKey &&
                  outcome.filePath === entry.filePath &&
                  (outcome.status === 'accepted' || outcome.status === 'ignored')
              )
          )
        ) {
          console.error(
            '[overlord] Some declared paths were not accepted. Retry --paths on update/deliver; no local retry copy is available.'
          );
        }
      } catch {
        console.error(
          '[overlord] Declared path synchronization failed. Retry --paths on update/deliver; no local retry copy is available.'
        );
      }
    }
    return;
  }
  for (const rejected of result.rejected.slice(0, 20)) {
    console.error(
      `[overlord] Ignored declared path ${JSON.stringify(rejected.path)}: ${rejected.reason}`
    );
  }
  if (result.rejected.length > 20) {
    console.error(`[overlord] Ignored ${result.rejected.length - 20} more declared path(s).`);
  }
}

/**
 * Resolve each `--*-file` flag independently into its canonical `fileInputs`
 * entry.
 * At most one flag may use literal `-` (true stdin); real file paths are unlimited.
 */
export async function resolveProtocolFileInputs({
  flags,
  stdin
}: {
  flags: Map<string, string | true>;
  stdin?: string;
}): Promise<{ fileInputs: Record<string, string> }> {
  const stdinFlags = PROTOCOL_FILE_FLAGS.filter(name => flagValue(flags, name) === '-');
  if (stdinFlags.length > 1) {
    throw new CliError({
      message:
        `Only one --*-file flag may read from stdin ('-') at a time, but received: ` +
        `${stdinFlags.join(', ')}. Pipe a single payload on stdin and pass the others ` +
        `as inline values or real file paths.`
    });
  }

  let stdinContent: string | undefined;
  const readStdinOnce = (): string => {
    if (stdinContent !== undefined) return stdinContent;
    if (stdin !== undefined) {
      stdinContent = stdin;
    } else if (process.stdin.isTTY) {
      stdinContent = '';
    } else {
      stdinContent = readFileSync(0, 'utf8');
    }
    return stdinContent;
  };

  const fileInputs: Record<string, string> = {};

  for (const flagName of PROTOCOL_FILE_FLAGS) {
    const filePath = flagValue(flags, flagName);
    if (!filePath) continue;
    if (filePath === '-') {
      const content = readStdinOnce();
      fileInputs[flagName] = content;
    } else {
      fileInputs[flagName] = readFileSync(filePath, 'utf8');
    }
  }

  return { fileInputs };
}

async function discoverProjectId(runtime: CliRuntime, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const projects = await listAccessibleProjects({ backend: runtime.backend });
  const first = projects[0];
  const id = asRecord(first).id;
  if (typeof id !== 'string') {
    throw new CliError({ message: 'No project found. Create one with `ovld create-project`.' });
  }
  return id;
}

export async function runProtocolCommand({
  runtime,
  subcommand,
  args,
  stdin,
  primaryCommand = 'ovld'
}: {
  runtime: CliRuntime;
  subcommand: string;
  args: string[];
  stdin?: string;
  primaryCommand?: string;
}): Promise<void> {
  const parsed = parseArgs(args);
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    const requestedSubcommand = parsed.positional[0];
    if (requestedSubcommand && !hasProtocolSubcommandHelp(requestedSubcommand)) {
      throw new CliError({
        message: `Unknown protocol subcommand: ${requestedSubcommand}\nRun \`${primaryCommand} protocol help\` for usage.`
      });
    }
    printProtocolHelp({ primaryCommand, subcommand: requestedSubcommand });
    return;
  }
  if (parsed.flags.has('--help') || args.includes('-h')) {
    if (!hasProtocolSubcommandHelp(subcommand)) {
      throw new CliError({
        message: `Unknown protocol subcommand: ${subcommand}\nRun \`${primaryCommand} protocol help\` for usage.`
      });
    }
    printProtocolHelp({ primaryCommand, subcommand });
    return;
  }

  rejectOversizedInlineJson({ flags: parsed.flags });

  const workingDirectory = process.cwd();
  const flags = Object.fromEntries(parsed.flags);
  if (subcommand === 'announcement-post' || subcommand === 'announcement-update') {
    collectAnnouncementClaimFlags({ args, flags });
  }
  const explicitMissionId = flagValue(parsed.flags, '--mission-id') ?? parsed.positional[0];
  const codexControlPlane = process.env[CONTROL_PLANE_SURFACE_ENV] === CODEX_APP_SERVER_ADAPTER_KEY;
  const nativeBinding =
    subcommand === 'attach' && codexControlPlane ? resolveCodexAttachBinding() : null;
  const requestedObjective = flagValue(parsed.flags, '--objective-id');
  const exactCodexAttach =
    nativeBinding &&
    (!explicitMissionId || explicitMissionId === nativeBinding.missionId) &&
    (!requestedObjective || requestedObjective === nativeBinding.objectiveId) &&
    !flags['--session-channel-id'] &&
    !flags['--execution-request-id'] &&
    !flags['--external-session-id'] &&
    !flags['--session-key'] &&
    !flags['--execution-target-id']
      ? nativeBinding
      : null;
  if (exactCodexAttach) {
    flags['--session-channel-id'] = exactCodexAttach.channelId;
    flags['--execution-request-id'] = exactCodexAttach.executionRequestId;
    flags['--objective-id'] = exactCodexAttach.objectiveId;
    const cached = readCachedSessionKey({
      missionId: exactCodexAttach.missionId,
      objectiveId: exactCodexAttach.objectiveId,
      workingDirectory: exactCodexAttach.workingDirectory,
      launchChannelId: exactCodexAttach.channelId
    });
    if (cached) flags['--session-key'] = cached;
  }
  const mayInheritObjective = (objectiveId: string): boolean =>
    !READ_ONLY_MISSION_SUBCOMMANDS.has(subcommand) ||
    explicitMissionId === undefined ||
    missionDisplayIdFromObjectiveRef(objectiveId) === explicitMissionId.trim();
  const retiredFlags = RETIRED_CHANGE_TRACKING_FLAGS[subcommand] ?? [];
  const suppliedRetiredFlags = retiredFlags.filter(flag => flag in flags);
  if (suppliedRetiredFlags.length > 0) {
    throw new CliError({
      message:
        `${suppliedRetiredFlags.join(', ')} ${suppliedRetiredFlags.length === 1 ? 'was' : 'were'} removed. ` +
        'Explain changes in the summary; file evidence is captured in the objective ledger. ' +
        'Declare shell/script outputs native capture missed with --paths or --paths-file.'
    });
  }
  if (
    subcommand === 'attach' &&
    typeof flags['--execution-request-id'] !== 'string' &&
    process.env.OVERLORD_EXECUTION_REQUEST_ID
  ) {
    flags['--execution-request-id'] = process.env.OVERLORD_EXECUTION_REQUEST_ID;
  }
  if (
    OBJECTIVE_SCOPED_SUBCOMMANDS.has(subcommand) &&
    typeof flags['--objective-id'] !== 'string' &&
    process.env.OVERLORD_OBJECTIVE_ID &&
    mayInheritObjective(process.env.OVERLORD_OBJECTIVE_ID)
  ) {
    flags['--objective-id'] = process.env.OVERLORD_OBJECTIVE_ID;
  }
  // The launch path prepared a session channel and exported its id. Attach is what binds that
  // channel to the session it was prepared for, so carry the id through automatically —
  // requiring the agent to pass a flag it never saw would mean the binding silently never
  // happens and the feed stays empty for the exact sessions Overlord itself launched.
  //
  // Only `OVERLORD_SESSION_CHANNEL_ID` is read here. `OVERLORD_SESSION_CHANNEL_TOKEN` is
  // deliberately not: a credential must never become a protocol flag, because flags are argv,
  // and argv is visible to every process on the machine.
  //
  // Agent-pod / `agp` launches often strip the Overlord launch exports from the agent process
  // environment even though they remain in `.overlord/tmp/launch-*.sh`. Recover the non-secret
  // channel id (and execution request id) from that script so attach still binds.
  if (subcommand === 'attach' || OBJECTIVE_SCOPED_SUBCOMMANDS.has(subcommand)) {
    const needsChannelId =
      subcommand === 'attach' && typeof flags['--session-channel-id'] !== 'string';
    const needsExecutionRequestId =
      subcommand === 'attach' && typeof flags['--execution-request-id'] !== 'string';
    const needsObjectiveId = typeof flags['--objective-id'] !== 'string';
    if (needsChannelId && process.env.OVERLORD_SESSION_CHANNEL_ID) {
      flags['--session-channel-id'] = process.env.OVERLORD_SESSION_CHANNEL_ID;
    }
    if (
      (needsChannelId && typeof flags['--session-channel-id'] !== 'string') ||
      (needsExecutionRequestId && typeof flags['--execution-request-id'] !== 'string') ||
      needsObjectiveId
    ) {
      const missionHint =
        (typeof explicitMissionId === 'string' && explicitMissionId.trim()
          ? explicitMissionId.trim()
          : null) ??
        process.env.MISSION_ID ??
        process.env.OVERLORD_MISSION_ID ??
        null;
      if (missionHint && !(codexControlPlane && subcommand === 'attach')) {
        const recovered = recoverLaunchBootstrapFromProjectTmp({
          workingDirectory,
          missionId: missionHint
        });
        if (needsChannelId && recovered.sessionChannelId) {
          flags['--session-channel-id'] = recovered.sessionChannelId;
        }
        if (needsExecutionRequestId && recovered.executionRequestId) {
          flags['--execution-request-id'] = recovered.executionRequestId;
        }
        if (
          needsObjectiveId &&
          recovered.objectiveId &&
          mayInheritObjective(recovered.objectiveId)
        ) {
          flags['--objective-id'] = recovered.objectiveId;
        }
      }
    }
  }

  // An objective display id already names its mission (`coo:756.k7xm` ->
  // `coo:756`), so an agent that reconnects holding only the objective it was
  // launched for can address every subcommand with it. Fill `--mission-id` in
  // here rather than leaving it to the backend so the local paths below —
  // session-key cache and objective ledger both require the exact objective.
  const objectiveRef =
    typeof flags['--objective-id'] === 'string' ? flags['--objective-id'] : undefined;
  const missionId =
    explicitMissionId ?? missionDisplayIdFromObjectiveRef(objectiveRef) ?? undefined;
  if (missionId && typeof flags['--mission-id'] !== 'string') {
    flags['--mission-id'] = missionId;
  }

  // Native hook mode: the harness's own payload on stdin, decoded by the connector codec. The
  // Claude `mcp_tool` hooks spawn exactly this command, so the CLI fallback and the MCP path share
  // one implementation. Prints only JSON whose `hookOutput` is the harness answer, or with
  // `--hook-output` exactly that answer on one line, so a shell hook can pass it through without
  // a JSON parser (Antigravity command hooks).
  const hookAgent = flagValue(parsed.flags, '--agent');
  const hookPayloadFile = flagValue(parsed.flags, '--payload-file');
  if (subcommand === 'hook-event' && hookAgent && hookPayloadFile) {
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
    return;
  }

  const { fileInputs } = await resolveProtocolFileInputs({
    flags: parsed.flags,
    stdin
  });
  let explicitSyncIdentity:
    | { objectiveId: string; sessionKey: string; batchEvidence: Set<string> }
    | undefined;

  // Local-only: reduce a connector post-tool payload into direct path evidence.
  // There is no backend call and no worktree scan on this latency-sensitive path.
  if (subcommand === 'capture-change') {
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
    return;
  }

  // CLI-local objective evidence read (`LocalObjectiveChangesDto`). It drains
  // every locally known ledger of the addressed objective, snapshots synced and
  // pending rows before any finalization can remove a ledger, then retires
  // fully synchronized delivered sessions. It never reaches a backend read,
  // never inspects or classifies the shared worktree, and never claims to be
  // complete cross-device history: that is Protocol `objective-changes`.
  if (subcommand === 'changes') {
    if (!objectiveRef) {
      throw new CliError({
        message: 'Usage: ovld protocol changes --objective-id <id> [--mission-id <id>]'
      });
    }
    if (!missionId) {
      throw new CliError({
        message:
          'Mission scope is required when --objective-id is not a mission-qualified display id.'
      });
    }
    const objectiveMission = missionDisplayIdFromObjectiveRef(objectiveRef);
    if (objectiveMission && missionId.includes(':') && objectiveMission !== missionId.trim()) {
      throw new CliError({
        message: `Objective ${objectiveRef} does not belong to mission ${missionId}.`
      });
    }
    const objectiveSessions = readObjectiveSessions({
      workingDirectory,
      objectiveId: objectiveRef
    }).filter(
      entry =>
        !missionId.includes(':') ||
        !entry.missionId.includes(':') ||
        entry.missionId === missionId.trim()
    );
    const explicitSessionKey =
      typeof flags['--session-key'] === 'string' ? flags['--session-key'].trim() : undefined;
    if (
      explicitSessionKey &&
      !objectiveSessions.some(entry => entry.sessionKey === explicitSessionKey)
    ) {
      throw new CliError({
        message: `--session-key does not identify a local session of objective ${objectiveRef} in this working directory.`
      });
    }
    let syncFailed = false;
    for (const entry of objectiveSessions) {
      const result = await syncObjectiveLedger({
        runtime,
        workingDirectory,
        missionId,
        sessionKey: entry.sessionKey,
        active: entry
      });
      if (result.warning) syncFailed = true;
    }
    const snapshots = objectiveSessions.flatMap((entry): ChangeLedgerSnapshot[] => {
      const snapshot = readChangeLedgerSnapshot({
        workingDirectory,
        objectiveId: entry.objectiveId,
        sessionKey: entry.sessionKey
      });
      return snapshot ? [snapshot] : [];
    });
    const local = buildLocalObjectiveChanges({
      objectiveId: objectiveSessions[0]?.objectiveId ?? objectiveRef,
      snapshots,
      syncFailed,
      unavailableDiagnosis: diagnoseObjectiveBinding(workingDirectory, objectiveRef)
    });
    if (local.coverage === 'unavailable') {
      console.error(
        `[overlord] ${local.capture.healthCodes[0]}. Run protocol attach for this objective in this checkout and check OVLD_HOME permissions. Explicit --paths with a valid session key can still synchronize declarations.`
      );
    }
    for (const entry of objectiveSessions.filter(candidate => candidate.deliveryPendingSync)) {
      const stillUnsynced = readUnsyncedChangeEvidence({
        workingDirectory,
        objectiveId: entry.objectiveId,
        sessionKey: entry.sessionKey
      });
      if (stillUnsynced.length > 0) continue;
      const finalized = finalizeActiveSession({
        workingDirectory,
        objectiveId: entry.objectiveId,
        sessionKey: entry.sessionKey
      });
      if (finalized) {
        clearCachedSessionKey({
          missionId,
          workingDirectory,
          objectiveId: objectiveRef,
          sessionKey: entry.sessionKey
        });
      }
    }
    if (readActiveSessions(workingDirectory).length === 0) {
      clearActiveMissionPointer(workingDirectory);
    }
    printJson(local);
    return;
  }

  // Session-key cache: when a command that needs a session key is missing the
  // flag, fall back to the key cached at attach for this (workingDir, mission).
  // An explicit --session-key always wins.
  if (
    SESSION_KEY_SUBCOMMANDS.has(subcommand) &&
    missionId &&
    objectiveRef &&
    (typeof flags['--session-key'] !== 'string' || flags['--session-key'].trim() === '')
  ) {
    const cached = readCachedSessionKey({
      missionId,
      workingDirectory,
      objectiveId: objectiveRef
    });
    if (cached) flags['--session-key'] = cached;
  }

  // `sync-changes` is a retryable local-ledger drain. The normal agent never
  // writes this payload: the CLI supplies at most 25 unsynced metadata-only
  // entries and retains anything the server does not accept for a later retry.
  if (subcommand === 'sync-changes' && missionId) {
    const sessionKey = typeof flags['--session-key'] === 'string' ? flags['--session-key'] : null;
    const active = sessionKey
      ? readActiveSessions(workingDirectory).find(entry => entry.sessionKey === sessionKey)
      : undefined;
    if (!sessionKey || !active) {
      throw new CliError({
        message: 'sync-changes requires an attached objective session in this working directory.'
      });
    }
    const unsynced = readUnsyncedChangeEvidence({
      workingDirectory,
      objectiveId: active.objectiveId,
      sessionKey
    });
    if (
      typeof flags['--changes-json'] !== 'string' &&
      typeof flags['--changes-file'] !== 'string'
    ) {
      flags['--changes-json'] = JSON.stringify(unsynced.slice(0, 25));
    }
    const suppliedEvidence = changeBatchEvidenceIdentities(
      typeof flags['--changes-json'] === 'string'
        ? flags['--changes-json']
        : fileInputs['--changes-file'],
      unsynced
    );
    explicitSyncIdentity = {
      objectiveId: active.objectiveId,
      sessionKey,
      batchEvidence: suppliedEvidence
    };
  }

  const scratchDir = process.env.OVERLORD_TMPDIR?.trim();
  const inheritedScratchName =
    scratchDir && isSessionScratchDir(workingDirectory, scratchDir)
      ? path.basename(scratchDir)
      : undefined;
  // Repair the inherited path for a harness whose first delivery ran an older CLI.
  if (scratchDir && inheritedScratchName && subcommand === 'resume-follow-up') {
    ensureHarnessScratchDir(workingDirectory, scratchDir);
  }
  const isActiveSessionScratch = sessionLivenessCheck(readActiveSessions(workingDirectory));
  pruneStaleProjectTmp({
    workingDirectory,
    isSessionLive: name => name === inheritedScratchName || isActiveSessionScratch(name)
  });

  // Retry identity is fixed and saved before anything is sent (ADR 0075), from
  // the request as the caller wrote it, before local evidence is appended.
  const attemptKind = attemptKindFor(subcommand);
  const attempt = attemptKind
    ? prepareOperationAttempt({
        kind: attemptKind,
        flags,
        fileInputs,
        positional: parsed.positional,
        backendUrl: runtime.backend.baseUrl
      })
    : null;

  let lifecycleActive: { missionId: string; objectiveId: string; sessionKey: string } | undefined;
  if ((subcommand === 'deliver' || subcommand === 'update') && missionId) {
    const sessionKey = typeof flags['--session-key'] === 'string' ? flags['--session-key'] : null;
    const active = sessionKey
      ? readActiveSessions(workingDirectory).find(entry => entry.sessionKey === sessionKey)
      : undefined;
    lifecycleActive = active;
    await appendDeclaredOutputPaths({
      flags,
      fileInputs,
      active,
      workingDirectory,
      runtime,
      missionId,
      objectiveRef,
      sessionKey
    });
    if (sessionKey && active) {
      await syncObjectiveLedger({ runtime, workingDirectory, missionId, sessionKey, active });
    }
  }

  // Hosted backends cannot walk the agent machine's filesystem for discovery.
  if (subcommand === 'discover-project' && !isLoopbackBackendUrl(runtime.backend.baseUrl)) {
    const discovery = await discoverProjectOnClient({
      backend: runtime.backend,
      workingDirectory: flagValue(parsed.flags, '--directory') ?? workingDirectory,
      projectId: flagValue(parsed.flags, '--project-id')
    });
    printJson(discovery);
    return;
  }

  if (
    (subcommand === 'attach' ||
      subcommand === 'load-context' ||
      subcommand === 'resume-follow-up') &&
    typeof flags['--execution-target-id'] !== 'string'
  ) {
    const preferredTargetId = await resolvePreferredExecutionTargetId({ backend: runtime.backend });
    if (preferredTargetId) {
      flags['--execution-target-id'] = preferredTargetId;
    }
  }

  // Capture binding is configuration evidence only: the capture hook selects an
  // objective solely from OVERLORD_OBJECTIVE_ID, so a session whose launch env
  // does not name this objective cannot be captured. A bound attach never claims
  // that a hook is installed or has run. When the env names the objective in a
  // different form, the binding is resolved against the attach response below.
  const launchObjectiveEnv = process.env.OVERLORD_OBJECTIVE_ID?.trim() || undefined;
  if (subcommand === 'attach') {
    delete flags['--capture-binding'];
    if (!launchObjectiveEnv) flags['--capture-binding'] = 'unbound';
    else if (objectiveRef?.trim() === launchObjectiveEnv) flags['--capture-binding'] = 'bound';
  }

  const protocolBody = {
    args,
    positional: parsed.positional,
    flags,
    fileInputs,
    externalSessionId:
      exactCodexAttach?.rootThreadId ??
      flagValue(parsed.flags, '--external-session-id') ??
      (codexControlPlane && subcommand === 'attach'
        ? undefined
        : resolveNativeSessionId({
            explicit: undefined,
            agent: flagValue(parsed.flags, '--agent') ?? 'unknown',
            missionId: missionId ?? 'unknown',
            workingDirectory,
            objectiveId: objectiveRef
          }))
  };

  const protocolPath = `/api/protocol/${encodeURIComponent(subcommand)}`;
  let result: unknown;
  try {
    result = await runtime.backend.post<unknown>({
      path: protocolPath,
      body: protocolBody
    });
  } catch (error) {
    if (attempt) {
      settleFailedAttempt(attempt, error);
      const refusal = finalizationErrorOutput(error);
      if (refusal) printJson(refusal);
    }
    // Agent-pod / `agp` recovers OVERLORD_EXECUTION_REQUEST_ID from the launch
    // script. If the runner already cleared that request, attach would otherwise
    // fail before writeActiveSession, and the objective capture hook would stay inert.
    if (
      subcommand === 'attach' &&
      typeof flags['--execution-request-id'] === 'string' &&
      isUnlinkableExecutionRequestError(error)
    ) {
      delete flags['--execution-request-id'];
      result = await runtime.backend.post<unknown>({
        path: protocolPath,
        body: { ...protocolBody, flags }
      });
    } else {
      // A stale summary base rejected the whole delivery. Print the fresh
      // baseline on stdout so the agent can rewrite and deliver again.
      const conflict = missionSummaryConflictOutput(error);
      if (conflict) printJson(conflict);
      // A draft refusal (ADR 0078) carries the fresh draft and revision; print it
      // so the agent rebases instead of guessing.
      const draftRefusal = reportDraftErrorOutput(error);
      if (draftRefusal) printJson(draftRefusal);
      const boardRefusal = subcommand.startsWith('announcement-')
        ? announcementErrorOutput(error)
        : null;
      if (boardRefusal) printJson(boardRefusal);
      throw error;
    }
  }

  if (attempt) markAttemptAccepted(attempt, result);
  const resultRecord = asRecord(result);
  if (exactCodexAttach && flags['--execution-request-id'] === exactCodexAttach.executionRequestId) {
    const attachedSession = asRecord(resultRecord.session);
    const attachedObjective = asRecord(resultRecord.objective);
    if (
      typeof attachedSession.id === 'string' &&
      typeof resultRecord.sessionKey === 'string' &&
      attachedObjective.displayId === exactCodexAttach.objectiveId
    ) {
      writeCachedSessionKey({
        missionId: exactCodexAttach.missionId,
        objectiveId: exactCodexAttach.objectiveId,
        workingDirectory: exactCodexAttach.workingDirectory,
        launchChannelId: exactCodexAttach.channelId,
        sessionKey: resultRecord.sessionKey
      });
      writeCodexAttachReceipt(exactCodexAttach.channelId, attachedSession.id);
    }
  }

  if (subcommand === 'sync-changes' && missionId && explicitSyncIdentity) {
    const outcomes = asRecord(resultRecord).outcomes;
    if (Array.isArray(outcomes)) {
      const accepted = new Map<string, ChangeEvidenceIdentity>(
        outcomes.flatMap(outcome => {
          const record = asRecord(outcome);
          if (
            (record.status !== 'accepted' && record.status !== 'ignored') ||
            typeof record.idempotencyKey !== 'string' ||
            typeof record.filePath !== 'string'
          ) {
            return [];
          }
          const identity = {
            idempotencyKey: record.idempotencyKey,
            filePath: record.filePath
          };
          const key = changeEvidenceIdentityKey(identity);
          return explicitSyncIdentity?.batchEvidence.has(key) ? [[key, identity] as const] : [];
        })
      );
      const active = readActiveSessions(workingDirectory).find(
        entry =>
          entry.objectiveId === explicitSyncIdentity?.objectiveId &&
          entry.sessionKey === explicitSyncIdentity?.sessionKey
      );
      if (active && accepted.size > 0) {
        markChangeEvidenceSynced({
          workingDirectory,
          objectiveId: active.objectiveId,
          sessionKey: active.sessionKey,
          evidence: [...accepted.values()]
        });
      }
    }
  }
  if (typeof resultRecord.sessionKey === 'string') {
    printKeyValue({ SESSION_KEY: resultRecord.sessionKey });
    // Persist the freshly minted key so subsequent commands in other shells for
    // this (workingDir, mission) can auto-resolve it without --session-key.
    if (missionId) {
      const attachedObjective = asRecord(resultRecord.objective);
      const attachedObjectiveId =
        (typeof attachedObjective.displayId === 'string' && attachedObjective.displayId.trim()) ||
        (typeof attachedObjective.id === 'string' && attachedObjective.id.trim()) ||
        // `connect` returns a flat result rather than the full objective record.
        (typeof resultRecord.objectiveDisplayId === 'string' &&
          resultRecord.objectiveDisplayId.trim()) ||
        (typeof resultRecord.objectiveId === 'string' && resultRecord.objectiveId.trim()) ||
        objectiveRef ||
        null;
      const objectiveAliases = new Set(
        [
          attachedObjectiveId,
          typeof attachedObjective.id === 'string' ? attachedObjective.id.trim() : null,
          typeof attachedObjective.displayId === 'string'
            ? attachedObjective.displayId.trim()
            : null,
          objectiveRef ?? null
        ].filter((value): value is string => Boolean(value))
      );
      for (const objectiveAlias of objectiveAliases) {
        writeCachedSessionKey({
          missionId,
          workingDirectory,
          sessionKey: resultRecord.sessionKey,
          objectiveId: objectiveAlias
        });
      }
      // Index this harness conversation so its hooks can find the binding without a launch
      // environment. A lookup alias only: the session key stays in the cache written above.
      const explicitNativeId =
        typeof flags['--external-session-id'] === 'string'
          ? flags['--external-session-id'].trim()
          : '';
      const explicitAgent = flagValue(parsed.flags, '--agent');
      const nativeSession =
        explicitNativeId && explicitAgent
          ? { agent: explicitAgent, nativeSessionId: explicitNativeId }
          : harnessNativeSession();
      if (
        nativeSession &&
        attachedObjectiveId &&
        (subcommand === 'attach' || subcommand === 'connect' || subcommand === 'resume-follow-up')
      ) {
        writeNativeSessionIndex({
          ...nativeSession,
          workingDirectory,
          missionId,
          objectiveId: attachedObjectiveId
        });
      }
      // Store the exact objective binding used by capture-change. The hook must
      // still supply this objective; cwd never chooses an entry.
      if ((subcommand === 'attach' || subcommand === 'resume-follow-up') && attachedObjectiveId) {
        const objectiveIdentity =
          (typeof attachedObjective.id === 'string' && attachedObjective.id.trim()) ||
          attachedObjectiveId;
        const bound = writeActiveSession({
          workingDirectory,
          missionId,
          objectiveId: objectiveIdentity,
          objectiveAliases: [...objectiveAliases],
          sessionKey: resultRecord.sessionKey
        });
        if (!bound) {
          console.error(
            `[overlord] Attach succeeded, but native file capture is unavailable: ${diagnoseObjectiveBinding(workingDirectory, objectiveIdentity)}. Check OVLD_HOME storage/permissions and re-run attach in this checkout. Explicit --paths can still synchronize through the session key.`
          );
        }
        if (bound) {
          recordChangeLedgerBinding({
            workingDirectory,
            objectiveId: objectiveIdentity,
            sessionKey: resultRecord.sessionKey,
            bindingState:
              launchObjectiveEnv &&
              (launchObjectiveEnv === objectiveIdentity || objectiveAliases.has(launchObjectiveEnv))
                ? 'bound'
                : 'unbound'
          });
        }
      }
    }
  }

  // Attach / connect / resume: retain the local mission identity needed by
  // agent-session binding and edit-attribution paths.
  if (subcommand === 'attach' || subcommand === 'connect' || subcommand === 'resume-follow-up') {
    const missionRecord = asRecord(resultRecord.mission);
    // Prefer the response display id, then the caller-supplied --mission-id
    // (often already a display id like coo:502), and only then the UUID.
    const displayId =
      (typeof missionRecord.displayId === 'string' && missionRecord.displayId.trim()) ||
      (typeof missionId === 'string' && missionId.trim()) ||
      (typeof resultRecord.missionId === 'string' && resultRecord.missionId.trim()) ||
      '';
    const title = typeof missionRecord.title === 'string' ? missionRecord.title : undefined;
    const pointerMissionId =
      (typeof missionRecord.id === 'string' && missionRecord.id.trim()) ||
      (typeof resultRecord.missionId === 'string' && resultRecord.missionId.trim()) ||
      displayId;
    if (displayId) {
      writeActiveMissionPointer({
        workingDirectory,
        missionId: pointerMissionId,
        displayId,
        title
      });
    }
  }

  // The session ends at deliver only after its exact ledger is fully synced.
  // Failed ledger cleanup retains the binding and cache for `changes` retries.
  if (subcommand === 'deliver' && missionId) {
    const deliveredSessionKey =
      typeof flags['--session-key'] === 'string' ? flags['--session-key'] : undefined;
    const deliveredEntry = deliveredSessionKey
      ? readActiveSessions(workingDirectory).find(entry => entry.sessionKey === deliveredSessionKey)
      : undefined;
    const deliveredActive = deliveredSessionKey ? (deliveredEntry ?? lifecycleActive) : undefined;
    const finalized =
      deliveredActive && deliveredSessionKey
        ? finalizeActiveSession({
            workingDirectory,
            objectiveId: deliveredActive.objectiveId,
            sessionKey: deliveredSessionKey
          })
        : true;
    if (finalized) {
      clearCachedSessionKey({
        missionId,
        workingDirectory,
        objectiveId: objectiveRef,
        sessionKey: deliveredSessionKey ?? null
      });
      const nativeSession = harnessNativeSession();
      if (nativeSession) {
        removeNativeSessionIndex({
          ...nativeSession,
          objectiveIds: [
            ...(deliveredEntry?.objectiveAliases ?? []),
            ...(deliveredActive?.objectiveId ? [deliveredActive.objectiveId] : []),
            ...(objectiveRef ? [objectiveRef] : [])
          ]
        });
      }
      // The briefing is disposable. The harness still exports its scratch path.
      removeLaunchBriefing(
        workingDirectory,
        deliveredBriefingPath({
          workingDirectory,
          objectiveAliases: deliveredEntry?.objectiveAliases ?? [],
          missionId
        })
      );
      if (readActiveSessions(workingDirectory).length === 0) {
        clearActiveMissionPointer(workingDirectory);
      }
    }
  }
  if (typeof resultRecord.missionId === 'string') {
    printKeyValue({ MISSION_ID: resultRecord.missionId });
  }

  // Make attachment URLs absolute by prepending the backend base URL so agents
  // can use them directly with curl without guessing the backend address.
  if (subcommand === 'attachment-download-url') {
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
        return;
      }
      printJson({ ...resultRecord, url: `${runtime.backend.baseUrl}${relUrl}` });
      return;
    }
  }
  if (subcommand === 'attachment-list' && Array.isArray(result)) {
    const baseUrl = runtime.backend.baseUrl;
    const enhanced = result.map(entry => {
      const rec = asRecord(entry);
      const relUrl = rec.url;
      return typeof relUrl === 'string' && relUrl.startsWith('/')
        ? { ...rec, url: `${baseUrl}${relUrl}` }
        : rec;
    });
    printJson(enhanced);
    return;
  }

  printJson(result);
}

export async function runManagementCommand({
  runtime,
  command,
  rest
}: {
  runtime?: CliRuntime;
  command: string;
  rest: string[];
}): Promise<void> {
  if (!runtime) throw new CliError({ message: `Command requires a backend: ${command}` });

  const parsed = parseArgs(rest);
  const json = flagBoolean(parsed.flags, '--json');

  switch (command) {
    case 'create-project': {
      const name = flagValue(parsed.flags, '--name') ?? parsed.positional.join(' ');
      if (!name) throw new CliError({ message: 'Missing --name' });
      const project = await runtime.backend.post<unknown>({
        path: '/api/projects',
        body: { name }
      });
      const projectId = asRecord(project).id;
      if (!flagBoolean(parsed.flags, '--no-directory') && typeof projectId === 'string') {
        const directory = flagValue(parsed.flags, '--directory') ?? process.cwd();
        const resource = await runtime.backend.post({
          path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
          body: {
            directoryPath: directory,
            isPrimary: true
          }
        });
        const createdName = asRecord(project).name;
        writeProjectJsonFromResource({
          directory,
          projectId,
          projectName: typeof createdName === 'string' ? createdName : null,
          resource
        });
      }
      if (json) printJson({ project });
      else
        console.log(
          `Created project ${asRecord(project).name ?? name} (${projectId ?? 'unknown'})`
        );
      return;
    }
    case 'org-setup': {
      await runOrgSetupCommand({ runtime, parsed });
      return;
    }
    case 'add-cwd': {
      const directory = flagValue(parsed.flags, '--directory') ?? process.cwd();
      const existingLinks = readProjectJsonLinks(path.join(directory, '.overlord', 'project.json'));
      let projectId = flagValue(parsed.flags, '--project-id');
      if (!projectId) {
        const allProjects = await listAccessibleProjects({ backend: runtime.backend });
        const projects = allProjects.filter(project => project.status !== 'archived');
        if (projects.length === 0) {
          throw new CliError({
            message: 'No project found. Create one with `ovld create-project`.'
          });
        }
        if (process.stdin.isTTY) {
          const chosen = await promptForProject({ projects, directoryPath: directory });
          if (!chosen) {
            console.log('Cancelled. No changes made.');
            return;
          }
          projectId = chosen.id;
        } else {
          projectId = projects[0]?.id;
        }
      }
      if (!projectId) throw new CliError({ message: 'No project selected.' });
      const matchingLink = existingLinks.find(link => link.projectId === projectId);
      const resourceKey =
        flagValue(parsed.flags, '--key') ??
        matchingLink?.resourceKey ??
        existingLinks[0]?.resourceKey;
      const resource = await runtime.backend.post({
        path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
        body: {
          directoryPath: directory,
          ...(resourceKey ? { resourceKey } : {}),
          isPrimary: flagValue(parsed.flags, '--primary') !== 'false',
          ...resourceAccessModeBody(flagValue(parsed.flags, '--access')),
          ...workspaceResourceIdBody(flagValue(parsed.flags, '--workspace-resource-id'))
        }
      });
      writeProjectJsonFromResource({ directory, projectId, resource });
      if (json) printJson({ resource });
      else console.log(`Linked ${directory} to project ${projectId}`);
      return;
    }
    case 'add-url': {
      const sourceUrl = flagValue(parsed.flags, '--url');
      if (!sourceUrl) throw new CliError({ message: 'Missing --url <git-url>' });
      const projectId = flagValue(parsed.flags, '--project-id');
      if (!projectId) throw new CliError({ message: 'Missing --project-id for URL resources.' });
      const resource = await runtime.backend.post({
        path: `/api/projects/${encodeURIComponent(projectId)}/resources`,
        body: {
          sourceUrl,
          resourceKey: flagValue(parsed.flags, '--key'),
          isPrimary: flagValue(parsed.flags, '--primary') !== 'false',
          ...resourceAccessModeBody(flagValue(parsed.flags, '--access')),
          ...workspaceResourceIdBody(flagValue(parsed.flags, '--workspace-resource-id'))
        }
      });
      if (json) printJson({ resource });
      else console.log(`Linked ${sourceUrl} to project ${projectId}`);
      return;
    }
    case 'add-et': {
      // Announce the acting machine as an execution target, independent of any
      // launch/claim/resource-linking activity. Routes through the parentless
      // `register-target` protocol handler; the backend client attaches this
      // device's fingerprint/label headers automatically, so the server
      // provisions (or reuses) the target for THIS machine.
      const name = flagValue(parsed.flags, '--name') ?? parsed.positional.join(' ');
      const protocolFlags: Record<string, string> = {};
      if (name) protocolFlags['--name'] = name;
      const workspaceId = flagValue(parsed.flags, '--workspace-id');
      if (workspaceId) protocolFlags['--workspace-id'] = workspaceId;

      const result = await runtime.backend.post<unknown>({
        path: '/api/protocol/register-target',
        body: { args: rest, positional: parsed.positional, flags: protocolFlags, fileInputs: {} }
      });
      const record = asRecord(result);

      if (record.status === 'workspace_selection_required') {
        if (json) {
          printJson({ result });
        } else {
          const workspaces = Array.isArray(record.workspaces) ? record.workspaces : [];
          console.log(
            'You belong to more than one workspace. Re-run with --workspace-id set to one of:'
          );
          for (const entry of workspaces) {
            const ws = asRecord(entry);
            console.log(`  - ${ws.name ?? ws.id} (${ws.slug ?? ws.id})`);
          }
        }
        return;
      }

      if (json) {
        printJson({ result });
      } else {
        const target = asRecord(record.executionTarget);
        const ws = asRecord(record.workspace);
        console.log(
          `Registered execution target ${target.label ?? name ?? ''} ` +
            `(${target.executionTargetId ?? 'unknown'}) in workspace ${ws.name ?? ws.id ?? ''}`
        );
      }
      return;
    }
    case 'create':
    case 'prompt': {
      const objectivesJson = flagValue(parsed.flags, '--objectives-json');
      for (const [retired, replacement] of [
        ['--objective', '--objective-instructions'],
        ['--objective-description', '--objective-summary']
      ] as const) {
        if (flagValue(parsed.flags, retired) !== undefined) {
          throw new CliError({
            message: `${retired} is now ${replacement}. --objective-instructions is the complete brief for the executing agent; --objective-summary is a short overview for people.`
          });
        }
      }
      const objective =
        parsed.positional.join(' ') ||
        flagValue(parsed.flags, '--objective-instructions') ||
        flagValue(parsed.flags, '--prompt');
      const projectId = await discoverProjectId(runtime, flagValue(parsed.flags, '--project-id'));
      const autoAdvance = flagOptionalBoolean({
        flags: parsed.flags,
        name: '--auto-advance',
        negatedName: '--no-auto-advance'
      });
      // `--agent` already names the launching agent on `ovld prompt`, so the
      // objective's own launch selection gets an explicit flag pair. It seeds
      // only items that name no agent of their own.
      const objectiveAgent = flagValue(parsed.flags, '--objective-agent')?.trim() || undefined;
      const objectiveModel = flagValue(parsed.flags, '--objective-model')?.trim() || undefined;
      const objectiveReasoningEffort =
        flagValue(parsed.flags, '--objective-reasoning-effort')?.trim() || undefined;
      if ((objectiveModel || objectiveReasoningEffort) && !objectiveAgent) {
        throw new CliError({
          message: '--objective-model and --objective-reasoning-effort require --objective-agent'
        });
      }
      // A per-item selection is the more specific statement of intent, so the
      // flags fill in only what the item left unsaid.
      const withAgentSelection = (item: CreateObjectiveInput): CreateObjectiveInput =>
        objectiveAgent && !item.agent
          ? {
              ...item,
              agent: objectiveAgent,
              model: item.model ?? objectiveModel ?? null,
              ...((item.reasoningEffort === null || item.reasoningEffort === undefined) &&
              objectiveReasoningEffort !== undefined
                ? { reasoningEffort: objectiveReasoningEffort }
                : {})
            }
          : item;
      const parsedObjectives = objectivesJson
        ? (JSON.parse(objectivesJson) as CreateObjectiveInput[])
        : null;
      const objectives = parsedObjectives
        ? parsedObjectives.map(item =>
            withAgentSelection({
              ...item,
              ...(item.autoAdvance === undefined && autoAdvance !== undefined
                ? { autoAdvance }
                : {})
            })
          )
        : objective
          ? [
              withAgentSelection({
                instructions: objective,
                title: flagValue(parsed.flags, '--title') ?? null,
                ...(flagValue(parsed.flags, '--objective-summary') !== undefined
                  ? { summary: flagValue(parsed.flags, '--objective-summary') }
                  : {}),
                ...(autoAdvance !== undefined ? { autoAdvance } : {}),
                ...(flagValue(parsed.flags, '--resource')
                  ? { resourceKey: flagValue(parsed.flags, '--resource') }
                  : {})
              })
            ]
          : [];
      const first = objectives[0];
      if (!first) {
        throw new CliError({
          message: objectivesJson
            ? 'objectives-json must contain at least one objective'
            : 'Missing objective prompt text'
        });
      }

      // REST returns no warnings, so flag a likely or possible
      // instructions/summary swap here (objective_fields_swapped). It never
      // blocks the create.
      for (const [index, item] of objectives.entries()) {
        if (typeof item.summary !== 'string' || typeof item.instructions !== 'string') continue;
        const placement = assessObjectiveSummaryPlacement({
          instructions: item.instructions,
          summary: item.summary
        });
        if (placement.verdict === 'warn') {
          const label = objectives.length > 1 ? `objectives[${index}]` : 'objective';
          console.error(`Warning (objective_fields_swapped, ${label}): ${placement.message}`);
        }
      }

      const title = flagValue(parsed.flags, '--title') ?? first.title ?? first.instructions;
      const mission = await runtime.backend.post<unknown>({
        path: '/api/missions',
        body: {
          projectId,
          title,
          objectives
        }
      });
      if (objectivesJson) {
        const missionObjectives = asRecord(mission).objectives;
        if (Array.isArray(missionObjectives) && missionObjectives.length !== objectives.length) {
          throw new CliError({
            message: `Backend created ${missionObjectives.length} objective(s), expected ${objectives.length}`
          });
        }
      }
      if (command === 'prompt') {
        const objectiveId = firstObjectiveId(mission);
        if (objectiveId) {
          const createdObjectives = asRecord(mission).objectives;
          const created = asRecord(Array.isArray(createdObjectives) ? createdObjectives[0] : null);
          const launchAgent = flagValue(parsed.flags, '--agent') ?? first.agent ?? 'unknown';
          const sameSelection =
            typeof first.agent === 'string' && launchAgent === created.assignedAgent;
          await runtime.backend.post({
            path: `/api/objectives/${encodeURIComponent(objectiveId)}/launch`,
            body: {
              agent: launchAgent,
              ...(sameSelection && typeof created.model === 'string'
                ? { model: created.model }
                : {}),
              ...(sameSelection && typeof created.reasoningEffort === 'string'
                ? { reasoningEffort: created.reasoningEffort }
                : {})
            }
          });
        }
      }
      if (json) printJson(mission);
      else {
        console.log(`Created mission ${missionDisplayId(mission)}`);
        for (const line of createdObjectiveLines(mission)) console.log(line);
      }
      return;
    }
    case 'attach':
    case 'execution': {
      const objectiveRef = flagValue(parsed.flags, '--objective-id');
      const missionId =
        (command === 'attach'
          ? (parsed.positional[0] ?? flagValue(parsed.flags, '--mission-id'))
          : flagValue(parsed.flags, '--mission-id')) ??
        missionDisplayIdFromObjectiveRef(objectiveRef);
      const explicitAgent = parsed.positional[1] ?? flagValue(parsed.flags, '--agent');
      if (!missionId) {
        throw new CliError({
          message: `Usage: ovld ${command} <missionId> [agent] (or --objective-id <mission-display-id>.<key>)`
        });
      }
      const mission = await runtime.backend.get<unknown>(
        `/api/missions/${encodeURIComponent(missionId)}`
      );
      const objectiveId = objectiveRef
        ? objectiveIdForRef(mission, objectiveRef)
        : queueableObjectiveId(mission);
      if (!objectiveId)
        throw new CliError({ message: `No launchable objective found for ${missionId}` });
      // Honor an explicit agent; otherwise reuse the agent already stored on the
      // objective (the db is the source of truth) so launching never overrides the
      // chosen agent, and fall back to the configured default rather than codex.
      const agent =
        explicitAgent ?? objectiveAssignedAgent(mission, objectiveId) ?? loadConfig().defaultAgent;
      const request = await runtime.backend.post({
        path: `/api/objectives/${encodeURIComponent(objectiveId)}/launch`,
        body: {
          agent,
          model: flagValue(parsed.flags, '--model'),
          reasoningEffort: flagValue(parsed.flags, '--thinking')
        }
      });
      if (json) printJson({ request });
      else console.log(`Delegated ${agent} for ${missionDisplayId(mission)}`);
      return;
    }
    case 'launch':
    case 'restart':
    case 'run':
    case 'connect':
    case 'resume': {
      const agent =
        command === 'run' || command === 'connect' || command === 'resume'
          ? (flagValue(parsed.flags, '--agent') ??
            parsed.positional[0] ??
            loadConfig().defaultAgent)
          : parsed.positional[0];
      const objectiveRef = flagValue(parsed.flags, '--objective-id');
      // `--objective-id coo:756.k7xm` is a complete address, so a caller who was
      // handed only the objective (the reconnect case) does not need to restate
      // the mission it belongs to.
      const missionId =
        flagValue(parsed.flags, '--mission-id') ??
        parsed.positional[1] ??
        missionDisplayIdFromObjectiveRef(objectiveRef) ??
        undefined;
      if (!agent || !missionId) {
        throw new CliError({
          message: `Usage: ovld ${command} <agent> --mission-id <missionId> (or --objective-id <mission-display-id>.<key>)`
        });
      }
      const workingDirectory = flagValue(parsed.flags, '--working-directory') ?? process.cwd();
      const dryRun = flagBoolean(parsed.flags, '--dry-run');
      const mission = await runtime.backend.get<unknown>(
        `/api/missions/${encodeURIComponent(missionId)}`
      );
      const scopedRuntime: CliRuntime = runtime;
      // The mission's own workspace owns its launch settings; passing it keeps a
      // secondary-workspace launch on the same terminal profile as its runner.
      const missionWorkspaceId =
        typeof asRecord(mission).workspaceId === 'string'
          ? (asRecord(mission).workspaceId as string)
          : null;
      const terminal = await resolveTerminalLaunchSettings({
        runtime: scopedRuntime,
        flags: parsed.flags,
        workspaceId: missionWorkspaceId
      });
      const objectiveId = objectiveRef
        ? objectiveIdForRef(mission, objectiveRef)
        : resolveActiveObjectiveId(mission);
      const executionTargetId = await resolvePreferredExecutionTargetId({
        backend: scopedRuntime.backend,
        workspaceId: missionWorkspaceId
      });
      // Per-project pre-launch commands and launch env vars run/apply before the
      // agent starts. Resolved from the mission's project so a manual launch
      // behaves like a runner one.
      const missionProjectId = asRecord(mission).projectId;
      const projectLaunchSettings =
        typeof missionProjectId === 'string'
          ? await scopedRuntime.backend
              .get<unknown>(`/api/projects/${encodeURIComponent(missionProjectId)}`)
              .then(project => ({
                preLaunchCommands: parsePreLaunchCommandsValue(asRecord(project).preLaunchCommands),
                launchEnvVars: parseLaunchEnvVarsValue(asRecord(project).launchEnvVars)
              }))
              .catch(() => ({
                preLaunchCommands: [] as string[],
                launchEnvVars: {} as Record<string, string>
              }))
          : { preLaunchCommands: [] as string[], launchEnvVars: {} as Record<string, string> };
      const preLaunchCommands = projectLaunchSettings.preLaunchCommands;
      const launchEnvVars = projectLaunchSettings.launchEnvVars;
      const prepared = await prepareMissionBranch({
        runtime: scopedRuntime,
        options: {
          missionId,
          workingDirectory,
          objectiveId: objectiveId ?? undefined,
          automationEnabled: await readWorktreeBranchAutomationEnabled({
            runtime: scopedRuntime,
            workspaceId: missionWorkspaceId
          }),
          dryRun,
          overrideBranch: flagValue(parsed.flags, '--branch'),
          noWorktree: flagBoolean(parsed.flags, '--no-worktree')
        }
      });
      await recordBranchPrepared({
        runtime: scopedRuntime,
        missionId,
        branchAutomation: prepared.branchAutomation
      });

      const harnessMode = await resolveLaunchHarnessMode({
        runtime: scopedRuntime,
        agent,
        workspaceId: missionWorkspaceId,
        launchEnvVars
      });
      const result = await launchAgent({
        runtime: scopedRuntime,
        options: {
          agent,
          harnessMode,
          missionId,
          workingDirectory: prepared.workingDirectory,
          model: flagValue(parsed.flags, '--model'),
          thinking: flagValue(parsed.flags, '--thinking'),
          flags: repeatedLaunchFlags(rest, '--flag'),
          preCommand: flagValue(parsed.flags, '--pre-command'),
          preLaunchCommands: preLaunchCommands.length > 0 ? preLaunchCommands : undefined,
          launchEnvVars: Object.keys(launchEnvVars).length > 0 ? launchEnvVars : undefined,
          executionTargetId: executionTargetId ?? undefined,
          objectiveId: objectiveId ?? undefined,
          ...terminal,
          dryRun
        }
      });
      if (json || dryRun) {
        printJson({ plan: result.plan, status: result.status, signal: result.signal });
      }
      reportHarnessNotes(result);
      if (result.status && result.status !== 0) {
        throw new CliError({
          message: launchFailureMessage({
            status: result.status,
            execution: result.plan.execution,
            terminal
          })
        });
      }
      return;
    }
    case 'runner': {
      await runRunnerCommand({ runtime, parsed, json });
      return;
    }
    case 'missions': {
      const sub = parsed.positional[0];
      if (sub !== 'list') {
        throw new CliError({
          message:
            'Usage: ovld missions list [--status <csv>] [--project-id <id|slug|name>] ' +
            '[--workspace-id <id|slug|name>] [--json]'
        });
      }
      const params = new URLSearchParams();
      const query = flagValue(parsed.flags, '--query');
      // Search accepts a project the way the user says it. The REST filter is
      // UUID-only, so resolve here rather than making people look up an id.
      const projectRef = flagValue(parsed.flags, '--project-id');
      const projectId = projectRef
        ? (
            await resolveProjectByIdOrName({
              backend: runtime.backend,
              projectRef,
              workspaceRef: flagValue(parsed.flags, '--workspace-id')
            })
          ).id
        : undefined;
      const limit = flagValue(parsed.flags, '--limit');
      // `--status` filters status *types* (draft/execute/review/complete/
      // blocked/cancelled), never the project-defined status names shown on a
      // board. Names vary per project (coo:752); types do not.
      const statusTypes = (flagValue(parsed.flags, '--status') ?? '')
        .split(',')
        .map(value => value.trim())
        .filter(value => value !== '');
      if (query) params.set('q', query);
      if (projectId) params.set('projectId', projectId);
      if (statusTypes.length > 0) params.set('statusTypes', statusTypes.join(','));
      if (limit) params.set('limit', limit);
      let missions: unknown[];
      const result = await runtime.backend.get<{ missions: unknown[] }>(
        `/api/missions/search?${params}`
      );
      missions = result.missions;
      if (json) printJson({ missions });
      else {
        for (const mission of missions) {
          const record = asRecord(mission);
          console.log(
            `${record.displayId ?? record.id}\t${record.statusType ?? ''}\t${record.title ?? ''}`
          );
        }
      }
      return;
    }
    // Board columns are project-scoped (coo:752): two projects in one workspace
    // may name and order their statuses differently, so the only way to discover
    // a board's columns is to ask the project that owns them. Read-only —
    // status definitions are edited in project settings.
    case 'statuses': {
      const sub = parsed.positional[0];
      if (sub !== 'list') {
        throw new CliError({
          message: 'Usage: ovld statuses list --project-id <id|slug|name> [--json]'
        });
      }
      const projectRef = flagValue(parsed.flags, '--project-id');
      if (!projectRef) {
        throw new CliError({
          message: 'Missing --project-id (accepts a project id, slug, or name)'
        });
      }
      const project = await resolveProjectByIdOrName({
        backend: runtime.backend,
        projectRef,
        workspaceRef: flagValue(parsed.flags, '--workspace-id')
      });
      const statuses = await runtime.backend.get<unknown[]>(
        `/api/projects/${encodeURIComponent(project.id)}/statuses`
      );
      if (json) printJson({ projectId: project.id, statuses });
      else {
        for (const status of statuses) {
          const record = asRecord(status);
          const flags = [
            record.isDefault === true ? 'default' : null,
            record.isTerminal === true ? 'terminal' : null
          ]
            .filter(Boolean)
            .join(',');
          console.log(
            `${record.position ?? ''}\t${record.key ?? ''}\t${record.name ?? ''}\t${record.type ?? ''}\t${flags}`
          );
        }
      }
      return;
    }
    case 'requests': {
      const sub = parsed.positional[0];
      if (!sub) {
        const objectiveRef = flagValue(parsed.flags, '--objective-id');
        const missionId =
          flagValue(parsed.flags, '--mission-id') ?? missionDisplayIdFromObjectiveRef(objectiveRef);
        const params = new URLSearchParams();
        if (missionId) params.set('missionId', missionId);
        if (objectiveRef) params.set('objectiveId', objectiveRef);
        const query = params.size > 0 ? `?${params.toString()}` : '';
        const result = await runtime.backend.get<{ requests: unknown[] }>(
          `/api/agent-requests${query}`
        );
        if (json) printJson(result);
        else {
          for (const item of result.requests) {
            const request = asRecord(item);
            console.log(
              `${request.id}\t${request.status}\t${request.kind}\t${request.summary}\trev ${request.revision}`
            );
          }
        }
        return;
      }
      if (sub !== 'resolve') {
        throw new CliError({
          message:
            'Usage: ovld requests [--json] | ovld requests resolve <id> --revision <n> --decision allow|deny|ask [--text <text>]'
        });
      }
      const requestId = parsed.positional[1];
      const revision = Number(flagValue(parsed.flags, '--revision'));
      const decision = flagValue(parsed.flags, '--decision');
      if (
        !requestId ||
        !Number.isInteger(revision) ||
        !decision ||
        !['allow', 'deny', 'ask'].includes(decision)
      ) {
        throw new CliError({
          message:
            'Usage: ovld requests resolve <id> --revision <n> --decision allow|deny|ask [--text <text>]'
        });
      }
      const text = flagValue(parsed.flags, '--text');
      const result = await runtime.backend.post<unknown>({
        path: `/api/agent-requests/${encodeURIComponent(requestId)}/resolve`,
        body: {
          expectedRevision: revision,
          resolution: { decision, ...(text ? { text } : {}) }
        }
      });
      if (json) printJson(result);
      else {
        const record = asRecord(result);
        console.log(
          record.resolved === true
            ? 'Decision submitted.'
            : 'Request was already resolved or released.'
        );
      }
      return;
    }
    case 'inputs': {
      const sub = parsed.positional[0];
      if (!sub || sub === 'list') {
        const missionId =
          flagValue(parsed.flags, '--mission-id') ??
          parsed.positional[1] ??
          missionDisplayIdFromObjectiveRef(flagValue(parsed.flags, '--objective-id'));
        if (!missionId) {
          throw new CliError({
            message:
              'Usage: ovld inputs list --mission-id <id> [--json] | ovld inputs send --channel-id <id> --body <text> [--json]'
          });
        }
        const objectiveRef = flagValue(parsed.flags, '--objective-id');
        const params = new URLSearchParams({ missionId });
        if (objectiveRef) params.set('objectiveId', objectiveRef);
        const result = await runtime.backend.get<{ inputs: unknown[] }>(
          `/api/agent-session-inputs?${params.toString()}`
        );
        if (json) printJson(result);
        else {
          for (const item of result.inputs) {
            const input = asRecord(item);
            // deliveryLabel is the honest UI string — Cursor turn-boundary reads
            // "Queued (turn boundary)", never "Delivered".
            console.log(
              `${input.id}\t${input.deliveryLabel ?? input.status}\t${input.kind}\t${String(input.body ?? '').slice(0, 80)}`
            );
          }
        }
        return;
      }
      if (sub === 'send') {
        const channelId = flagValue(parsed.flags, '--channel-id');
        const body = flagValue(parsed.flags, '--body');
        if (!channelId || !body) {
          throw new CliError({
            message: 'Usage: ovld inputs send --channel-id <id> --body <text> [--json]'
          });
        }
        const result = await runtime.backend.post<{ input: Record<string, unknown> }>({
          path: '/api/agent-session-inputs',
          body: { channelId, body, kind: flagValue(parsed.flags, '--kind') ?? 'instruction' }
        });
        if (json) printJson(result);
        else {
          console.log(
            `Queued input ${result.input.id} (${result.input.deliveryLabel ?? result.input.status})`
          );
        }
        return;
      }
      throw new CliError({
        message:
          'Usage: ovld inputs list --mission-id <id> [--json] | ovld inputs send --channel-id <id> --body <text> [--json]'
      });
    }
    case 'mission': {
      const sub = parsed.positional[0];
      // Mission read commands take an objective display id too: it names the
      // mission, and it is the identifier an agent is most likely holding.
      const missionRef = parsed.positional[1];
      const missionId = missionRef
        ? (missionDisplayIdFromObjectiveRef(missionRef) ?? missionRef)
        : undefined;
      if (!missionId) {
        throw new CliError({
          message:
            'Usage: ovld mission context|events|deliveries|artifacts|file-changes <missionId> [--json]'
        });
      }
      const pathBySub: Record<string, string> = {
        context: `/api/missions/${encodeURIComponent(missionId)}`,
        events: `/api/missions/${encodeURIComponent(missionId)}/events`,
        artifacts: `/api/missions/${encodeURIComponent(missionId)}/artifacts`,
        'file-changes': `/api/missions/${encodeURIComponent(missionId)}/file-changes`,
        deliveries: `/api/missions/${encodeURIComponent(missionId)}/deliveries`
      };
      const path = sub ? pathBySub[sub] : undefined;
      if (!path) {
        throw new CliError({
          message:
            'Usage: ovld mission context|events|deliveries|artifacts|file-changes <missionId> [--json]'
        });
      }
      const result = await runtime.backend.get<unknown>(path);
      if (json || sub === 'context') printJson(result);
      else {
        const items = missionEvidenceItems(result);
        if (items) for (const row of items) console.log(JSON.stringify(row));
        else printJson(result);
      }
      return;
    }
    case 'changes': {
      const sub = parsed.positional[0];
      const objectiveRef = flagValue(parsed.flags, '--objective-id');
      const missionId =
        flagValue(parsed.flags, '--mission-id') ?? missionDisplayIdFromObjectiveRef(objectiveRef);
      if (sub !== 'status' || !missionId) {
        throw new CliError({
          message:
            'Usage: ovld changes status --mission-id <id> [--objective-id <id>] [--json] (or --objective-id <mission-display-id>.<key>)'
        });
      }
      // With an objective, the server filters before count and the 200-row cap
      // (ObjectiveFileChangesDto); never partition a capped mission-wide page.
      const query = objectiveRef ? `?objectiveId=${encodeURIComponent(objectiveRef)}` : '';
      const result = await runtime.backend.get<unknown>(
        `/api/missions/${encodeURIComponent(missionId)}/file-changes${query}`
      );
      if (json) {
        printJson(result);
        return;
      }
      for (const row of missionEvidenceItems(result) ?? []) console.log(JSON.stringify(row));
      const record = asRecord(result);
      if (record.truncated === true) {
        console.log(
          `Showing ${String(record.limit)} of ${String(record.total)} changed paths (truncated).`
        );
      }
      return;
    }
    default:
      throw new CliError({ message: `Unknown command: ${command}` });
  }
}

/**
 * Why a launch command exited non-zero, in terms a user can act on.
 *
 * The bare "Launch command exited with status 1" said nothing about *what* ran:
 * the same message covered a missing agent binary, an inline spawn with no TTY,
 * and a terminal launcher that could not open. Name the resolved invocation and
 * the terminal it used (or the fact that there was none) so the mission event and
 * the runner service log both carry the cause.
 */
const MAX_RUNNER_FAILURE_MESSAGE_LENGTH = 1_200;

/** Keep launch diagnostics useful without letting env-bearing command text leak. */
export function sanitizeRunnerFailureMessage(value: unknown): string {
  const redacted = redactSecrets(value);
  return redacted.length <= MAX_RUNNER_FAILURE_MESSAGE_LENGTH
    ? redacted
    : `${redacted.slice(0, MAX_RUNNER_FAILURE_MESSAGE_LENGTH)}… [truncated]`;
}

export function launchFailureMessage({
  status,
  execution,
  terminal
}: {
  status: number | null;
  execution: { display: string; terminal: string | null };
  terminal: TerminalLaunchSettings;
}): string {
  const where = execution.terminal
    ? `in ${execution.terminal}${
        terminal.terminalLaunchPlacement ? ` (${terminal.terminalLaunchPlacement})` : ''
      }`
    : 'inline (no terminal launcher resolved for this device)';
  return sanitizeRunnerFailureMessage(
    `Launch command exited with status ${status ?? 'unknown'} running ${where}: ${execution.display}`
  );
}

/**
 * Whether a backend failure is the "this machine was never declared as an
 * execution target" refusal. The backend client folds the error code into the
 * rendered message as `(<code>)`, so match that marker rather than re-parsing
 * the response body.
 */
function isNoExecutionTargetRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('(no_execution_target_registered)');
}

/**
 * The runner service cannot host an interactive agent inline without a TTY. A Codex objective in
 * app-server mode needs none: the supervisor runs the session, and a person attaches later.
 */
export function shouldRefuseInlineRunnerLaunch({
  dryRun,
  terminalLauncher,
  executionProvider,
  stdoutIsTTY,
  harnessMode
}: {
  dryRun: boolean;
  terminalLauncher?: string | null;
  executionProvider?: string | null;
  stdoutIsTTY?: boolean;
  harnessMode?: string | null;
}): boolean {
  if (harnessMode === 'appServer') return false;
  return !dryRun && !terminalLauncher && executionProvider !== 'latch' && !stdoutIsTTY;
}

/**
 * Resolve how this launch drives the agent (ADR 0092): the acting user's per-machine setting,
 * the runner's own `OVERLORD_CODEX_APP_SERVER=1`, or the project's launch env var of that name.
 * Only Codex has a second mode; every other agent is a terminal launch.
 */
async function resolveLaunchHarnessMode({
  runtime,
  agent,
  workspaceId,
  launchEnvVars
}: {
  runtime: CliRuntime;
  agent: string;
  workspaceId?: string | null;
  launchEnvVars?: Record<string, string> | null;
}): Promise<'hooks' | 'appServer'> {
  if (agent !== 'codex') return 'hooks';
  const configuredMode = await fetchAgentHarnessMode({
    backend: runtime.backend,
    workspaceId,
    agent
  });
  return resolveCodexHarnessMode({ agent, configuredMode, launchEnvVars });
}

/** Print the non-fatal notes a launch produced about its harness mode. */
function reportHarnessNotes(result: LaunchAgentResult): void {
  for (const warning of result.plan.harnessWarnings ?? []) {
    console.error(`[overlord] ${warning}`);
  }
  if (result.plan.controlPlane && result.supervisorPid) {
    console.error(
      `[overlord] Codex app-server session started (supervisor pid ${result.supervisorPid}). ` +
        `Attach a terminal with: ovld agent-session attach --channel-id ${result.plan.controlPlane.channelId}`
    );
  }
}

export async function runRunnerOnce({
  runtime,
  parsed,
  json
}: {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<{ launched: boolean; longPoll: boolean; processed?: boolean }> {
  let claim: unknown;
  try {
    claim = await runtime.backend.post<unknown>({
      path: '/api/runner/claim',
      body: {
        projectId: flagValue(parsed.flags, '--project-id'),
        ...clientDeviceIdentity(),
        // Contract v40: the claim poll doubles as this runner instance's
        // heartbeat, so local target liveness reflects a runner that can
        // actually take work rather than any CLI traffic from the machine.
        ...runnerRegistrationPayload()
      }
    });
  } catch (error) {
    // Contract v39: starting a runner never declares an execution target. A
    // machine nobody declared is unconfigured, not a new target, so say so and
    // stop instead of polling forever against work it can never claim.
    if (isNoExecutionTargetRegisteredError(error)) {
      throw new CliError({
        message: `${error instanceof Error ? error.message : String(error)}\nThe runner will not register a target for you — declare this machine first, then start it again.`
      });
    }
    throw error;
  }
  const request = asRecord(claim).request;
  const longPoll = asRecord(claim).longPoll === true;
  if (!request) return { launched: false, longPoll };
  const requestRecord = asRecord(request);
  const requestId = String(requestRecord.id);
  const projectId = String(requestRecord.projectId ?? '');
  const executionTargetId =
    typeof requestRecord.executionTargetId === 'string'
      ? requestRecord.executionTargetId.trim()
      : '';
  const mutation = parseMutationFromMetadata(requestRecord.metadata);
  // Project resource reads and writes are private, owner-only jobs (ADR 0111, 0117).
  const privateResourceRead =
    mutation?.capability === 'readProjectResource' ||
    mutation?.capability === 'writeProjectResource';
  if (projectId && executionTargetId && !privateResourceRead) {
    try {
      await reportRunnerResourceObservations({
        backend: runtime.backend,
        projectId,
        executionTargetId
      });
    } catch {
      // Observation writeback is best-effort; launch should still proceed.
    }
  }
  try {
    // This call must stay INSIDE the try: it is the claim-to-launch handoff, and a failure
    // here (transient network error, a 409 because the request was cleared under us, an
    // auth blip) used to escape before any reporting ran. The request then sat in `claimed`
    // with no `failed` event and no `last_error`, the claim query only ever reconsiders
    // `queued` rows, and an expired claim moves to the terminal `expired` status — so the
    // work was never retried and the UI kept rendering "Queued" forever with nothing
    // anywhere saying why. Reporting the failure returns the objective to a launchable
    // state on the first poll instead of stranding it until someone clears the queue.
    if (!privateResourceRead) {
      await runtime.backend.post({ path: `/api/runner/requests/${requestId}/launching` });
    }
    if (mutation) {
      const mutationResult = await executeLocalTargetMutation({
        mutation,
        workingDirectory:
          typeof requestRecord.workingDirectory === 'string' ? requestRecord.workingDirectory : null
      });
      // Report *both* outcomes through `/completed`. A typed failure is an
      // answer — the caller waiting on this job needs the code and message, not
      // a bare `failed` status — and storing it is what releases that waiter.
      // `/completed` sets the request to `failed` for a failure envelope, so the
      // queue state is the same as the old `/failed` post.
      await runtime.backend.post({
        path: `/api/runner/requests/${requestId}/completed`,
        body: { mutationResult }
      });
      // An absent session is an expected inspection outcome. The backend
      // removes its stale mapping; preserve the envelope without marking the
      // supervisor unhealthy or reporting an already-completed request twice.
      const absentSession =
        mutation.capability === 'inspectLatchSession' &&
        !mutationResult.ok &&
        mutationResult.code === 'LATCH_SESSION_ABSENT';
      if (privateResourceRead) {
        if (json) printJson({ requestId, processed: true });
        else
          console.log(
            `Completed project resource ${mutation.capability === 'writeProjectResource' ? 'write' : 'read'} for ${requestRecord.projectId}`
          );
        return { launched: false, longPoll, processed: true };
      }
      if (!mutationResult.ok && !absentSession) {
        throw new CliError({ message: mutationResult.message });
      }
      if (json) printJson({ request, mutationResult });
      else {
        const scope = requestRecord.missionId ?? requestRecord.projectId;
        console.log(`Completed ${mutation.capability} for ${scope}`);
      }
      return { launched: false, longPoll, processed: true };
    }

    // The execution request's agent is decided upstream from the objective row,
    // so a missing value is an invariant violation — never silently substitute a
    // default agent, which would launch work as the wrong tool. Fail the request
    // up front (the catch below reports it) so the cause surfaces instead of being
    // masked, and so no branch/terminal work is done for a request that can't run.
    const requestedAgent =
      typeof requestRecord.requestedAgent === 'string' ? requestRecord.requestedAgent.trim() : '';
    if (!requestedAgent) {
      throw new CliError({
        message: `Execution request ${requestId} has no agent; the objective must specify one before it can be launched.`
      });
    }
    const launchConfig = asRecord(requestRecord.launchConfig);
    // Launch settings are workspace-scoped: address the claimed request's own
    // workspace so a secondary-workspace run reads the same profile the user
    // configured, and so the read does not 400 (see `launch-settings.ts`).
    const requestWorkspaceId =
      typeof requestRecord.workspaceId === 'string' ? requestRecord.workspaceId : null;
    const terminal = await resolveTerminalLaunchSettings({
      runtime,
      flags: parsed.flags,
      workspaceId: requestWorkspaceId
    });
    const missionId = String(requestRecord.missionId);
    const dryRun = flagBoolean(parsed.flags, '--dry-run');
    const prepared = await prepareMissionBranch({
      runtime,
      options: {
        missionId,
        workingDirectory: String(requestRecord.workingDirectory ?? process.cwd()),
        objectiveId: String(requestRecord.objectiveId ?? ''),
        automationEnabled: await readWorktreeBranchAutomationEnabled({
          runtime,
          workspaceId: requestWorkspaceId
        }),
        dryRun,
        overrideBranch: flagValue(parsed.flags, '--branch'),
        noWorktree: flagBoolean(parsed.flags, '--no-worktree')
      }
    });
    await recordBranchPrepared({
      runtime,
      missionId,
      requestId,
      branchAutomation: prepared.branchAutomation
    });
    const launchSession = launchSessionSnapshotFromMetadata(asRecord(requestRecord.metadata));
    const claimedLaunchEnvVars = parseLaunchEnvVarsValue(requestRecord.launchEnvVars);
    const harnessMode = await resolveLaunchHarnessMode({
      runtime,
      agent: requestedAgent,
      workspaceId: requestWorkspaceId,
      launchEnvVars: claimedLaunchEnvVars
    });
    // A runner must hand the agent a terminal of its own (a launcher window/tab,
    // or a Latch session). With neither, `launchAgent` spawns the agent inline on
    // the runner's own stdio: under the persistent runner service there is no TTY
    // at all, so an interactive agent exits immediately and the only trace is a
    // bare "Launch command exited with status 1". Refuse up front with the repair
    // instruction instead of producing that unexplained exit code.
    if (
      shouldRefuseInlineRunnerLaunch({
        dryRun,
        terminalLauncher: terminal.terminalLauncher,
        executionProvider: launchSession?.executionProvider.kind,
        stdoutIsTTY: process.stdout.isTTY,
        harnessMode
      })
    ) {
      throw new CliError({
        message:
          `Refusing to launch ${requestedAgent} inline: this runner has no TTY and no terminal ` +
          'launcher is configured for this device, so the agent would have nowhere to run. ' +
          'Set a terminal in Settings → Terminal & IDE (or run `ovld setup`), or select the ' +
          'Latch execution provider for this target, then re-run the objective.'
      });
    }
    const result = await launchAgent({
      runtime,
      options: {
        agent: requestedAgent,
        harnessMode,
        missionId,
        workingDirectory: prepared.workingDirectory,
        model:
          typeof requestRecord.requestedModel === 'string'
            ? requestRecord.requestedModel
            : undefined,
        thinking:
          typeof requestRecord.requestedReasoningEffort === 'string'
            ? requestRecord.requestedReasoningEffort
            : undefined,
        flags: normalizeAgentLaunchFlags(launchConfig.flags),
        preCommand:
          typeof launchConfig.preCommand === 'string' ? launchConfig.preCommand : undefined,
        preLaunchCommands: Array.isArray(requestRecord.preLaunchCommands)
          ? requestRecord.preLaunchCommands.filter(
              (value): value is string => typeof value === 'string'
            )
          : undefined,
        launchEnvVars: claimedLaunchEnvVars,
        executionRequestId: requestId,
        executionTargetId: executionTargetId || undefined,
        objectiveId:
          typeof requestRecord.objectiveId === 'string' ? requestRecord.objectiveId : undefined,
        launchSession,
        ...terminal,
        dryRun
      }
    });
    if (result.providerFallbackWarning) {
      console.error(`[overlord] ${result.providerFallbackWarning}`);
    }
    if (result.plan.decisionHookWarning) {
      console.error(`[overlord] ${result.plan.decisionHookWarning}`);
    }
    reportHarnessNotes(result);
    if (result.viewerOpen && result.viewerOpen.ok === false) {
      console.error(`[overlord] ${result.viewerOpen.warning}`);
    }
    if (result.status && result.status !== 0) {
      throw new CliError({
        message: launchFailureMessage({
          status: result.status,
          execution: result.plan.execution,
          terminal
        })
      });
    }
    await runtime.backend.post({
      path: `/api/runner/requests/${requestId}/launched`,
      body: result.providerSession ? { providerSession: result.providerSession } : {}
    });
    if (json || dryRun) {
      printJson({
        request,
        plan: result.plan,
        status: result.status,
        providerSession: result.providerSession ?? null,
        viewerOpen: result.viewerOpen ?? null,
        providerFallbackWarning: result.providerFallbackWarning ?? null
      });
    } else {
      console.log(`Launched ${requestedAgent} for ${requestRecord.missionId}`);
    }
    return { launched: true, longPoll };
  } catch (error) {
    // Best-effort: the report is how the backend learns this claim died, but a
    // failure to report must never replace the real error with "could not reach
    // the backend" or a 409 from a request that is already terminal — that is
    // what the supervisor writes to `runner-service.json` and shows the user.
    try {
      await runtime.backend.post({
        path: `/api/runner/requests/${requestId}/failed`,
        body: {
          error: sanitizeRunnerFailureMessage(error instanceof Error ? error.message : error)
        }
      });
    } catch {
      // Reporting failed too; surface the original cause below.
    }
    throw error;
  }
}

async function runRunnerCommand({
  runtime,
  parsed,
  json
}: {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const sub = parsed.positional[0] ?? 'status';
  if (sub === 'status') {
    const result = await runtime.backend.get<unknown>('/api/runner/status');
    if (json) printJson(result);
    else printJson(result);
    return;
  }
  if (sub === 'clear' || sub === 'clear-all') {
    // The queue is addressed by objective, so accept the display id users read
    // off a prompt (`coo:756.k7xm`) as readily as the positional UUID.
    const objectiveRef =
      sub === 'clear'
        ? (parsed.positional[1] ?? flagValue(parsed.flags, '--objective-id'))
        : undefined;
    const result = await runtime.backend.post({
      path: '/api/runner/clear',
      body: {
        objectiveId: objectiveRef,
        projectId: flagValue(parsed.flags, '--project-id')
      }
    });
    if (json) printJson(result);
    else console.log(`Cleared ${asRecord(result).cleared ?? 0} execution request(s).`);
    return;
  }
  if (sub === 'service') {
    await runRunnerServiceCommand({ parsed, json });
    return;
  }
  if (sub !== 'once' && sub !== 'start' && sub !== 'supervise') {
    throw new CliError({
      message:
        'Usage: ovld runner once|start|supervise|status|clear <objectiveId>|clear-all|service <install|start|stop|restart|status|uninstall>'
    });
  }

  // A long-running runner reports this machine's live Codex models (at start, then every few
  // hours) so the workspace model picker offers what its launches can run. Never awaited and
  // never fatal: a missing Codex or a missing permission only skips the report.
  const { createRunnerCodexModelsReporter } = await import('./codex-models.js');
  const { resolveLaunchSettingsWorkspaceId } = await import('./launch-settings.js');
  const codexModelsReporter = createRunnerCodexModelsReporter({
    backend: runtime.backend,
    resolveWorkspaceId: () => resolveLaunchSettingsWorkspaceId({ backend: runtime.backend })
  });
  const runOnce = () => {
    if (sub !== 'once') void codexModelsReporter.tick();
    return runRunnerOnce({ runtime, parsed, json });
  };

  if (sub === 'once') {
    const result = await runOnce();
    if (!result.launched && !result.processed) {
      if (json) printJson({ launched: false });
      else console.log('No claimable execution requests.');
    }
    return;
  }

  if (sub === 'supervise') {
    await runRunnerSupervisor({ runOnce, json });
    return;
  }

  const intervalMs = Number.parseInt(flagValue(parsed.flags, '--poll-interval-ms') ?? '3000', 10);
  if (!json) console.log(`Runner started. Polling every ${intervalMs}ms for execution requests.`);
  while (true) {
    let result = { launched: false, longPoll: false };
    try {
      result = await runOnce();
    } catch (error) {
      // One failed launch must not end the foreground runner. It used to throw
      // straight out of this loop, so the very first "Launch command exited with
      // status 1" left the machine with no runner at all — every later objective
      // then sat in the queue forever with nothing to claim it. `supervise`
      // already survived this; `start` now behaves the same.
      if (isNoExecutionTargetRegisteredError(error)) throw error;
      console.error(
        `[overlord] Runner poll failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    // A hosted claim either waited for work or advertises that the next claim
    // can do so. Reconnect directly; SQLite retains this foreground fallback.
    if (!result.longPoll) await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

/**
 * The persistent-runner supervisor loop behind `ovld runner supervise`. It owns
 * only the long-lived loop and fallback polling; each poll delegates to the same
 * one-shot claim-and-launch closure used by `ovld runner once`, so claim,
 * worktree, terminal, and launch behavior are never duplicated.
 */
async function runRunnerSupervisor({
  runOnce,
  json
}: {
  runOnce: () => Promise<{ launched: boolean; longPoll: boolean; processed?: boolean }>;
  json: boolean;
}): Promise<void> {
  if (!json) console.log('Runner supervisor started. Polling for execution requests.');
  const initialExecutableIdentity = captureRunnerSupervisorIdentity();
  for (;;) {
    if (
      shouldRestartRunnerSupervisor({
        initial: initialExecutableIdentity,
        current: captureRunnerSupervisorIdentity()
      })
    ) {
      // launchd KeepAlive and systemd Restart both respawn a clean exit. A
      // non-zero exit would be reported as a crash instead of an intentional
      // handoff to the newly installed program.
      console.error(
        'Runner supervisor executable was replaced or removed; exiting cleanly so the service manager restarts the installed build.'
      );
      process.exit(0);
    }
    const now = new Date();
    let result: { launched: boolean; longPoll: boolean; processed?: boolean } = {
      launched: false,
      longPoll: false
    };
    let lastError: string | null = null;
    try {
      result = await runOnce();
    } catch (error) {
      // An undeclared machine is a configuration error, not a transient poll
      // failure: retrying cannot fix it, so surface it and exit non-zero.
      if (isNoExecutionTargetRegisteredError(error)) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      // The persistent service has no interactive terminal. Mirror the exact
      // diagnostic persisted below to stderr so launchd/systemd captures it in
      // the durable service error log as well.
      console.error(`[overlord] Runner poll failed: ${lastError}`);
    }
    const state = readRunnerServiceState();
    patchRunnerServiceState({
      lastHeartbeatAt: now.toISOString(),
      lastClaimedAt: result.launched || result.processed ? now.toISOString() : state.lastClaimedAt,
      lastLaunchedAt: result.launched ? now.toISOString() : state.lastLaunchedAt,
      // Reflect the latest poll's outcome rather than falling back to the stored
      // value. A successful poll must clear a resolved failure (for example, an
      // auth error from before login) instead of leaving the desktop status box
      // stuck on "Runner error"; persistent failures recur on every poll.
      lastError,
      currentPollIntervalMs: FALLBACK_POLL_INTERVAL_MS
    });
    // Postgres holds idle claims for the bounded long-poll; sleeping here would
    // reintroduce the egress-heavy polling gap after every timeout/wake.
    if (!result.longPoll) {
      await new Promise(resolve => setTimeout(resolve, applyPollJitter(FALLBACK_POLL_INTERVAL_MS)));
    }
  }
}

/**
 * `ovld runner service <install|start|stop|restart|status|uninstall>` — manage
 * the OS-level persistent runner service. The desktop Settings panel and the
 * sidebar runner control invoke exactly these operations, so this is the single
 * owner of local service lifecycle.
 */
async function runRunnerServiceCommand({
  parsed,
  json
}: {
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const action = parsed.positional[1] ?? 'status';
  const manager = resolveServiceManager();
  if (!manager) {
    throw new CliError({
      message: `Persistent runner service is not supported on ${process.platform} yet. Use \`ovld runner start\` for a foreground runner.`
    });
  }

  if (action === 'status') {
    const runState = await manager.status();
    const state = readRunnerServiceState();
    const publisher =
      process.platform !== 'darwin' || !state.execProgram
        ? 'unknown'
        : state.execProgram.includes('.app/Contents/MacOS/')
          ? 'overlord'
          : 'node';
    const inspected =
      manager.kind === 'launchd' && runState.installed
        ? inspectInstalledLaunchdPlist(manager.unitPath())
        : null;
    const processType = inspected?.processType ?? null;
    const reinstallHint = runnerServiceReinstallHint({
      installed: runState.installed,
      publisher,
      processType,
      ...(inspected ? { path: inspected.path } : {})
    });
    const payload = {
      supported: true,
      kind: manager.kind,
      identifier: manager.identifier,
      unitPath: manager.unitPath(),
      installed: runState.installed,
      running: runState.running,
      backendUrl: state.backendUrl,
      installedAt: state.installedAt,
      lastHeartbeatAt: state.lastHeartbeatAt,
      lastClaimedAt: state.lastClaimedAt,
      lastLaunchedAt: state.lastLaunchedAt,
      lastError: state.lastError,
      currentPollIntervalMs: state.currentPollIntervalMs,
      publisher,
      processType,
      path: inspected?.path ?? null,
      reinstallHint
    };
    if (json) printJson(payload);
    else {
      printKeyValue({
        Service: `${manager.kind} (${manager.identifier})`,
        Installed: runState.installed ? 'yes' : 'no',
        Running: runState.running,
        Publisher: publisher === 'unknown' ? '(unknown)' : publisher,
        ...(processType ? { 'Process type': processType } : {}),
        Backend: state.backendUrl ?? '(unknown)',
        'Last heartbeat': state.lastHeartbeatAt ?? '(never)',
        'Last launched': state.lastLaunchedAt ?? '(never)',
        'Poll interval': state.currentPollIntervalMs
          ? `${state.currentPollIntervalMs}ms`
          : '(idle)',
        'Last error': state.lastError ?? '(none)'
      });
      if (reinstallHint) console.log(`\nNote: ${reinstallHint}`);
    }
    return;
  }

  if (action === 'install') {
    const config = loadConfig();
    const backendUrl = resolveBackendUrl(config);
    const invocation = resolveOvldInvocation();
    const env = buildRunnerServiceEnv({
      backendUrl,
      runAsElectronNode: invocation.runAsElectronNode
    });
    const autoStart = !flagBoolean(parsed.flags, '--no-start');
    await manager.install({ invocation, env, autoStart });
    writeRunnerServiceState({
      ...readRunnerServiceState(),
      serviceKind: manager.kind,
      serviceIdentifier: manager.identifier,
      execProgram: invocation.program,
      execArgs: invocation.args,
      backendUrl,
      installedAt: new Date().toISOString(),
      lastError: null
    });
    const runState = await manager.status();
    if (json) printJson({ started: autoStart, ...runState });
    else
      console.log(
        `Persistent runner installed (${manager.kind}) and ${autoStart ? 'started' : 'not started'}.` +
          (manager.kind === 'launchd'
            ? ' Re-running install rewrites the LaunchAgent (ProcessType Interactive and PATH prefix); app auto-update respawns the process but does not rewrite the plist.'
            : '')
      );
    return;
  }

  if (action === 'start' || action === 'stop' || action === 'restart') {
    await manager[action]();
    const runState = await manager.status();
    if (json) printJson({ action, ...runState });
    else console.log(`Persistent runner ${action} complete (running: ${runState.running}).`);
    return;
  }

  if (action === 'uninstall') {
    await manager.uninstall();
    writeRunnerServiceState({
      ...readRunnerServiceState(),
      serviceKind: null,
      serviceIdentifier: null,
      installedAt: null
    });
    if (json) printJson({ uninstalled: true });
    else console.log('Persistent runner uninstalled.');
    return;
  }

  throw new CliError({
    message:
      'Usage: ovld runner service <install|start|stop|restart|status|uninstall> [--no-start] [--json]'
  });
}
