import type { RepositoryReadOperation } from './generated/api.js';
import { vocabulary } from './vocabulary.js';

export type {
  RepositoryReadOperation,
  RepositoryReadRequest,
  RepositoryReadResult
} from './generated/api.js';

/**
 * Agent-facing repository reads. Inputs name a registered binding; a model-supplied
 * absolute path is never accepted. The target enforces containment (including
 * symlinks), excludes credential and configured sensitive paths, disables external
 * diff/textconv and hooks, and never fetches, checks out, builds, or takes write intent.
 */
export const REPOSITORY_READ_OPERATIONS = vocabulary<RepositoryReadOperation>()([
  'observe',
  'tree',
  'branches',
  'worktrees',
  'git_status',
  'diff',
  'read_file',
  'search_text'
]);
export const REPOSITORY_READ_DEFAULT_BOUNDS = {
  readFileBytes: 64 * 1024,
  diffBytes: 128 * 1024,
  searchBytes: 128 * 1024,
  searchHits: 100,
  timeoutMs: 30 * 1000,
  /** Per-Git-call budget on the target, below the queue deadline. */
  targetCommandTimeoutMs: 20 * 1000,
  /** Files larger than this answer `oversized` with metadata only. */
  readFileCeilingBytes: 8 * 1024 * 1024,
  treeEntries: 500,
  treeEntriesMax: 2000,
  statusEntriesPerClass: 1000,
  searchLineChars: 400,
  searchQueryChars: 256,
  diffPaths: 50,
  concurrentReadsPerScope: 4
} as const;

/** `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`; reused on retry, never regenerated. */
export const REPOSITORY_READ_OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/** `unstaged`: worktree vs index; `staged`: index vs HEAD; `all`: worktree vs HEAD. */
export const PROJECT_RESOURCE_READ_CAPABILITY = 'projectResourceReads';

/** Runner capability flag: whole-file stage, unstage, discard and commit on project resources (ADR 0117). */
export const PROJECT_RESOURCE_WRITE_CAPABILITY = 'projectResourceWrites';

/** Runner capability flag: fetch, pull and push on project resources (ADR 0118). */
export const PROJECT_RESOURCE_SYNC_CAPABILITY = 'projectResourceSync';

/** Runner capability flag: branch and worktree changes on project resources (ADR 0119). */
export const PROJECT_RESOURCE_BRANCH_CAPABILITY = 'projectResourceBranches';

/** Runner capability flag: mark conflicts resolved and abort or continue a merge, rebase, cherry-pick or revert (ADR 0120). */
export const PROJECT_RESOURCE_CONFLICT_CAPABILITY = 'projectResourceConflicts';

export type RepositoryDiffScope = 'unstaged' | 'staged' | 'all';

export interface RepositoryReadBinding {
  executionTargetId: string;
  projectId: string;
  resourceKey: string;
}

export type RepositoryReadOutcome =
  | 'ok'
  | 'unavailable'
  | 'target_offline'
  | 'timeout'
  | 'denied'
  | 'binary'
  | 'oversized'
  | 'not_found';

export interface RepositoryGitStatusEntry {
  path: string;
  /** Rename/copy source, else null. */
  originalPath: string | null;
  /** Porcelain v2 `XY` index and worktree columns (`.` = unchanged). */
  index: string;
  worktree: string;
}

export interface RepositoryGitStatusData {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  staged: RepositoryGitStatusEntry[];
  unstaged: RepositoryGitStatusEntry[];
  untracked: string[];
  conflicted: RepositoryGitStatusEntry[];
}

export interface RepositoryDiffData {
  scope: RepositoryDiffScope;
  /** Unified diff of tracked files, sensitive sections withheld. */
  diff: string;
  /** Paths whose sections appear in `diff`. */
  files: string[];
  /** Sensitive paths whose content was withheld. */
  excludedPaths: string[];
}

export interface RepositoryFileData {
  relativePath: string;
  totalBytes: number;
  /** Null for `binary`/`oversized`. */
  totalLines: number | null;
  startLine: number | null;
  endLine: number | null;
  /** Null for `binary`/`oversized`. */
  content: string | null;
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
