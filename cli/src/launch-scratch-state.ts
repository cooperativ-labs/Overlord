import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';

import {
  readBoundedUtf8File,
  withLocalFileLock,
  writeOwnerOnlyFileAtomically
} from './local-file-storage.js';

const STATE_FILE = '.overlord-harness-scratch';
export const DISPOSABLE_SCRATCH_DIRNAME = 'disposable';

type PendingDelivery = { operationId: string; cutoffMs: number };
type AcceptedDelivery = { deliveryId: string; cutoffMs: number };

type LaunchScratchState = {
  version: 1;
  directoryName: string;
  missionDisplayId: string;
  objectiveDisplayId: string | null;
  executionRequestId: string | null;
  generation: string;
  sessionFingerprint?: string;
  pending?: PendingDelivery;
  accepted?: AcceptedDelivery;
};

export function isRealDirectory(directory: string): boolean {
  try {
    return lstatSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function readState(directory: string): LaunchScratchState | undefined {
  if (!isRealDirectory(directory)) return;
  const file = path.join(directory, STATE_FILE);
  try {
    if (!lstatSync(file).isFile()) return;
    const contents = readBoundedUtf8File(file, 8_192);
    if (!contents) return;
    const state = JSON.parse(contents) as LaunchScratchState;
    if (
      state.version === 1 &&
      state.directoryName === path.basename(directory) &&
      typeof state.missionDisplayId === 'string' &&
      (typeof state.objectiveDisplayId === 'string' || state.objectiveDisplayId === null) &&
      (typeof state.executionRequestId === 'string' || state.executionRequestId === null) &&
      typeof state.generation === 'string'
    ) {
      return state;
    }
  } catch {
    // Older launchers wrote an empty marker. It grants no cleanup eligibility.
  }
}

function writeState(directory: string, state: LaunchScratchState): void {
  writeOwnerOnlyFileAtomically(path.join(directory, STATE_FILE), JSON.stringify(state));
}

export function initializeLaunchScratch(
  directory: string,
  identity: Pick<
    LaunchScratchState,
    'missionDisplayId' | 'objectiveDisplayId' | 'executionRequestId'
  >
): void {
  writeState(directory, {
    version: 1,
    directoryName: path.basename(directory),
    generation: randomUUID(),
    ...identity
  });
}

function withScratchState<T>(
  directory: string,
  action: (state: LaunchScratchState) => T
): T | undefined {
  if (!readState(directory)) return;
  return withLocalFileLock(path.join(directory, STATE_FILE), () => {
    const state = readState(directory);
    if (state) return action(state);
  });
}

export function scratchSessionFingerprint(backendUrl: string, sessionKey: string): string {
  return createHash('sha256')
    .update(JSON.stringify([backendUrl, sessionKey]))
    .digest('hex');
}

/**
 * Revoke cleanup eligibility before asking the backend to open a session. A
 * generation change invalidates every delivery or attach request in flight.
 */
export function renewLaunchScratch(
  directory: string,
  continuingSession?: string
):
  | ((binding: {
      missionDisplayId: unknown;
      objectiveDisplayId: unknown;
      executionRequestId?: string | true;
      resuming: boolean;
      sessionFingerprint: string;
    }) => void)
  | undefined {
  const generation = withScratchState(directory, state => {
    state.generation = randomUUID();
    delete state.accepted;
    delete state.pending;
    if (state.sessionFingerprint !== continuingSession) delete state.sessionFingerprint;
    writeState(directory, state);
    return state.generation;
  });
  if (!generation) return;
  return binding =>
    withScratchState(directory, state => {
      if (
        state.generation !== generation ||
        state.missionDisplayId !== binding.missionDisplayId ||
        (state.objectiveDisplayId !== null &&
          state.objectiveDisplayId !== binding.objectiveDisplayId) ||
        (!binding.resuming && state.executionRequestId !== (binding.executionRequestId ?? null))
      ) {
        return;
      }
      state.sessionFingerprint = binding.sessionFingerprint;
      writeState(directory, state);
    });
}

/**
 * A fresh receipt confirms delivery for the bound generation. A replay can
 * confirm a lost response only for an operation originated in that generation.
 */
export function prepareScratchDelivery(
  directory: string,
  sessionFingerprint: string,
  operationId: string | null,
  newOperation: boolean
): ((result: Record<string, unknown>) => void) | undefined {
  const attempt = withScratchState(directory, state => {
    if (state.sessionFingerprint !== sessionFingerprint || state.accepted) return;
    const cutoffMs = Date.now();
    if (operationId && newOperation && state.pending?.operationId !== operationId) {
      state.pending = { operationId, cutoffMs };
      writeState(directory, state);
    }
    const pending =
      operationId && state.pending?.operationId === operationId ? state.pending : null;
    return { generation: state.generation, cutoffMs: pending?.cutoffMs ?? cutoffMs, pending };
  });
  if (!attempt) return;
  return result => {
    const { deliveryId, eventId, replayed } = result;
    if (
      typeof deliveryId !== 'string' ||
      !deliveryId ||
      typeof eventId !== 'string' ||
      !eventId ||
      (operationId !== null && result.operationId !== operationId) ||
      (replayed === true && !attempt.pending)
    ) {
      return;
    }
    withScratchState(directory, state => {
      if (state.generation !== attempt.generation || state.accepted) return;
      state.accepted = { deliveryId, cutoffMs: attempt.cutoffMs };
      delete state.pending;
      writeState(directory, state);
    });
  };
}

/** Leave active or unrecognized launch state alone, including during automatic pruning. */
export function withDeliveredScratch<T>(
  directory: string,
  prune: (cutoffMs: number) => T
): T | undefined {
  if (!readState(directory)?.accepted) return;
  return withScratchState(directory, state => {
    const receipt = state.accepted;
    if (
      receipt &&
      typeof receipt.deliveryId === 'string' &&
      receipt.deliveryId &&
      typeof receipt.cutoffMs === 'number' &&
      Number.isFinite(receipt.cutoffMs)
    ) {
      return prune(receipt.cutoffMs);
    }
  });
}
