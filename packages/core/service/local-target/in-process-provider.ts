// The in-process provider transport: capabilities served by direct calls on a
// machine co-located with the checkout — the Local SQLite backend, or the local
// runner acting on its own machine (design §4 "Transport & Providers").
//
// Capability bodies accrue here as WS-D migrates each caller off its ad-hoc
// `existsSync`/`git` call. Capabilities not yet routed return a typed
// CAPABILITY_NOT_IMPLEMENTED failure (never throw), so a partially-migrated
// provider is still safe to hand to any caller.

import { existsSync } from 'node:fs';

import {
  readRepositoryTree as readGitRepositoryTree,
  RepositoryReadError
} from '../../repository/git-tree.ts';
import { sendLatchMessage } from '../latch/conversation.ts';
import {
  defaultLatchDiscoveryCachePath,
  discoverLatchForExecutionTarget
} from '../latch/discovery.ts';
import { type LatchHostIdentityInput, readLatchHostIdentity } from '../latch/host-identity.ts';
import { inspectLatchSession, openLatchSession, stopLatchSession } from '../latch/session.ts';
import { LatchSessionAbsentError } from '../latch/session-errors.ts';
import { DEFAULT_LATCH_EXECUTABLE } from '../terminal-profile-types.ts';

import { performBranchActionGit } from './branch-actions-git.ts';
import { observeMissionBranchGit } from './branch-observe-git.ts';
import { normalizeBranchRef } from './branch-status-git.ts';
import { gatherCommitMessageDiff } from './commit-message-diff-git.ts';
import { readCurrentDiffGit } from './current-diff-git.ts';
import { runLocalTargetDoctorChecks } from './doctor-checks.ts';
import { runGit } from './git-run.ts';
import { writeProjectJson } from './project-metadata.ts';
import { branchProjectResourceGit, isBranchInput } from './project-resource-branch-git.ts';
import { conflictProjectResourceGit, isConflictInput } from './project-resource-conflict-git.ts';
import {
  type ProjectResourceReadInput,
  type ProjectResourceReadValue,
  readProjectResource
} from './project-resource-read.ts';
import { isSyncInput, syncProjectResourceGit } from './project-resource-sync-git.ts';
import {
  type ProjectResourceWriteInput,
  type ProjectResourceWriteValue,
  writeProjectResourceGit
} from './project-resource-write-git.ts';
import { normalizeRepositoryRelativePath } from './repository-paths.ts';
import {
  readGitStatusGit,
  readRepositoryFileGit,
  type RepositoryReadFailure,
  searchRepositoryTextGit
} from './repository-read-git.ts';
import { fail, ok } from './result.ts';
import type {
  CapabilityFailure,
  CapabilityResult,
  DiscoverLatchInput,
  DiscoverLatchResult,
  GenerateCommitMessageInput,
  InspectLatchSessionInput,
  LaunchAgentInput,
  ListBranchesInput,
  ListWorktreesInput,
  LocalTargetCapabilities,
  ObserveResourceInput,
  OpenLatchSessionInput,
  PerformBranchActionInput,
  PrepareBranchInput,
  PurgeMergedWorktreesInput,
  ReadCurrentDiffInput,
  ReadGitStatusInput,
  ReadRepositoryFileInput,
  ReadRepositoryTreeInput,
  RemoveWorktreeInput,
  ResourceObservation,
  SearchRepositoryTextInput,
  SendLatchMessageInput,
  StopLatchSessionInput,
  TargetMetadata,
  WriteProjectMetadataInput,
  WriteProjectMetadataResult
} from './types.ts';
import {
  collectManagedWorktrees,
  purgeManagedWorktrees,
  removeManagedWorktree,
  resolveManagedWorktreeRoot
} from './worktree-git.ts';

/**
 * Resolve a purge input to the concrete worktrees to remove. Only a machine
 * that can see the checkouts can decide which are merged and clean, so a caller
 * without a filesystem sends `{ discover: true, … }` and the answer is computed
 * here — the same rule the desktop bridge applies before calling in locally.
 */
function mergedWorktreeEntries(
  input: PurgeMergedWorktreesInput
): Array<{ path: string; primaryRepoPath: string }> {
  if (input.discover !== true) return input.entries;
  return collectManagedWorktrees({
    worktreeRoot: input.worktreeRoot?.trim() || resolveManagedWorktreeRoot(),
    projects: [{ primaryRepoPath: input.primaryRepoPath }]
  })
    .filter(worktree => {
      if (worktree.dirty || !worktree.branch) return false;
      const observed = observeMissionBranchGit({
        repoPath: worktree.primaryRepoPath,
        branchName: worktree.branch,
        baseBranch: null,
        worktreePathHint: worktree.path
      });
      return observed.status === 'merged' || observed.status === 'merged_unpushed';
    })
    .map(worktree => ({ path: worktree.path, primaryRepoPath: worktree.primaryRepoPath }));
}

function failLatchCommand({
  target,
  error,
  fallback
}: {
  target: TargetMetadata;
  error: unknown;
  fallback: string;
}): CapabilityFailure {
  const message = error instanceof Error ? error.message : fallback;
  return fail(
    target,
    error instanceof LatchSessionAbsentError ? 'LATCH_SESSION_ABSENT' : 'TARGET_OPERATION_FAILED',
    message
  );
}

export class InProcessProvider implements LocalTargetCapabilities {
  readProjectResource(input: ProjectResourceReadInput) {
    return this.#read<ProjectResourceReadValue>(readProjectResource(input));
  }

  writeProjectResource(input: ProjectResourceWriteInput) {
    if (isBranchInput(input)) {
      return this.#read<ProjectResourceWriteValue>(branchProjectResourceGit(input));
    }
    if (isSyncInput(input)) {
      return this.#read<ProjectResourceWriteValue>(syncProjectResourceGit(input));
    }
    if (isConflictInput(input)) {
      return this.#read<ProjectResourceWriteValue>(conflictProjectResourceGit(input));
    }
    switch (input.operation) {
      case 'stage':
      case 'unstage':
      case 'discard':
      case 'commit':
        return this.#read<ProjectResourceWriteValue>(writeProjectResourceGit(input));
      default:
        // A write this runner does not know must never report success.
        return Promise.resolve(
          fail(this.target, 'LOCAL_TARGET_UNSUPPORTED', 'This runner cannot make that change.')
        );
    }
  }

  constructor(readonly target: TargetMetadata) {}

  // ---- routed (WS-D 1) -------------------------------------------------

  /**
   * Observe whether the linked checkout exists on this machine. Byte-identical
   * to the prior host-side `existsSync(path)` check the resource-status
   * derivation used (available/missing); richer git-root/branch/commit
   * enrichment is an additive follow-up.
   */
  async observeResource(
    input: ObserveResourceInput
  ): Promise<CapabilityResult<ResourceObservation>> {
    const observedAt = new Date().toISOString();
    const state = existsSync(input.path) ? 'available' : 'missing';
    return ok(this.target, { state, observedAt });
  }

  /**
   * Write the linked checkout's `.overlord/project.json` on this machine (WS-D 2).
   * Only reachable when this provider was resolved (co-located backend / local
   * runner); a hosted backend resolves an unavailable provider instead and never
   * writes to its own filesystem.
   */
  async writeProjectMetadata(
    input: WriteProjectMetadataInput
  ): Promise<CapabilityResult<WriteProjectMetadataResult>> {
    try {
      const metadataPath = writeProjectJson(input);
      return ok(this.target, { path: metadataPath, written: true });
    } catch (error) {
      return fail(
        this.target,
        'TARGET_OPERATION_FAILED',
        `Failed to write project metadata: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // ---- routed (WS-D 3) -------------------------------------------------

  async readRepositoryTree(input: ReadRepositoryTreeInput) {
    try {
      const tree = readGitRepositoryTree(input.repoPath);
      // Scope and bound on the target so a large repository never ships its
      // whole listing across the queue. `subPath` only filters names; it is
      // never resolved against the filesystem.
      const scope = normalizeRepositoryRelativePath(input.subPath ?? '');
      const prefix = scope.ok && scope.relativePath ? `${scope.relativePath}/` : '';
      const scoped = prefix
        ? tree.entries.filter(
            entry => entry.path.startsWith(prefix) || entry.path === prefix.slice(0, -1)
          )
        : tree.entries;
      const limit =
        typeof input.maxEntries === 'number' && input.maxEntries > 0
          ? Math.floor(input.maxEntries)
          : scoped.length;
      return ok(this.target, {
        rootPath: tree.rootPath,
        gitRoot: tree.gitRoot,
        branch: tree.branch,
        commit: tree.commit,
        entries: scoped.slice(0, limit),
        truncated: tree.truncated || scoped.length > limit
      });
    } catch (error) {
      if (error instanceof RepositoryReadError && error.code === 'not_git_repository') {
        return fail(this.target, 'NOT_GIT_REPOSITORY', error.message, {
          resourceId: input.resourceId
        });
      }
      return fail(
        this.target,
        'TARGET_OPERATION_FAILED',
        error instanceof Error ? error.message : 'Could not read repository.',
        { resourceId: input.resourceId }
      );
    }
  }

  async listBranches(input: ListBranchesInput) {
    try {
      const local = runGit(input.repoPath, ['branch', '--format=%(refname:short)']);
      const remote = runGit(input.repoPath, ['branch', '-r', '--format=%(refname:short)']);
      const current = runGit(input.repoPath, ['branch', '--show-current']) || null;
      return ok(this.target, {
        local: local
          .split('\n')
          .map(normalizeBranchRef)
          .filter(name => name && !name.includes('->') && name !== 'HEAD'),
        remote: remote
          .split('\n')
          .map(normalizeBranchRef)
          .filter(name => name && !name.includes('->') && name !== 'HEAD'),
        current
      });
    } catch (error) {
      return fail(
        this.target,
        'GIT_COMMAND_FAILED',
        error instanceof Error ? error.message : 'Could not list repository branches.',
        { resourceId: input.resourceId }
      );
    }
  }

  // ---- routed (WS-D 4) -------------------------------------------------

  async listWorktrees(input: ListWorktreesInput) {
    try {
      const worktrees = collectManagedWorktrees(input);
      return ok(this.target, { worktrees });
    } catch (error) {
      return fail(
        this.target,
        'GIT_COMMAND_FAILED',
        error instanceof Error ? error.message : 'Could not list worktrees.'
      );
    }
  }

  async removeWorktree(input: RemoveWorktreeInput) {
    try {
      const result = removeManagedWorktree({
        path: input.path,
        primaryRepoPath: input.primaryRepoPath,
        force: input.force ?? false
      });
      if (!input.force && result.skipped.some(s => s.reason === 'uncommitted changes')) {
        return fail(
          this.target,
          'GIT_COMMAND_FAILED',
          `The worktree has uncommitted changes — removing it would lose work: ${input.path}`,
          { branchActionCode: 'WORKTREE_DIRTY', detail: 'Re-run with force to remove it anyway.' }
        );
      }
      return ok(this.target, result);
    } catch (error) {
      return fail(
        this.target,
        'GIT_COMMAND_FAILED',
        error instanceof Error ? error.message : 'Could not remove worktree.'
      );
    }
  }

  async purgeMergedWorktrees(input: PurgeMergedWorktreesInput) {
    try {
      return ok(this.target, purgeManagedWorktrees({ entries: mergedWorktreeEntries(input) }));
    } catch (error) {
      return fail(
        this.target,
        'GIT_COMMAND_FAILED',
        error instanceof Error ? error.message : 'Could not purge worktrees.'
      );
    }
  }

  async performBranchAction(input: PerformBranchActionInput) {
    const result = performBranchActionGit(input);
    if (result.ok) return ok(this.target, { summary: result.summary });
    return fail(this.target, 'GIT_COMMAND_FAILED', result.message, {
      branchActionCode: result.code,
      detail: result.detail
    });
  }

  // ---- routed (WS-D 5) -------------------------------------------------

  async generateCommitMessageFromLocalDiff(input: GenerateCommitMessageInput) {
    const result = gatherCommitMessageDiff(input.worktreePath);
    if (!result.ok) {
      return fail(this.target, 'GIT_COMMAND_FAILED', result.message, {
        branchActionCode: result.code,
        detail: result.detail
      });
    }
    return ok(this.target, { diff: result.diff });
  }

  // ---- agent-facing repository reads (coo:1108.zg8m) --------------------

  /** Map a target-side read to the capability envelope; failures stay typed. */
  #read<T>(promise: Promise<T | RepositoryReadFailure>): Promise<CapabilityResult<T>> {
    return promise.then(
      result => {
        const failure = result as RepositoryReadFailure;
        if (failure && failure.ok === false) {
          return fail(this.target, failure.code, failure.message);
        }
        return ok(this.target, result as T);
      },
      () =>
        fail(this.target, 'TARGET_OPERATION_FAILED', 'The repository read failed on the target.')
    );
  }

  readCurrentDiff(input: ReadCurrentDiffInput) {
    return this.#read(readCurrentDiffGit(input));
  }

  readGitStatus(input: ReadGitStatusInput) {
    return this.#read(readGitStatusGit(input));
  }

  readRepositoryFile(input: ReadRepositoryFileInput) {
    return this.#read(readRepositoryFileGit(input));
  }

  searchRepositoryText(input: SearchRepositoryTextInput) {
    return this.#read(searchRepositoryTextGit(input));
  }

  // ---- routed (WS-D 6) -------------------------------------------------

  async launchAgent(_input: LaunchAgentInput) {
    return fail(
      this.target,
      'CAPABILITY_NOT_IMPLEMENTED',
      'Agent launch is owned by the CLI runner (`ovld runner` / `ovld launch`).'
    );
  }

  // ---- routed (coo:702) ------------------------------------------------

  /**
   * Read-only Latch probe on this machine. In-process is the transport that can
   * honestly answer it: the provider only exists here when the caller device is
   * the execution target, so the probe runs where the agent process would run.
   */
  async discoverLatch(input: DiscoverLatchInput) {
    const executable = input.executable?.trim() || DEFAULT_LATCH_EXECUTABLE;
    try {
      const result = discoverLatchForExecutionTarget({
        // A resolved provider carries the target id; the desktop bridge and dev
        // proxy do not, so they pass the caller's id to share one cache entry
        // with the runner probe on the same device.
        executionTargetId:
          this.target.executionTargetId ?? (input.executionTargetId?.trim() || 'local'),
        executable,
        cacheFilePath: defaultLatchDiscoveryCachePath(),
        force: input.force === true
      });
      return ok(this.target, result as DiscoverLatchResult);
    } catch (error) {
      return fail(
        this.target,
        'TARGET_OPERATION_FAILED',
        error instanceof Error ? error.message : 'Latch discovery failed on this device.'
      );
    }
  }

  async readLatchHostIdentity(input: LatchHostIdentityInput) {
    const identity = await readLatchHostIdentity(input);
    if (identity) return ok(this.target, identity);
    return fail(
      this.target,
      'TARGET_OPERATION_FAILED',
      'Latch Remote Link has no identity on this runner.'
    );
  }

  async inspectLatchSession(input: InspectLatchSessionInput) {
    try {
      return ok(this.target, await inspectLatchSession(input));
    } catch (error) {
      return failLatchCommand({
        target: this.target,
        error,
        fallback: 'Could not inspect the Latch session.'
      });
    }
  }

  async openLatchSession(input: OpenLatchSessionInput) {
    try {
      return ok(this.target, await openLatchSession(input));
    } catch (error) {
      return failLatchCommand({
        target: this.target,
        error,
        fallback: 'Could not open the Latch session.'
      });
    }
  }

  async stopLatchSession(input: StopLatchSessionInput) {
    try {
      return ok(this.target, await stopLatchSession(input));
    } catch (error) {
      return failLatchCommand({
        target: this.target,
        error,
        fallback: 'Could not stop the Latch session.'
      });
    }
  }

  /**
   * Deliver a user turn into a running Latch session over the v2 Conversation
   * Hub on loopback. A reachable gateway that declines the send is a *success*
   * carrying `refused`/`ambiguous` — only an unreachable or unusable gateway is
   * a capability failure. `operationId` is the idempotency key end to end, so a
   * retried job cannot deliver the same answer twice.
   */
  async sendLatchMessage(input: SendLatchMessageInput) {
    try {
      // Named fields only: a queued job's input is data, and must not be able to
      // choose the gateway, the environment or the socket this body uses.
      return ok(
        this.target,
        await sendLatchMessage({
          providerSessionId: input.providerSessionId,
          operationId: input.operationId,
          text: input.text,
          alert: input.alert,
          waitForIdleMs: input.waitForIdleMs,
          previousOperationId: input.previousOperationId,
          notAfter: input.notAfter
        })
      );
    } catch (error) {
      return failLatchCommand({
        target: this.target,
        error,
        fallback: 'Could not deliver the answer into the Latch session.'
      });
    }
  }

  async doctor() {
    return ok(this.target, { checks: runLocalTargetDoctorChecks() });
  }

  // ---- not yet routed (CLI-owned or future WS-D paths) -----------------

  prepareBranch(_input: PrepareBranchInput) {
    return this.#notImplemented();
  }

  #notImplemented(): Promise<CapabilityFailure> {
    return Promise.resolve(
      fail(
        this.target,
        'CAPABILITY_NOT_IMPLEMENTED',
        'This capability is not yet routed through the in-process provider.'
      )
    );
  }
}
