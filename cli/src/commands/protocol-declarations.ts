import { diagnoseObjectiveBinding } from '../active-objective-sessions.js';
import { declareChangePaths, prepareDeclaredChangeEvidence } from '../change-ledger.js';
import { CliError } from '../errors.js';
import { type CliRuntime } from '../runtime.js';

import { asRecord } from './shared.js';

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
export async function appendDeclaredOutputPaths({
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
