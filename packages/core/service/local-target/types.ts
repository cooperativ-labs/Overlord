// The local-target capability contract (`LocalTargetCapabilities`; see the
// Runner Layer in contract/architecture.md).
//
// All checkout-local work — Git, worktrees, file/metadata writes, resource
// observations, agent launch — flows through this single interface. Callers
// depend on the interface, never on ad-hoc `existsSync`/`git` calls. Several
// interchangeable *provider transports* implement it (in-process, desktop
// bridge, runner queue, and a fake for tests); the resolver in `registry.ts`
// picks the transport from the selected target.
//
// This module is intentionally dependency-free and lives in `@overlord/core` so
// the REST API, Runner/CLI, and Desktop layers can all share one contract.
// Payload types are defined natively here (not as REST DTOs from
// `@overlord/contract`) to keep the boundary clean; the backend in-process
// provider adapts between these payloads and its DTOs.
import type { LocalTargetErrorCode, TargetObservationState } from '@overlord/contract';

import { CLAUDE_WAKE } from '../claude-cloud-wake-policy.ts';
import type { LatchHostIdentityInput, LatchHostIdentityResult } from '../latch-host-identity.ts';

import type {
  ProjectResourceReadInput,
  ProjectResourceReadValue
} from './project-resource-read.ts';
import type {
  ProjectResourceWriteInput,
  ProjectResourceWriteValue
} from './project-resource-write-git.ts';

// REST DTOs generated from contract/api/openapi.yaml (ADR 0006).
export type { LocalTargetErrorCode, TargetObservationState } from '@overlord/contract';

/**
 * The error codes at runtime, for rehydrating a stored failure envelope that
 * crossed a process boundary as plain JSON. Anything unrecognized becomes
 * `UNKNOWN` rather than being trusted verbatim.
 */
export const LOCAL_TARGET_ERROR_CODES = [
  'LOCAL_TARGET_REQUIRED',
  'LOCAL_TARGET_UNREACHABLE',
  'RESOURCE_MISSING',
  'NOT_GIT_REPOSITORY',
  'PERMISSION_DENIED',
  'GIT_COMMAND_FAILED',
  'CAPABILITY_NOT_IMPLEMENTED',
  'LOCAL_TARGET_TIMEOUT',
  'LOCAL_TARGET_UNSUPPORTED',
  'TARGET_OPERATION_FAILED',
  'LATCH_SESSION_ABSENT',
  'UNKNOWN'
] as const satisfies readonly LocalTargetErrorCode[];

/** Narrow an untrusted string to a {@link LocalTargetErrorCode}, else `UNKNOWN`. */
export function toLocalTargetErrorCode(value: unknown): LocalTargetErrorCode {
  return typeof value === 'string' &&
    (LOCAL_TARGET_ERROR_CODES as readonly string[]).includes(value)
    ? (value as LocalTargetErrorCode)
    : 'UNKNOWN';
}

/** Which transport actually served a capability call. */
export type CapabilityTransport = 'in_process' | 'desktop_bridge' | 'runner_queue' | 'fake';

/**
 * Enough metadata to explain *where* an operation ran. Carried on every result
 * (success or failure) so the UI can show the originating target/device.
 */
export interface TargetMetadata {
  /** The `execution_targets.id` this provider acts for, or null when unresolved. */
  executionTargetId: string | null;
  /** Human-readable device/target label for the UI. */
  deviceLabel: string | null;
  /** The transport that produced the result. */
  transport: CapabilityTransport;
}

export interface CapabilitySuccess<T> {
  ok: true;
  value: T;
  target: TargetMetadata;
}

export interface CapabilityFailure {
  ok: false;
  code: LocalTargetErrorCode;
  message: string;
  details?: unknown;
  target: TargetMetadata;
}

/** Discriminated result for every capability — never throw raw errors across it. */
export type CapabilityResult<T> = CapabilitySuccess<T> | CapabilityFailure;

// ---- Per-capability payloads (§4 table) ---------------------------------

export interface WriteProjectMetadataInput {
  directoryPath: string;
  projectId: string;
  projectName?: string | null;
  resourceId: string;
  resourceKey?: string | null;
  executionTargetId?: string | null;
  isPrimary: boolean;
}
export interface WriteProjectMetadataResult {
  /** Absolute path of the written `.overlord/project.json`. */
  path: string;
  written: boolean;
}

export interface ObserveResourceInput {
  resourceId: string;
  /** The recorded checkout path to observe on this target. */
  path: string;
}
export interface ResourceObservation {
  state: TargetObservationState;
  gitRoot?: string | null;
  branch?: string | null;
  commit?: string | null;
  /** ISO-8601 timestamp of when the target made the observation. */
  observedAt: string;
}

export interface ReadRepositoryTreeInput {
  resourceId: string;
  /** Absolute checkout path resolved by the backend before crossing this boundary. */
  repoPath: string;
  /** Repo-relative subdirectory to list; null/empty lists the root. */
  subPath?: string | null;
  /** Upper bound on returned entries (the target default applies when absent). */
  maxEntries?: number | null;
}
export interface RepositoryTreeEntry {
  name: string;
  /** Repo-relative path. */
  path: string;
  type: 'file' | 'directory';
  parentPath: string | null;
  depth: number;
}
export interface RepositoryTreeResult {
  rootPath: string;
  gitRoot: string;
  branch: string | null;
  commit: string | null;
  entries: RepositoryTreeEntry[];
  truncated: boolean;
}

export interface ListBranchesInput {
  resourceId: string;
  /** Absolute checkout path resolved by the backend before crossing this boundary. */
  repoPath: string;
}
export interface BranchListResult {
  local: string[];
  remote: string[];
  current: string | null;
}

export interface PrepareBranchInput {
  missionId: string;
  /** Force a specific branch name (the `--branch` escape hatch). */
  branch?: string | null;
  /** Prepare a dedicated worktree (vs. a branch-only checkout). */
  useWorktree?: boolean;
}
export interface PrepareBranchResult {
  branch: string;
  baseBranch: string;
  /** Worktree path when a worktree was prepared, else null (branch-only). */
  worktreePath: string | null;
}

/** Raw worktree row returned by the local target before REST enrichment. */
export interface ManagedWorktreeEntry {
  path: string;
  branch: string | null;
  primaryRepoPath: string;
  dirty: boolean;
}

export interface ListWorktreesInput {
  worktreeRoot: string;
  projects: Array<{ primaryRepoPath: string }>;
}

export interface ListWorktreesResult {
  worktrees: ManagedWorktreeEntry[];
}

export interface RemoveWorktreeInput {
  path: string;
  primaryRepoPath: string;
  /** Remove even when the worktree is dirty (dirty-protection override). */
  force?: boolean;
}

/**
 * Either the caller already knows which worktrees to purge, or it asks the
 * target to work that out. A control-plane backend has no filesystem, so it can
 * only ever send the `discover` form; the desktop bridge, which does, resolves
 * the entries itself and sends them explicitly.
 */
export type PurgeMergedWorktreesInput =
  | { entries: Array<{ path: string; primaryRepoPath: string }>; discover?: false }
  | {
      discover: true;
      /** Repository whose worktrees are enumerated. */
      primaryRepoPath: string;
      /**
       * Only worktrees under this root are managed by Overlord. Omit it and the
       * target resolves its own root — the honest default, since the root comes
       * from that machine's environment and home directory.
       */
      worktreeRoot?: string;
    };

export interface PurgeWorktreesResult {
  removed: string[];
  skipped: Array<{ path: string; reason: string }>;
}

export type BranchActionKind = 'integrate' | 'commit' | 'push_parent' | 'publish';

export interface PerformBranchActionInput {
  action: BranchActionKind;
  branchName: string;
  baseBranch: string;
  worktreePath: string;
  primaryRepoPath: string;
  message?: string;
}

export interface PerformBranchActionResult {
  summary: string;
}

// ---- Agent-facing repository reads (contract v152, coo:1108.zg8m) ---------
//
// Every input names the registered resource root the backend resolved for this
// target (`repoPath`; the runner rebinds it to the claim's resolved directory)
// plus repository-relative paths only. Content-level outcomes travel in the
// success value; infrastructure problems (missing checkout, not a repository)
// are capability failures.

/** Content-level outcome of one repository read on the target. */
export type RepositoryReadTargetOutcome =
  | 'ok'
  | 'binary'
  | 'oversized'
  | 'not_found'
  | 'denied'
  | 'unavailable'
  | 'timeout';

export interface RepositoryReadTargetInput {
  resourceId: string;
  /** Registered resource root on this target; never caller- or model-supplied. */
  repoPath: string;
}

/** Common envelope for the read capabilities added for coo:1108. */
export interface RepositoryReadTargetValue<T> {
  outcome: RepositoryReadTargetOutcome;
  head: string | null;
  branch: string | null;
  /** ISO-8601 time the target made the observation. */
  observedAt: string;
  truncated: boolean;
  /** Short reason for a non-`ok` outcome; never raw Git or filesystem text. */
  message?: string;
  data: T;
}

export interface ReadGitStatusInput extends RepositoryReadTargetInput {
  requireExactRoot?: boolean;
  maxEntriesPerClass?: number;
}
export interface GitStatusEntry {
  path: string;
  originalPath: string | null;
  index: string;
  worktree: string;
}
export interface GitStatusData {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  staged: GitStatusEntry[];
  unstaged: GitStatusEntry[];
  untracked: string[];
  conflicted: GitStatusEntry[];
}

export type CurrentDiffScope = 'unstaged' | 'staged' | 'all';

/**
 * Resource-addressed current diff. Replaces the earlier mission-keyed
 * declaration, which had no implementation or caller; the commit-message diff
 * shares its argument builder (`current-diff-git.ts`).
 */
export interface ReadCurrentDiffInput extends RepositoryReadTargetInput {
  requireExactRoot?: boolean;
  scope: CurrentDiffScope;
  relativePaths?: string[] | null;
  maxBytes?: number;
}
export interface CurrentDiffData {
  scope: CurrentDiffScope;
  diff: string;
  files: string[];
  excludedPaths: string[];
}
export type CurrentDiffResult = RepositoryReadTargetValue<CurrentDiffData | null>;

export interface ReadRepositoryFileInput extends RepositoryReadTargetInput {
  filesystemOnly?: boolean;
  relativePath: string;
  /** 1-based inclusive. */
  startLine?: number | null;
  endLine?: number | null;
  maxBytes?: number;
}
export interface RepositoryFileData {
  relativePath: string;
  totalBytes: number;
  totalLines: number | null;
  startLine: number | null;
  endLine: number | null;
  content: string | null;
}

export interface SearchRepositoryTextInput extends RepositoryReadTargetInput {
  query: string;
  relativePath?: string | null;
  caseSensitive?: boolean;
  maxHits?: number;
  maxBytes?: number;
}
export interface RepositorySearchHit {
  path: string;
  line: number;
  text: string;
}
export interface RepositorySearchData {
  query: string;
  caseSensitive: boolean;
  hits: RepositorySearchHit[];
}

export interface GenerateCommitMessageInput {
  /** Absolute worktree path resolved by the backend before crossing this boundary. */
  worktreePath: string;
}
export interface GenerateCommitMessageResult {
  /** Local diff text for the backend summarizer (Automations Layer). */
  diff: string;
}

export interface LaunchAgentInput {
  executionRequestId: string;
}
export interface LaunchAgentResult {
  launched: boolean;
  sessionId?: string | null;
}

/**
 * Probe Latch on the execution target (coo:702). Read-only: it runs
 * `latch capabilities --json` and never installs or upgrades anything. It must
 * run on the device where the agent process will run, which is exactly what
 * this capability boundary guarantees — a browser or hosted backend cannot
 * answer it for a machine it is not.
 */
export interface DiscoverLatchInput {
  /** Executable to probe; defaults to the provider's `latch`. */
  executable?: string | null;
  /**
   * Execution target this probe is for, so a settings probe and a runner probe
   * on the same device share one cache entry. Providers that already know their
   * target ignore a mismatching value in favour of their own.
   */
  executionTargetId?: string | null;
  /** Skip the per-target cache and re-probe. */
  force?: boolean;
}

/** Capability flags reported by `latch capabilities --json`. */
export interface LatchCapabilityFlagsPayload {
  create: boolean;
  openViewer: boolean;
  localAttach: boolean;
  cloudAttach: boolean;
  selfUpdate: boolean;
  extensions: string[];
}

/**
 * Three distinguishable discovery states. `directSelectable` is always true —
 * direct execution remains offerable no matter what Latch reports.
 */
export type DiscoverLatchResult =
  | {
      state: 'found';
      executable: string;
      resolvedPath: string;
      protocolVersion: number;
      productVersion: string;
      capabilities: LatchCapabilityFlagsPayload;
      checkedAt: string;
      latchSelectable: boolean;
      directSelectable: true;
    }
  | {
      state: 'not_installed';
      executable: string;
      /** Standalone install command to present; Overlord never runs it. */
      installCommand: string;
      checkedAt: string;
      latchSelectable: boolean;
      directSelectable: true;
    }
  | {
      state: 'incompatible';
      executable: string;
      resolvedPath: string | null;
      protocolVersion: number | null;
      productVersion: string | null;
      /** Stable id of what is missing, e.g. `create` or `protocolVersion`. */
      missingCapability: string;
      detail: string;
      checkedAt: string;
      latchSelectable: boolean;
      directSelectable: true;
    };

export interface LatchSessionInput {
  providerSessionId: string;
  executable?: string | null;
}

export type InspectLatchSessionInput = LatchSessionInput;

export interface InspectLatchSessionResult {
  providerSessionId: string;
  name: string;
  state: 'running' | 'exited' | 'stopping' | 'lost';
  exitCode: number | null;
  inspectedAt: string;
  /** Latch-confirmed process exit time; absent on older runners. */
  endedAt?: string | null;
}

export interface OpenLatchSessionInput extends LatchSessionInput {
  viewerKind: string;
  /**
   * Overlord's window-or-tab preference for this session. Optional so a caller
   * that has not resolved one keeps today's behavior (a new window); when
   * present it is sent to Latch explicitly rather than deferring to Latch's own
   * stored default.
   */
  openAs?: 'window' | 'tab' | null;
}

export interface OpenLatchSessionResult {
  providerSessionId: string;
  viewer: string;
  opened: boolean;
  /** Shape Latch reports it used; null when the CLI predates `latch open --as`. */
  behavior?: 'window' | 'tab' | null;
}

export type StopLatchSessionInput = LatchSessionInput;

export interface StopLatchSessionResult {
  providerSessionId: string;
  state: 'running' | 'exited' | 'stopping' | 'lost';
}

/**
 * Deliver one user turn into a running Latch session (coo:833). The body speaks
 * Latch v2's Conversation Hub on loopback; it is the only sanctioned way an
 * answer to a blocking question reaches a running agent, and it never
 * synthesizes keystrokes or resumes a headless copy of the session.
 */
export interface SendLatchMessageInput extends LatchSessionInput {
  alert?: { connector: 'claude' | 'codex'; authorize: () => Promise<void> };
  /**
   * Caller-supplied idempotency key for this delivery. It is the Latch
   * `operationId` *and* the queue's idempotency key, so a retried call can
   * never deliver the same answer twice.
   */
  operationId: string;
  /** The message text delivered as a user turn. */
  text: string;
  /**
   * How long to wait for a `working`/`starting` session to become able to
   * accept a message before refusing. Defaults to 30s in the provider body.
   */
  waitForIdleMs?: number;
  /**
   * An earlier attempt whose outcome is unconfirmed. The body asks Latch for
   * its receipt before sending and sends nothing when it was delivered.
   */
  previousOperationId?: string;
  /** ISO-8601 deadline; past it the body refuses without contacting Latch. */
  notAfter?: string;
}

export interface SendLatchMessageResult {
  held?: boolean;
  pollingOnly?: boolean;
  providerSessionId: string;
  operationId: string;
  /**
   * Latch's own `operation_result` status. `ambiguous` means the send may or
   * may not have landed — callers record it and never resend.
   */
  status: 'accepted' | 'refused' | 'ambiguous';
  /** Latch's `state.sendMessage.reason` when refused; null otherwise. */
  reason: string | null;
  /** True when an earlier attempt's receipt proved delivery and nothing was sent. */
  reconciled?: boolean;
  deliveredAt: string;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
}
export interface DoctorResult {
  checks: DoctorCheck[];
}

/**
 * The local-target capability interface. One per resolved target; the `target`
 * metadata describes which device/transport this instance acts for. Every
 * method returns a {@link CapabilityResult} rather than throwing.
 */
export interface LocalTargetCapabilities {
  readProjectResource(
    input: ProjectResourceReadInput
  ): Promise<CapabilityResult<ProjectResourceReadValue>>;
  writeProjectResource(
    input: ProjectResourceWriteInput
  ): Promise<CapabilityResult<ProjectResourceWriteValue>>;
  readonly target: TargetMetadata;

  writeProjectMetadata(
    input: WriteProjectMetadataInput
  ): Promise<CapabilityResult<WriteProjectMetadataResult>>;
  observeResource(input: ObserveResourceInput): Promise<CapabilityResult<ResourceObservation>>;
  readRepositoryTree(
    input: ReadRepositoryTreeInput
  ): Promise<CapabilityResult<RepositoryTreeResult>>;
  listBranches(input: ListBranchesInput): Promise<CapabilityResult<BranchListResult>>;
  prepareBranch(input: PrepareBranchInput): Promise<CapabilityResult<PrepareBranchResult>>;
  listWorktrees(input: ListWorktreesInput): Promise<CapabilityResult<ListWorktreesResult>>;
  removeWorktree(input: RemoveWorktreeInput): Promise<CapabilityResult<PurgeWorktreesResult>>;
  purgeMergedWorktrees(
    input: PurgeMergedWorktreesInput
  ): Promise<CapabilityResult<PurgeWorktreesResult>>;
  performBranchAction(
    input: PerformBranchActionInput
  ): Promise<CapabilityResult<PerformBranchActionResult>>;
  readCurrentDiff(input: ReadCurrentDiffInput): Promise<CapabilityResult<CurrentDiffResult>>;
  readGitStatus(
    input: ReadGitStatusInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<GitStatusData | null>>>;
  readRepositoryFile(
    input: ReadRepositoryFileInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<RepositoryFileData | null>>>;
  searchRepositoryText(
    input: SearchRepositoryTextInput
  ): Promise<CapabilityResult<RepositoryReadTargetValue<RepositorySearchData | null>>>;
  generateCommitMessageFromLocalDiff(
    input: GenerateCommitMessageInput
  ): Promise<CapabilityResult<GenerateCommitMessageResult>>;
  launchAgent(input: LaunchAgentInput): Promise<CapabilityResult<LaunchAgentResult>>;
  discoverLatch(input: DiscoverLatchInput): Promise<CapabilityResult<DiscoverLatchResult>>;
  readLatchHostIdentity(
    input: LatchHostIdentityInput
  ): Promise<CapabilityResult<LatchHostIdentityResult>>;
  inspectLatchSession(
    input: InspectLatchSessionInput
  ): Promise<CapabilityResult<InspectLatchSessionResult>>;
  openLatchSession(input: OpenLatchSessionInput): Promise<CapabilityResult<OpenLatchSessionResult>>;
  stopLatchSession(input: StopLatchSessionInput): Promise<CapabilityResult<StopLatchSessionResult>>;
  sendLatchMessage(input: SendLatchMessageInput): Promise<CapabilityResult<SendLatchMessageResult>>;
  doctor(): Promise<CapabilityResult<DoctorResult>>;
}

/** The capability method names, useful for generic dispatch/registries. */
export type CapabilityName = keyof Omit<LocalTargetCapabilities, 'target'>;

/**
 * The capability names at runtime. Generic dispatchers (the runner executor,
 * the queue metadata parser) validate against this list and fail closed on
 * anything else, so an unknown or misspelled name can never reach a provider.
 * The `satisfies` clause makes the compiler reject a list that drifts from
 * {@link LocalTargetCapabilities}.
 */
export const LOCAL_TARGET_CAPABILITY_NAMES = [
  'writeProjectMetadata',
  'observeResource',
  'readRepositoryTree',
  'listBranches',
  'prepareBranch',
  'listWorktrees',
  'removeWorktree',
  'purgeMergedWorktrees',
  'performBranchAction',
  'readCurrentDiff',
  'readGitStatus',
  'readProjectResource',
  'writeProjectResource',
  'readRepositoryFile',
  'searchRepositoryText',
  'generateCommitMessageFromLocalDiff',
  'launchAgent',
  'discoverLatch',
  'readLatchHostIdentity',
  'inspectLatchSession',
  'openLatchSession',
  'stopLatchSession',
  'sendLatchMessage',
  'doctor'
] as const satisfies readonly CapabilityName[];

/** Every capability that may be carried over the runner queue. */
export type QueueableCapabilityName = Exclude<CapabilityName, 'launchAgent'> | typeof CLAUDE_WAKE;

/** Type guard: is `value` a capability the runner queue will execute? */
export function isQueueableCapabilityName(value: unknown): value is QueueableCapabilityName {
  return (
    typeof value === 'string' &&
    value !== 'launchAgent' &&
    (value === CLAUDE_WAKE || (LOCAL_TARGET_CAPABILITY_NAMES as readonly string[]).includes(value))
  );
}
