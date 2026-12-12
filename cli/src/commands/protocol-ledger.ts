import { missionDisplayIdFromObjectiveRef } from '@overlord/contract';
import path from 'node:path';

import { clearActiveMissionPointer } from '../active-mission.js';
import {
  diagnoseObjectiveBinding,
  finalizeActiveSession,
  readActiveSessions,
  readObjectiveSessions
} from '../active-objective-sessions.js';
import {
  changeLedgerCaptureFingerprint,
  changeLedgerCapturePayload,
  type ChangeLedgerSnapshot,
  type LedgerEvidence,
  markChangeEvidenceSynced,
  markChangeLedgerCaptureSynced,
  readChangeLedgerSnapshot,
  readUnsyncedChangeEvidence
} from '../change-ledger.js';
import { CliError } from '../errors.js';
import { harnessNativeSession, removeNativeSessionIndex } from '../hook-binding.js';
import { buildLocalObjectiveChanges } from '../local-objective-changes.js';
import { printJson } from '../output.js';
import {
  isSessionScratchDir,
  projectTmpDir,
  removeLaunchBriefing,
  safeTmpNamePart
} from '../project-tmp.js';
import { type CliRuntime } from '../runtime.js';
import { clearCachedSessionKey } from '../session-key.js';

import { appendDeclaredOutputPaths } from './protocol-declarations.js';
import {
  type PreparedProtocolRequest,
  type ProtocolContext,
  type ProtocolRequest
} from './protocol-handlers.js';
import { asRecord, type JsonRecord } from './shared.js';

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

// CLI-local objective evidence read (`LocalObjectiveChangesDto`). It drains
// every locally known ledger of the addressed objective, snapshots synced and
// pending rows before any finalization can remove a ledger, then retires
// fully synchronized delivered sessions. It never reaches a backend read,
// never inspects or classifies the shared worktree, and never claims to be
// complete cross-device history: that is Protocol `objective-changes`.
export async function readLocalChanges({
  runtime,
  objectiveRef,
  missionId,
  workingDirectory,
  flags
}: ProtocolContext): Promise<void> {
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
}

// `sync-changes` is a retryable local-ledger drain. The normal agent never
// writes this payload: the CLI supplies at most 25 unsynced metadata-only
// entries and retains anything the server does not accept for a later retry.
export function prepareChangeSync({
  missionId,
  flags,
  workingDirectory,
  fileInputs
}: ProtocolRequest): ((resultRecord: JsonRecord) => void) | undefined {
  if (!missionId) return;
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
  if (typeof flags['--changes-json'] !== 'string' && typeof flags['--changes-file'] !== 'string') {
    flags['--changes-json'] = JSON.stringify(unsynced.slice(0, 25));
  }
  const suppliedEvidence = changeBatchEvidenceIdentities(
    typeof flags['--changes-json'] === 'string'
      ? flags['--changes-json']
      : fileInputs['--changes-file'],
    unsynced
  );
  return resultRecord =>
    recordSyncOutcomes(workingDirectory, resultRecord, {
      objectiveId: active.objectiveId,
      sessionKey,
      batchEvidence: suppliedEvidence
    });
}

function recordSyncOutcomes(
  workingDirectory: string,
  resultRecord: JsonRecord,
  explicitSyncIdentity: { objectiveId: string; sessionKey: string; batchEvidence: Set<string> }
): void {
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
        return explicitSyncIdentity.batchEvidence.has(key) ? [[key, identity] as const] : [];
      })
    );
    const active = readActiveSessions(workingDirectory).find(
      entry =>
        entry.objectiveId === explicitSyncIdentity.objectiveId &&
        entry.sessionKey === explicitSyncIdentity.sessionKey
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

async function flushLifecycleEvidence({
  runtime,
  flags,
  fileInputs,
  workingDirectory,
  missionId,
  objectiveRef
}: ProtocolRequest) {
  if (!missionId) return;
  const sessionKey = typeof flags['--session-key'] === 'string' ? flags['--session-key'] : null;
  const active = sessionKey
    ? readActiveSessions(workingDirectory).find(entry => entry.sessionKey === sessionKey)
    : undefined;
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
  return active;
}

export async function prepareUpdate(context: ProtocolRequest): Promise<void> {
  await flushLifecycleEvidence(context);
}

export async function prepareDelivery(
  context: ProtocolRequest
): Promise<PreparedProtocolRequest | undefined> {
  if (!context.missionId) return;
  const lifecycleActive = await flushLifecycleEvidence(context);
  return { finalize: () => finalizeDelivery(context, lifecycleActive) };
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

// The session ends at deliver only after its exact ledger is fully synced.
// Failed ledger cleanup retains the binding and cache for `changes` retries.
function finalizeDelivery(
  { missionId, flags, objectiveRef, workingDirectory }: ProtocolRequest,
  lifecycleActive: Awaited<ReturnType<typeof flushLifecycleEvidence>>
): void {
  if (!missionId) return;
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
