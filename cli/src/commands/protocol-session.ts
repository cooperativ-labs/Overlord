import { missionDisplayIdFromObjectiveRef, type PROTOCOL_COMMANDS } from '@overlord/contract';
import { registerLatchWake } from '@overlord/core/service/latch-wake-runner';

import { writeActiveMissionPointer } from '../active-mission.js';
import { diagnoseObjectiveBinding, writeActiveSession } from '../active-objective-sessions.js';
import { resolveCodexAttachBinding } from '../agent-session/codex-app-server/conversation.js';
import {
  CODEX_APP_SERVER_ADAPTER_KEY,
  CONTROL_PLANE_SURFACE_ENV
} from '../agent-session/codex-app-server/protocol.js';
import { writeCodexAttachReceipt } from '../agent-session/codex-app-server/state.js';
import { flagValue } from '../args.js';
import { recordChangeLedgerBinding } from '../change-ledger.js';
import { resolvePreferredExecutionTargetId } from '../discover-project-local.js';
import { harnessNativeSession, writeNativeSessionIndex } from '../hook-binding.js';
import { recoverLaunchBootstrapFromProjectTmp } from '../launch-bootstrap.js';
import {
  prepareScratchDelivery,
  renewLaunchScratch,
  scratchSessionFingerprint
} from '../launch-scratch-state.js';
import { type PreparedAttempt } from '../operation-attempts.js';
import { printKeyValue } from '../output.js';
import { inheritedLaunchScratchDir } from '../project-tmp.js';
import { readCachedSessionKey, writeCachedSessionKey } from '../session-key.js';
import { writeInlineAttachReceipt } from '../subagent-binding.js';

import { type ProtocolContext } from './protocol-handlers.js';
import { asRecord, type JsonRecord } from './shared.js';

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

export function prepareProtocolScope({
  subcommand,
  parsed,
  flags,
  command,
  workingDirectory
}: Pick<ProtocolContext, 'subcommand' | 'parsed' | 'flags' | 'workingDirectory'> & {
  command: (typeof PROTOCOL_COMMANDS)[string] | undefined;
}) {
  const explicitMissionId = flagValue(parsed.flags, '--mission-id') ?? parsed.positional[0];
  const successor = '--mailbox-successor-json' in flags || '--mailbox-successor-file' in flags;
  if (successor && typeof flags['--execution-request-id'] !== 'string')
    throw new Error('Mailbox succession requires --execution-request-id');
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
  if ((subcommand === 'attach' || subcommand === 'connect') && !flags['--agent']) {
    const agent = exactCodexAttach ? 'codex' : harnessNativeSession()?.agent;
    if (agent) flags['--agent'] = agent;
  }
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
  if (
    subcommand === 'attach' &&
    typeof flags['--execution-request-id'] !== 'string' &&
    process.env.OVERLORD_EXECUTION_REQUEST_ID
  ) {
    flags['--execution-request-id'] = process.env.OVERLORD_EXECUTION_REQUEST_ID;
  }
  if (
    command?.cliObjectiveScope &&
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
  if (command?.cliObjectiveScope) {
    const needsChannelId =
      !successor && subcommand === 'attach' && typeof flags['--session-channel-id'] !== 'string';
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
  if (
    missionId &&
    typeof flags['--mission-id'] !== 'string' &&
    command?.flags.includes('--mission-id')
  ) {
    flags['--mission-id'] = missionId;
  }
  return { missionId, objectiveRef, exactCodexAttach, codexControlPlane };
}

export function supplyCachedSessionKey(
  { workingDirectory, missionId, objectiveRef, flags }: ProtocolContext,
  command: (typeof PROTOCOL_COMMANDS)[string] | undefined
): void {
  // Session-key cache: when a command that needs a session key is missing the
  // flag, fall back to the key cached at attach for this (workingDir, mission).
  // An explicit --session-key always wins.
  if (
    (command?.requiresSessionKey || command?.cliCacheOptionalSessionKey) &&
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
}

export function prepareProtocolScratch(
  { subcommand, workingDirectory, flags, runtime }: ProtocolContext,
  attempt: PreparedAttempt | null
): ((result: JsonRecord) => void) | undefined {
  const resuming = subcommand === 'resume-follow-up';
  const continuing = subcommand === 'update' && flags['--begin-follow-up-work'] !== undefined;
  if (subcommand !== 'attach' && subcommand !== 'deliver' && !resuming && !continuing) return;

  const fingerprint = (key: string) => scratchSessionFingerprint(runtime.backend.baseUrl, key);
  const sessionKey = flags['--session-key'];
  const directory = inheritedLaunchScratchDir(workingDirectory);
  if (!directory) return;
  if (subcommand === 'deliver') {
    if (typeof sessionKey !== 'string') return;
    try {
      return prepareScratchDelivery(
        directory,
        fingerprint(sessionKey),
        attempt?.operationId ?? null,
        attempt?.generated === true
      );
    } catch {
      console.error(
        '[overlord] Could not record scratch delivery evidence. Scratch remains protected.'
      );
      return;
    }
  }
  const bind = renewLaunchScratch(
    directory,
    continuing && typeof sessionKey === 'string' ? fingerprint(sessionKey) : undefined
  );
  if (!bind || continuing) return;
  return result => {
    if (typeof result.sessionKey !== 'string' || typeof asRecord(result.session).id !== 'string')
      return;
    bind({
      missionDisplayId: asRecord(result.mission).displayId,
      objectiveDisplayId: asRecord(result.objective).displayId,
      executionRequestId: flags['--execution-request-id'],
      resuming,
      sessionFingerprint: fingerprint(result.sessionKey)
    });
  };
}

export async function supplyPreferredTarget({ runtime, flags }: ProtocolContext): Promise<void> {
  const preferredTargetId = await resolvePreferredExecutionTargetId({ backend: runtime.backend });
  if (preferredTargetId) {
    flags['--execution-target-id'] = preferredTargetId;
  }
}

export function applyCaptureBinding({ subcommand, flags, objectiveRef }: ProtocolContext) {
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
  return launchObjectiveEnv;
}

export function recordCodexReceipt(
  flags: ProtocolContext['flags'],
  resultRecord: JsonRecord,
  exactCodexAttach: ReturnType<typeof resolveCodexAttachBinding>
): void {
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
}

export function codexLatchRootThread(env = process.env): string | undefined {
  const root = env.CODEX_SESSION_ID?.trim();
  return env.LATCH_SESSION_ID && root && root === env.CODEX_THREAD_ID?.trim() ? root : undefined;
}

export function recordProtocolSession(
  { subcommand, missionId, objectiveRef, workingDirectory, flags, parsed }: ProtocolContext,
  resultRecord: JsonRecord,
  launchObjectiveEnv: string | undefined
): void {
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
        if (!process.env[CONTROL_PLANE_SURFACE_ENV]) {
          const wakeId =
            nativeSession.agent === 'codex'
              ? codexLatchRootThread()
              : nativeSession.nativeSessionId;
          if (wakeId === nativeSession.nativeSessionId)
            registerLatchWake(resultRecord.sessionKey, wakeId);
        }
        writeNativeSessionIndex({
          ...nativeSession,
          workingDirectory,
          missionId,
          objectiveId: attachedObjectiveId
        });
      }
      // An inline attach leaves a receipt keyed by its execution request, so the PostToolUse hook
      // of a subagent that ran this attach can bind itself without parsing our output (ADR 0193).
      const inlineRequestId =
        typeof flags['--execution-request-id'] === 'string'
          ? flags['--execution-request-id'].trim()
          : '';
      if (subcommand === 'attach' && inlineRequestId) {
        writeInlineAttachReceipt({
          executionRequestId: inlineRequestId,
          missionId,
          objectiveId: attachedObjectiveId,
          sessionKey: resultRecord.sessionKey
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
}

export function pointToMission(
  { missionId, workingDirectory }: ProtocolContext,
  resultRecord: JsonRecord
): void {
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
