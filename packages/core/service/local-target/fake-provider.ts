// A configurable fake provider for tests. It lets the local-and-cloud test
// matrices (design doc §9) swap in a target that reports canned
// observations/results without touching a real filesystem or Git. Every
// capability has a sensible default success; tests override individual
// capabilities through `handlers` and assert against the recorded `calls`.

import {
  type ProjectResourceReadInput,
  type ProjectResourceReadValue
} from './project-resource-read.ts';
import {
  type ProjectResourceWriteInput,
  type ProjectResourceWriteValue
} from './project-resource-write-git.ts';
import { fail, ok } from './result.ts';
import type {
  BranchListResult,
  CapabilityResult,
  CurrentDiffResult,
  DiscoverLatchInput,
  DiscoverLatchResult,
  DoctorResult,
  GenerateCommitMessageInput,
  GenerateCommitMessageResult,
  GitStatusData,
  InspectLatchSessionInput,
  InspectLatchSessionResult,
  LaunchAgentInput,
  LaunchAgentResult,
  ListBranchesInput,
  ListWorktreesInput,
  ListWorktreesResult,
  LocalTargetCapabilities,
  ObserveResourceInput,
  OpenLatchSessionInput,
  OpenLatchSessionResult,
  PerformBranchActionInput,
  PerformBranchActionResult,
  PrepareBranchInput,
  PrepareBranchResult,
  PurgeMergedWorktreesInput,
  PurgeWorktreesResult,
  ReadCurrentDiffInput,
  ReadGitStatusInput,
  ReadRepositoryFileInput,
  ReadRepositoryTreeInput,
  RemoveWorktreeInput,
  RepositoryFileData,
  RepositoryReadTargetValue,
  RepositorySearchData,
  RepositoryTreeResult,
  ResourceObservation,
  SearchRepositoryTextInput,
  SendLatchMessageInput,
  SendLatchMessageResult,
  StopLatchSessionInput,
  StopLatchSessionResult,
  TargetMetadata,
  WriteProjectMetadataInput,
  WriteProjectMetadataResult
} from './types.ts';

/** Partial override map: any capability not provided uses the default. */
export type FakeHandlers = Partial<{
  [K in keyof Omit<LocalTargetCapabilities, 'target'>]: LocalTargetCapabilities[K];
}>;

export interface FakeProviderOptions {
  target?: Partial<TargetMetadata>;
  handlers?: FakeHandlers;
}

const DEFAULT_TARGET: TargetMetadata = {
  executionTargetId: 'fake-target',
  deviceLabel: 'Fake Target',
  transport: 'fake'
};

export class FakeLocalTargetProvider implements LocalTargetCapabilities {
  async readProjectResource(
    input: ProjectResourceReadInput
  ): Promise<CapabilityResult<ProjectResourceReadValue>> {
    this.#record('readProjectResource', [input]);
    return (
      this.#handlers.readProjectResource?.(input) ??
      fail(this.target, 'CAPABILITY_NOT_IMPLEMENTED', 'No project resource read fixture.')
    );
  }

  async writeProjectResource(
    input: ProjectResourceWriteInput
  ): Promise<CapabilityResult<ProjectResourceWriteValue>> {
    this.#record('writeProjectResource', [input]);
    return (
      this.#handlers.writeProjectResource?.(input) ??
      fail(this.target, 'CAPABILITY_NOT_IMPLEMENTED', 'No project resource write fixture.')
    );
  }

  readonly target: TargetMetadata;
  readonly #handlers: FakeHandlers;
  /** Every capability call, in order, for assertions. */
  readonly calls: Array<{ capability: string; args: unknown[] }> = [];

  constructor(options: FakeProviderOptions = {}) {
    this.target = { ...DEFAULT_TARGET, ...options.target };
    this.#handlers = options.handlers ?? {};
  }

  #record(capability: string, args: unknown[]): void {
    this.calls.push({ capability, args });
  }

  async writeProjectMetadata(
    input: WriteProjectMetadataInput
  ): Promise<CapabilityResult<WriteProjectMetadataResult>> {
    this.#record('writeProjectMetadata', [input]);
    if (this.#handlers.writeProjectMetadata) return this.#handlers.writeProjectMetadata(input);
    return ok(this.target, {
      path: `${input.directoryPath}/.overlord/project.json`,
      written: true
    });
  }

  async observeResource(
    input: ObserveResourceInput
  ): Promise<CapabilityResult<ResourceObservation>> {
    this.#record('observeResource', [input]);
    if (this.#handlers.observeResource) return this.#handlers.observeResource(input);
    return ok(this.target, { state: 'available', observedAt: new Date(0).toISOString() });
  }

  async readRepositoryTree(
    input: ReadRepositoryTreeInput
  ): Promise<CapabilityResult<RepositoryTreeResult>> {
    this.#record('readRepositoryTree', [input]);
    if (this.#handlers.readRepositoryTree) return this.#handlers.readRepositoryTree(input);
    return ok(this.target, {
      rootPath: input.repoPath,
      gitRoot: input.repoPath,
      branch: 'main',
      commit: '0000000',
      entries: [],
      truncated: false
    });
  }

  async listBranches(input: ListBranchesInput): Promise<CapabilityResult<BranchListResult>> {
    this.#record('listBranches', [input]);
    if (this.#handlers.listBranches) return this.#handlers.listBranches(input);
    return ok(this.target, { local: ['main'], remote: [], current: 'main' });
  }

  async prepareBranch(input: PrepareBranchInput): Promise<CapabilityResult<PrepareBranchResult>> {
    this.#record('prepareBranch', [input]);
    if (this.#handlers.prepareBranch) return this.#handlers.prepareBranch(input);
    return ok(this.target, {
      branch: input.branch ?? 'fake-branch',
      baseBranch: 'main',
      worktreePath: input.useWorktree ? '/fake/worktrees/fake-branch' : null
    });
  }

  async listWorktrees(input: ListWorktreesInput): Promise<CapabilityResult<ListWorktreesResult>> {
    this.#record('listWorktrees', [input]);
    if (this.#handlers.listWorktrees) return this.#handlers.listWorktrees(input);
    return ok(this.target, { worktrees: [] });
  }

  async removeWorktree(
    input: RemoveWorktreeInput
  ): Promise<CapabilityResult<PurgeWorktreesResult>> {
    this.#record('removeWorktree', [input]);
    if (this.#handlers.removeWorktree) return this.#handlers.removeWorktree(input);
    return ok(this.target, { removed: [input.path], skipped: [] });
  }

  async purgeMergedWorktrees(
    input: PurgeMergedWorktreesInput
  ): Promise<CapabilityResult<PurgeWorktreesResult>> {
    this.#record('purgeMergedWorktrees', [input]);
    if (this.#handlers.purgeMergedWorktrees) return this.#handlers.purgeMergedWorktrees(input);
    return ok(this.target, { removed: [], skipped: [] });
  }

  async performBranchAction(
    input: PerformBranchActionInput
  ): Promise<CapabilityResult<PerformBranchActionResult>> {
    this.#record('performBranchAction', [input]);
    if (this.#handlers.performBranchAction) return this.#handlers.performBranchAction(input);
    return ok(this.target, { summary: `Performed ${input.action}` });
  }

  async readCurrentDiff(input: ReadCurrentDiffInput): Promise<CapabilityResult<CurrentDiffResult>> {
    this.#record('readCurrentDiff', [input]);
    if (this.#handlers.readCurrentDiff) return this.#handlers.readCurrentDiff(input);
    return ok(this.target, {
      outcome: 'ok',
      head: null,
      branch: null,
      observedAt: new Date(0).toISOString(),
      truncated: false,
      data: { scope: input.scope, diff: '', files: [], excludedPaths: [] }
    });
  }

  async readGitStatus(
    input: ReadGitStatusInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<GitStatusData | null>>> {
    this.#record('readGitStatus', [input]);
    if (this.#handlers.readGitStatus) return this.#handlers.readGitStatus(input);
    return ok(this.target, {
      outcome: 'ok',
      head: null,
      branch: null,
      observedAt: new Date(0).toISOString(),
      truncated: false,
      data: {
        branch: null,
        head: null,
        upstream: null,
        ahead: null,
        behind: null,
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: []
      }
    });
  }

  async readRepositoryFile(
    input: ReadRepositoryFileInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<RepositoryFileData | null>>> {
    this.#record('readRepositoryFile', [input]);
    if (this.#handlers.readRepositoryFile) return this.#handlers.readRepositoryFile(input);
    return ok(this.target, {
      outcome: 'not_found',
      head: null,
      branch: null,
      observedAt: new Date(0).toISOString(),
      truncated: false,
      data: null
    });
  }

  async searchRepositoryText(
    input: SearchRepositoryTextInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<RepositorySearchData | null>>> {
    this.#record('searchRepositoryText', [input]);
    if (this.#handlers.searchRepositoryText) return this.#handlers.searchRepositoryText(input);
    return ok(this.target, {
      outcome: 'ok',
      head: null,
      branch: null,
      observedAt: new Date(0).toISOString(),
      truncated: false,
      data: { query: input.query, caseSensitive: input.caseSensitive !== false, hits: [] }
    });
  }

  async generateCommitMessageFromLocalDiff(
    input: GenerateCommitMessageInput
  ): Promise<CapabilityResult<GenerateCommitMessageResult>> {
    this.#record('generateCommitMessageFromLocalDiff', [input]);
    if (this.#handlers.generateCommitMessageFromLocalDiff)
      return this.#handlers.generateCommitMessageFromLocalDiff(input);
    return ok(this.target, { diff: 'fake diff' });
  }

  async launchAgent(input: LaunchAgentInput): Promise<CapabilityResult<LaunchAgentResult>> {
    this.#record('launchAgent', [input]);
    if (this.#handlers.launchAgent) return this.#handlers.launchAgent(input);
    return ok(this.target, { launched: true, sessionId: null });
  }

  async discoverLatch(input: DiscoverLatchInput): Promise<CapabilityResult<DiscoverLatchResult>> {
    this.#record('discoverLatch', [input]);
    if (this.#handlers.discoverLatch) return this.#handlers.discoverLatch(input);
    // Default to "not installed": tests that care opt into a found Latch, and a
    // fake that silently claimed Latch was available would hide provider bugs.
    return ok(this.target, {
      state: 'not_installed',
      executable: input.executable?.trim() || 'latch',
      installCommand: 'install latch',
      checkedAt: '1970-01-01T00:00:00.000Z',
      latchSelectable: false,
      directSelectable: true
    });
  }

  async readLatchHostIdentity(
    input: Parameters<LocalTargetCapabilities['readLatchHostIdentity']>[0] = {}
  ): ReturnType<LocalTargetCapabilities['readLatchHostIdentity']> {
    this.#record('readLatchHostIdentity', [input]);
    return (
      this.#handlers.readLatchHostIdentity?.(input) ??
      fail(this.target, 'TARGET_OPERATION_FAILED', 'No simulated Latch host identity.')
    );
  }

  async inspectLatchSession(
    input: InspectLatchSessionInput
  ): Promise<CapabilityResult<InspectLatchSessionResult>> {
    this.#record('inspectLatchSession', [input]);
    if (this.#handlers.inspectLatchSession) return this.#handlers.inspectLatchSession(input);
    return ok(this.target, {
      providerSessionId: input.providerSessionId,
      name: input.providerSessionId,
      state: 'running',
      exitCode: null,
      inspectedAt: new Date(0).toISOString()
    });
  }

  async openLatchSession(
    input: OpenLatchSessionInput
  ): Promise<CapabilityResult<OpenLatchSessionResult>> {
    this.#record('openLatchSession', [input]);
    if (this.#handlers.openLatchSession) return this.#handlers.openLatchSession(input);
    return ok(this.target, {
      providerSessionId: input.providerSessionId,
      viewer: input.viewerKind,
      opened: true
    });
  }

  async stopLatchSession(
    input: StopLatchSessionInput
  ): Promise<CapabilityResult<StopLatchSessionResult>> {
    this.#record('stopLatchSession', [input]);
    if (this.#handlers.stopLatchSession) return this.#handlers.stopLatchSession(input);
    return ok(this.target, {
      providerSessionId: input.providerSessionId,
      state: 'stopping'
    });
  }

  async sendLatchMessage(
    input: SendLatchMessageInput
  ): Promise<CapabilityResult<SendLatchMessageResult>> {
    this.#record('sendLatchMessage', [input]);
    if (this.#handlers.sendLatchMessage) return this.#handlers.sendLatchMessage(input);
    return ok(this.target, {
      providerSessionId: input.providerSessionId,
      operationId: input.operationId,
      status: 'accepted',
      reason: null,
      deliveredAt: new Date(0).toISOString()
    });
  }

  async doctor(): Promise<CapabilityResult<DoctorResult>> {
    this.#record('doctor', []);
    if (this.#handlers.doctor) return this.#handlers.doctor();
    return ok(this.target, { checks: [] });
  }
}
