import {
  DEFAULT_USER_TOKEN_TTL_DAYS,
  generateUserTokenSecret,
  hashUserTokenSecret,
  listActiveTokenScopeGrants,
  type Permission,
  PERMISSIONS,
  scopeGrantsForPreset,
  USER_TOKEN_HASH_ALGORITHM,
  USER_TOKEN_PREFIX
} from '@overlord/auth';
import type {
  ArtifactDto,
  CreateArtifactBody,
  CreateInboxItemBody,
  CreateMissionBody,
  CreateObjectiveBody,
  CreateProjectBody,
  CreateProjectResourceBody,
  CreateProjectStatusBody,
  CreateProjectTagBody,
  CreateUserTokenBody,
  CreateUserTokenResultDto,
  DefaultProjectPreferenceDto,
  DeliveryReportPayloadV1,
  GenerateCommitMessageResultDto,
  InboxItemDto,
  InboxMissionDto,
  InboxMissionReason,
  InboxMissionsResponse,
  InitializeProjectBody,
  InitializeProjectResultDto,
  MissionBranchDto,
  MissionBranchListDto,
  MissionCreatedFromDto,
  MissionDeliveriesDto,
  MissionDetailDto,
  MissionDto,
  MissionEventDto,
  MissionFileChangesDto,
  MissionReferenceSearchResponse,
  MissionScheduleDto,
  MissionSearchDateField,
  MissionWorktreePreference,
  ObjectiveDto,
  ObjectiveFileChangesDto,
  PreviewScheduleBody,
  ProfileDto,
  ProjectDto,
  ProjectListLifecycle,
  ProjectRepositoryDto,
  ProjectResourceDto,
  ProjectStatusDto,
  ProjectTagDto,
  PurgeWorktreesResultDto,
  RemoveWorktreeBody,
  ReorderBoardColumnBody,
  ReorderObjectivesBody,
  ReorderProjectsBody,
  ReorderProjectStatusesBody,
  RunQueueWaitingReason,
  ScheduleDto,
  ScheduleInput,
  SearchResponseV3,
  SharedContextEntryDto,
  StatusType,
  TokenScope,
  UpdateArtifactBody,
  UpdateInboxItemBody,
  UpdateMissionBody,
  UpdateObjectiveBody,
  UpdateProfileBody,
  UpdateProjectBody,
  UpdateProjectResourceBody,
  UpdateProjectResourceSourceBody,
  UpdateProjectStatusBody,
  UpdateProjectTagBody,
  UpdateUserTokenBody,
  UpsertSharedContextBody,
  UserTokenDto,
  WorktreeDto
} from '@overlord/contract';
import {
  ACTIVE_OBJECTIVE_STATES,
  EXECUTION_BEGUN_OBJECTIVE_STATES,
  isObjectiveStateIn,
  MISSION_EVIDENCE_LIST_LIMIT,
  normalizeAgentLaunchFlags,
  PARALLEL_BLOCKING_OBJECTIVE_STATES,
  QUEUED_OBJECTIVE_STATES
} from '@overlord/contract';
import type { CreatedGitHubRepositoryDto } from '@overlord/contract/ext/github';
import { launchRequestSql } from '@overlord/core/service/current-objective-attempt';
import {
  OBJECTIVE_COMPLETED_AT_ASSIGNMENT,
  OBJECTIVE_LAUNCHED_AT_ASSIGNMENT,
  OBJECTIVE_REOPENABLE_STATES,
  OBJECTIVE_REOPENED_AT_ASSIGNMENT,
  OBJECTIVE_STARTED_AT_ASSIGNMENT
} from '@overlord/core/service/objective-lifecycle-timestamps';
import {
  bindBool,
  type DatabaseClient,
  formatObjectiveDisplayId,
  OBJECTIVE_STATES,
  type ObjectiveState,
  type SqlDialect
} from '@overlord/database';
import path from 'node:path';
import { toUSVString } from 'node:util';

import {
  missionWorktreePath,
  previewMissionBranch
} from '../packages/core/service/branch-planning.ts';
import { listObjectiveFileChanges } from '../packages/core/service/changes.ts';
import { claudeWakeOrchestrationSql } from '../packages/core/service/claude-cloud-wake.ts';
import { CLAUDE_WAKE_TOPIC } from '../packages/core/service/claude-cloud-wake-policy.ts';
import type { ServiceContext } from '../packages/core/service/context.ts';
import type { CreationOrigin } from '../packages/core/service/context.ts';
import { listMissionConversationLinks } from '../packages/core/service/conversation-links.ts';
import { readDeliveryReport } from '../packages/core/service/delivery-report.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import {
  ACTIVE_EXECUTION_REQUEST_STATUSES,
  LAUNCHABLE_OBJECTIVE_STATES
} from '../packages/core/service/execution-requests.ts';
import {
  declareActingDeviceTarget,
  NO_EXECUTION_TARGET_REGISTERED,
  readActorLaunchSessionDefaults
} from '../packages/core/service/execution-targets.ts';
import {
  enqueueLiveActivityRefreshForMission,
  enqueueLiveActivityStartForMission
} from '../packages/core/service/live-activity-jobs.ts';
import {
  resolveBackendResourceProvider,
  resolveManagedWorktreeRoot,
  UnavailableProvider
} from '../packages/core/service/local-target/index.ts';
import type {
  CapabilityFailure,
  TargetMetadata
} from '../packages/core/service/local-target/types.ts';
import {
  loadMissionBranchObservationsForMissions,
  mergeMissionBranchObservation
} from '../packages/core/service/mission-branch-observations.ts';
import { closedElsewhere } from '../packages/core/service/mission-items.ts';
import {
  applyMissionItemSupersedeRules,
  repointMissionItemsProject
} from '../packages/core/service/mission-items.ts';
import { advanceMissionNarrativeEvidence } from '../packages/core/service/mission-narrative.ts';
import { searchMissionReferencesInProject } from '../packages/core/service/mission-reference-search.ts';
import {
  clearMissionSchedule as clearMissionScheduleService,
  getMissionSchedule as getMissionScheduleService,
  getScheduleSummary,
  type MissionScheduleSummary,
  previewScheduleDueDatetime,
  scheduleInputFromSummary,
  upsertMissionSchedule as upsertMissionScheduleService
} from '../packages/core/service/mission-schedules.ts';
import {
  allocateWorkspaceSearchLimits,
  mergeWorkspaceSearchV3,
  searchWorkspaceMissions,
  searchWorkspaceMissionsV3,
  toSearchResponseV3
} from '../packages/core/service/mission-search.ts';
import {
  assignMissionTags as assignMissionTagsOnCreate,
  createMissionWithObjectives,
  insertArtifactRow,
  insertObjective as createObjectiveOnMission,
  missionEventLaunchAttribution,
  nextMissionSequence,
  topBoardPosition,
  writeSharedContext
} from '../packages/core/service/missions.ts';
import { emitNotification } from '../packages/core/service/notifications/notifications.ts';
import {
  isObjectiveSummaryStale,
  isSummaryEligibleInstruction,
  loadObjectiveBriefRow,
  normalizeObjectiveSummaryInput,
  objectiveBriefActorFromOrigin,
  objectiveBriefChangedFields,
  objectiveBriefPatchAssignments,
  type ObjectiveBriefWarning,
  type ObjectiveSummaryGenerationMode,
  planObjectiveBriefForUpdate,
  requestObjectiveSummaryGeneration
} from '../packages/core/service/objective-brief.ts';
import {
  lockMissionObjectiveQueue,
  ObjectiveQueueError,
  planQueuedObjectiveReorder,
  planReopenToQueueHead
} from '../packages/core/service/objective-queue.ts';
import { sqlObjectiveStates } from '../packages/core/service/objective-state-sql.ts';
import {
  agentInstructionsFromProfileMetadata,
  avatarUrlFromProfileMetadata,
  editorSchemeFromProfileMetadata,
  mergeProfileMetadataJson
} from '../packages/core/service/profiles.ts';
import { resolveProjectExecutionTargetForLaunch } from '../packages/core/service/project-execution-target.ts';
import { deriveProjectResourceKey } from '../packages/core/service/project-resource-key.ts';
import { loadProjectResourceLatchHosts } from '../packages/core/service/project-resource-latch-host.ts';
import {
  PROJECT_ATTACH_INSTRUCTIONS_SETTINGS_KEY,
  readProjectAttachInstructions,
  seedDefaultProjectStatuses
} from '../packages/core/service/projects.ts';
import { parseMetadataJson } from '../packages/core/service/records.ts';
import {
  enqueueObjectiveAfterLastQueuedSibling,
  enqueueRunQueueDispatch,
  removeRunQueueEntryForObjective,
  retireRunQueueIfEmpty,
  syncRunQueueOrderFromMissionPositions
} from '../packages/core/service/run-queue.ts';
import {
  loadTargetResourceObservations,
  mergeResourceStatusWithObservation,
  type TargetResourceObservationRow
} from '../packages/core/service/target-resource-observations.ts';
import {
  hashSessionKey,
  initialTitleFromInstruction,
  isTruthyFlag,
  jsonTextFieldSql,
  slugify,
  toCreatedByKind
} from '../packages/core/service/util.ts';
import { enqueueObjectiveBriefComposeJob } from '../packages/core/service/worker-jobs.ts';
import {
  bindVerifiedProviderRepository,
  createWorkspaceResource,
  getWorkspaceResource,
  githubRepositoryFullNameFromUrl,
  linkProjectResourceToWorkspaceResource,
  listWorkspaceResourceProjectLinks
} from '../packages/core/service/workspace-resources.ts';

import { generateCommitMessageFromDiff } from './automation/commit-message-automation.ts';
import {
  generateMissionTitleNow,
  scheduleMissionTitleGeneration
} from './automation/title-automation.ts';
import { listMissionTerminalSessions } from './execution/latch-sessions.ts';
import { dequeueObjective, listMissionExecutionRequests } from './execution/launch.ts';
import { resolveProjectLocalTargetProvider } from './execution/local-target-mutation-queue.ts';
import {
  bindProjectGitHubRepositoryToResources,
  createProjectInitialization,
  type ProjectInitializationRow,
  readProjectInitialization,
  readProjectInitializationById,
  recordPrivateRepositoryLink,
  recordProvisioningFailure,
  recordProvisioningSuccess
} from './ext/github/service.ts';
import {
  buildWebappServiceContextForWorkspace,
  DATABASE_DIALECT,
  enqueueWebhookEventRest,
  findActiveMembershipId,
  getActiveTokenId,
  getActiveTokenProjectIds,
  getActorWorkspaceUserId,
  getAuthorizedWorkspacesContext,
  getImplicitWorkspaceIdOrNull,
  newId,
  nowIso,
  orderByLabelAsc,
  projectInTokenScope,
  recordChange,
  requireDatabaseClient,
  resolveActiveProfileId,
  resolveCallerProfileIdOrLoopbackOperator,
  restChangeAttribution
} from './db.ts';
import {
  deferredWorkEntries,
  deferredWorkItemDto,
  findResolution,
  loadResolutions
} from './deferred-work.ts';
import { ApiError } from './errors.ts';
import {
  copyInboxAttachmentsToWorkspace,
  repointInboxAttachmentsTx,
  tombstoneInboxItemAttachmentsTx
} from './inbox-attachments.ts';
import { resolveObjectiveIdForRest } from './objective-ref.ts';
import { getActiveOrganizationIdOrNull } from './organizations.ts';
import {
  actorCan,
  loadActorRoles,
  requireMissionPermission,
  requireObjectivePermission,
  requireProjectPermission,
  requireWorkspacePermission
} from './rbac.ts';
import { removeStoredObjects } from './storage.ts';

export { ApiError };

/** Control-plane provider: never touches linked checkout paths on the server (WS-F3). */
function checkoutControlPlaneProvider(target: TargetMetadata) {
  return resolveBackendResourceProvider(false, target);
}

function throwCheckoutLocalRequired(): never {
  throw new ApiError(
    409,
    'Checkout-local work must run on a local execution target (Overlord Desktop or the dev invoke proxy).',
    'The hosted Overlord backend stores metadata and queues work, but it cannot inspect or mutate your local filesystem.',
    'LOCAL_FILESYSTEM_UNAVAILABLE'
  );
}

/**
 * How long a REST handler waits for a queued capability call before answering.
 * The job is not cancelled by the wait ending — a `LOCAL_TARGET_TIMEOUT` means
 * "still running over there", which callers render as in-progress.
 */
const BRANCH_ACTION_WAIT_MS = 15_000;
const WORKTREE_MUTATION_WAIT_MS = 15_000;

/**
 * Map a local-target capability failure onto the HTTP error the surfaces already
 * understand. "No target could serve this" keeps the long-standing
 * `LOCAL_FILESYSTEM_UNAVAILABLE` contract so the desktop client still falls back
 * to its own bridge. `LOCAL_TARGET_TIMEOUT` never reaches here: it is not a
 * failure, and each caller decides what "still running" looks like.
 */
function throwLocalTargetCapabilityFailure(failure: CapabilityFailure): never {
  if (failure.code === 'LOCAL_TARGET_REQUIRED' || failure.code === 'LOCAL_TARGET_UNREACHABLE') {
    throwCheckoutLocalRequired();
  }
  const details =
    failure.details && typeof failure.details === 'object' && !Array.isArray(failure.details)
      ? (failure.details as Record<string, unknown>)
      : {};
  throw new ApiError(
    409,
    failure.message,
    typeof details.detail === 'string' ? details.detail : undefined,
    typeof details.branchActionCode === 'string' ? details.branchActionCode : failure.code
  );
}

/** Metadata for capability calls that must not run on the control-plane backend. */
function backendTargetMetadata(executionTargetId: string | null): TargetMetadata {
  return { executionTargetId, deviceLabel: null, transport: 'in_process' };
}

// The default workflow seeded for every new project. The schema enforces (via
// partial unique indexes) at most one default, one `execute`, and one `review`
// status per project, so this set is intentionally one of each.
// ---- row shapes ----------------------------------------------------------

interface ProjectRow {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  description: string | null;
  settings_json: string;
  status: string;
  created_at: string;
  updated_at: string;
  revision: number;
  mission_count: number;
  position: number | null;
}

const PROJECT_COLOR_SETTINGS_KEY = 'overlord.color';
const PROJECT_DEFAULT_BRANCH_SETTINGS_KEY = 'overlord.defaultBranch';
const PROJECT_PRE_LAUNCH_COMMANDS_SETTINGS_KEY = 'overlord.preLaunchCommands';
const PROJECT_LAUNCH_ENV_VARS_SETTINGS_KEY = 'overlord.launchEnvVars';

function readProjectStringSetting(settingsJson: string, key: string): string | null {
  try {
    const parsed = JSON.parse(settingsJson) as Record<string, unknown>;
    const value = parsed[key];
    return typeof value === 'string' && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function readProjectColor(settingsJson: string): string | null {
  return readProjectStringSetting(settingsJson, PROJECT_COLOR_SETTINGS_KEY);
}

// The project-configured base/parent branch for mission branches. `null` means
// "not configured"; callers fall back to the repo default (`main`).
function readProjectDefaultBranch(settingsJson: string): string | null {
  return readProjectStringSetting(settingsJson, PROJECT_DEFAULT_BRANCH_SETTINGS_KEY);
}

// Normalize an unknown settings value to a clean `string[]` of non-empty,
// trimmed command lines. Anything that is not an array of strings yields `[]`.
function normalizePreLaunchCommands(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const commands: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim()) commands.push(entry.trim());
  }
  return commands;
}

// Normalize an unknown settings value to a clean `Record<string, string>` of
// launch env vars. Keys are trimmed and blank keys dropped; values are coerced
// to strings and preserved verbatim (an empty value is legitimate).
function normalizeLaunchEnvVars(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const vars: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (typeof rawValue === 'string') vars[key] = rawValue;
  }
  return vars;
}

// The project's configured pre-launch command lines (see
// `ProjectDto.preLaunchCommands`). Exported for the Runner Layer, which reads
// them directly from a claimed request's project settings row.
export function readProjectPreLaunchCommands(settingsJson: string): string[] {
  try {
    const parsed = JSON.parse(settingsJson) as Record<string, unknown>;
    return normalizePreLaunchCommands(parsed[PROJECT_PRE_LAUNCH_COMMANDS_SETTINGS_KEY]);
  } catch {
    return [];
  }
}

// The project's configured launch environment variables (see
// `ProjectDto.launchEnvVars`). Exported for the Runner Layer, which reads them
// directly from a claimed request's project settings row.
export function readProjectLaunchEnvVars(settingsJson: string): Record<string, string> {
  try {
    const parsed = JSON.parse(settingsJson) as Record<string, unknown>;
    return normalizeLaunchEnvVars(parsed[PROJECT_LAUNCH_ENV_VARS_SETTINGS_KEY]);
  } catch {
    return {};
  }
}

// Conservative branch-name validation for the user-entered default branch. The
// authoritative check (`git check-ref-format`) happens in the Runner Layer when
// it actually cuts/operates on the branch; this just rejects obviously invalid
// input at the REST boundary (whitespace, control chars, and the characters git
// forbids in ref names).
function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 255) return false;
  if (/[\s~^:?*[\\]/.test(branch)) return false;
  if (branch.includes('..') || branch.includes('@{')) return false;
  if (branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.lock')) return false;
  if (branch.startsWith('-') || branch.startsWith('.')) return false;
  return true;
}

function buildProjectSettingsJson({ color }: { color?: string }): string {
  if (!color) return '{}';
  return JSON.stringify({ [PROJECT_COLOR_SETTINGS_KEY]: color });
}

function mergeProjectSettingsJson(
  existingJson: string,
  updates: {
    color?: string | null;
    defaultBranch?: string | null;
    preLaunchCommands?: string[];
    launchEnvVars?: Record<string, string>;
    attachInstructions?: string | null;
  }
): string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(existingJson) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (updates.color !== undefined) {
    if (updates.color) {
      parsed[PROJECT_COLOR_SETTINGS_KEY] = updates.color;
    } else {
      delete parsed[PROJECT_COLOR_SETTINGS_KEY];
    }
  }
  if (updates.defaultBranch !== undefined) {
    if (updates.defaultBranch) {
      parsed[PROJECT_DEFAULT_BRANCH_SETTINGS_KEY] = updates.defaultBranch;
    } else {
      delete parsed[PROJECT_DEFAULT_BRANCH_SETTINGS_KEY];
    }
  }
  if (updates.preLaunchCommands !== undefined) {
    if (updates.preLaunchCommands.length > 0) {
      parsed[PROJECT_PRE_LAUNCH_COMMANDS_SETTINGS_KEY] = updates.preLaunchCommands;
    } else {
      delete parsed[PROJECT_PRE_LAUNCH_COMMANDS_SETTINGS_KEY];
    }
  }
  if (updates.launchEnvVars !== undefined) {
    if (Object.keys(updates.launchEnvVars).length > 0) {
      parsed[PROJECT_LAUNCH_ENV_VARS_SETTINGS_KEY] = updates.launchEnvVars;
    } else {
      delete parsed[PROJECT_LAUNCH_ENV_VARS_SETTINGS_KEY];
    }
  }
  if (updates.attachInstructions !== undefined) {
    if (updates.attachInstructions) {
      parsed[PROJECT_ATTACH_INSTRUCTIONS_SETTINGS_KEY] = updates.attachInstructions;
    } else {
      delete parsed[PROJECT_ATTACH_INSTRUCTIONS_SETTINGS_KEY];
    }
  }
  return JSON.stringify(parsed);
}

interface ProjectStatusRow {
  id: string;
  workspace_id: string;
  project_id: string;
  key: string;
  name: string;
  type: string;
  position: number;
  is_default: number;
  is_terminal: number;
  revision: number;
}

const STATUS_TYPES: StatusType[] = [
  'draft',
  'next',
  'execute',
  'review',
  'complete',
  'blocked',
  'cancelled'
];

function assertValidStatusType(type: string): StatusType {
  if (!STATUS_TYPES.includes(type as StatusType)) {
    throw new ApiError(400, 'Invalid status type');
  }
  return type as StatusType;
}

function isTerminalStatusType(type: StatusType): boolean {
  return type === 'complete' || type === 'cancelled';
}

async function uniqueStatusKey(
  db: DatabaseClient,
  { name, projectId }: { name: string; projectId: string }
): Promise<string> {
  const base = slugify(name).replace(/-/g, '_');
  let key = base;
  let suffix = 2;
  while (
    await db.get(`SELECT 1 FROM project_statuses WHERE project_id = ? AND key = ?`, [
      projectId,
      key
    ])
  ) {
    key = `${base}_${suffix}`;
    suffix += 1;
  }
  return key;
}

async function getProjectStatusRow(
  db: DatabaseClient,
  statusId: string,
  projectId: string
): Promise<ProjectStatusRow> {
  const row = (await db.get(
    `SELECT id, workspace_id, project_id, key, name, type, position, is_default, is_terminal, revision
         FROM project_statuses
        WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
    [statusId, projectId]
  )) as ProjectStatusRow | undefined;
  if (!row) throw new ApiError(404, 'Status not found');
  return row;
}

async function assertUniqueStatusName(
  db: DatabaseClient,
  {
    name,
    excludeStatusId,
    projectId
  }: {
    name: string;
    excludeStatusId?: string;
    projectId: string;
  }
): Promise<void> {
  const existing = await db.get(
    `SELECT 1 FROM project_statuses
        WHERE project_id = ? AND deleted_at IS NULL AND lower(name) = lower(?)
          AND id != ?`,
    [projectId, name, excludeStatusId ?? '']
  );
  if (existing) throw new ApiError(409, `A status named "${name}" already exists`);
}

async function countActiveStatusesByType(
  db: DatabaseClient,
  { type, projectId }: { type: string; projectId: string }
): Promise<number> {
  const row = (await db.get(
    `SELECT COUNT(*) AS count FROM project_statuses
        WHERE project_id = ? AND type = ? AND deleted_at IS NULL`,
    [projectId, type]
  )) as { count: number };
  return row.count;
}

async function countMissionsOnStatus(db: DatabaseClient, statusId: string): Promise<number> {
  const row = (await db.get(
    `SELECT COUNT(*) AS count FROM missions WHERE status_id = ? AND deleted_at IS NULL`,
    [statusId]
  )) as { count: number };
  return row.count;
}

async function clearProjectDefaultStatuses(
  db: DatabaseClient,
  { now, projectId }: { now: string; projectId: string }
): Promise<void> {
  await db.run(
    `UPDATE project_statuses
        SET is_default = ?, updated_at = ?, revision = revision + 1
      WHERE project_id = ? AND is_default = ? AND deleted_at IS NULL`,
    [bindBool(DATABASE_DIALECT, false), now, projectId, bindBool(DATABASE_DIALECT, true)]
  );
}

interface ProjectResourceRow {
  id: string;
  workspace_id: string;
  project_id: string;
  resource_key: string;
  label: string | null;
  is_primary: number;
  access_mode: string | null;
  status: string;
  workspace_resource_id?: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
}

interface ProjectResourceSourceRow {
  id: string;
  resource_id: string;
  execution_target_id: string | null;
  source_kind: string;
  descriptor_json: string;
  observed_revision: string | null;
  observed_content_digest: string | null;
}

function sourcePath(source: ProjectResourceSourceRow | null | undefined): string {
  if (!source || source.source_kind !== 'local_checkout') return '';
  try {
    const value = (JSON.parse(source.descriptor_json) as { path?: unknown }).path;
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function toSourceDto(source: ProjectResourceSourceRow) {
  let descriptor: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(source.descriptor_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) descriptor = parsed;
  } catch {
    descriptor = {};
  }
  const rawLaunchDefaults = descriptor.launchDefaults;
  const launchDefaults: Record<
    string,
    { preCommand: string; flags: ReturnType<typeof normalizeAgentLaunchFlags> }
  > = {};
  if (
    rawLaunchDefaults &&
    typeof rawLaunchDefaults === 'object' &&
    !Array.isArray(rawLaunchDefaults)
  ) {
    for (const [agentKey, value] of Object.entries(rawLaunchDefaults)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const config = value as { preCommand?: unknown; flags?: unknown };
      launchDefaults[agentKey] = {
        preCommand: typeof config.preCommand === 'string' ? config.preCommand : '',
        flags: normalizeAgentLaunchFlags(config.flags)
      };
    }
  }
  return {
    id: source.id,
    executionTargetId: source.execution_target_id,
    sourceKind: source.source_kind,
    descriptor,
    launchDefaults,
    observedRevision: source.observed_revision,
    observedContentDigest: source.observed_content_digest
  };
}

interface MissionRow {
  id: string;
  workspace_id: string;
  project_id: string;
  display_id: string;
  sequence_number: number;
  title: string;
  status_id: string;
  previous_status_id: string | null;
  status_entered_at?: string | null;
  status_type: string;
  board_position: number;
  priority: string | null;
  assigned_workspace_user_id: string | null;
  notes_text: string | null;
  schedule_id: string | null;
  due_datetime: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  active_branch: string | null;
  branch_override: string | null;
  worktree_preference: string | null;
  allow_parallel_objectives?: unknown;
  objective_count: number;
  completed_objective_count: number;
  has_executing_objective: number;
  has_completed_objective: number;
  has_pending_objective_with_instructions: number;
  has_unseen_blocking_question: number;
  has_unseen_returned_to_execute: number;
  draft_objective_resource_key: string | null;
  created_by_kind: string | null;
  created_by_agent: string | null;
  created_by_workspace_user_id: string | null;
  created_by_token_id?: string | null;
  created_by_token_label?: string | null;
  /**
   * Only selected by `selectMissionsSql`, which the detail read goes through.
   * The search projection omits it: nothing renders
   * `createdFrom` on a card, and resolving it would cost a join per row.
   */
  created_by_session_id?: string | null;
}

interface ObjectiveRow {
  id: string;
  workspace_id: string;
  project_id: string;
  mission_id: string;
  position: number;
  title: string | null;
  instruction_text: string;
  state: string;
  queue_member?: number;
  assigned_agent: string | null;
  model: string | null;
  reasoning_effort: string | null;
  resource_key: string | null;
  launch_config_json: string | null;
  created_at: string;
  updated_at: string;
  launched_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  reopened_at?: string | null;
  revision: number;
  branch: string | null;
  external_session_id?: string | null;
  display_key: string;
  mission_display_id?: string;
  created_by_kind: string | null;
  created_by_agent: string | null;
  created_by_workspace_user_id: string | null;
  queue_entry_id?: string | null;
  queue_id?: string | null;
  queue_name?: string | null;
  queue_position?: number | null;
  queue_state?: string | null;
  queue_blocked_reason?: string | null;
  queue_waiting_reason?: string | null;
  queue_waiting_on_objective_id?: string | null;
  queue_waiting_on_objective_display_key?: string | null;
  queue_attempt_count?: number | null;
  // Brief state (ADR 0057). Every ObjectiveDto read selects `o.*`.
  title_source?: string | null;
  title_status?: string | null;
  summary?: string | null;
  summary_source?: string | null;
  summary_instruction_hash?: string | null;
  summary_status?: string | null;
  summary_failure_code?: string | null;
  summary_suppressed?: unknown;
  summary_revision?: number | string | null;
  summary_updated_at?: string | Date | null;
  summary_author_workspace_user_id?: string | null;
  summary_author_agent?: string | null;
}

// ---- serializers ---------------------------------------------------------

function toProjectDto(r: ProjectRow): ProjectDto {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    color: readProjectColor(r.settings_json),
    defaultBranch: readProjectDefaultBranch(r.settings_json),
    status: r.status as ProjectDto['status'],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revision: r.revision,
    missionCount: r.mission_count,
    position: r.position ?? 0,
    preLaunchCommands: readProjectPreLaunchCommands(r.settings_json),
    launchEnvVars: readProjectLaunchEnvVars(r.settings_json),
    attachInstructions: readProjectAttachInstructions(r.settings_json)
  };
}

function toStatusDto(r: ProjectStatusRow): ProjectStatusDto {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    projectId: r.project_id,
    key: r.key,
    name: r.name,
    type: r.type as StatusType,
    position: r.position,
    isDefault: isTruthyFlag(r.is_default),
    isTerminal: isTruthyFlag(r.is_terminal)
  };
}

async function toProjectResourceDto(
  r: ProjectResourceRow,
  observationsByResourceId: Map<string, TargetResourceObservationRow> = new Map(),
  sources: ProjectResourceSourceRow[] = []
): Promise<ProjectResourceDto> {
  const source = sources.find(item => item.source_kind === 'local_checkout') ?? sources[0] ?? null;
  const merged = mergeResourceStatusWithObservation({
    lifecycleStatus: r.status,
    resourceExecutionTargetId: source?.execution_target_id ?? null,
    observation: observationsByResourceId.get(r.id)
  });
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    projectId: r.project_id,
    executionTargetId: source?.execution_target_id ?? null,
    resourceKey: r.resource_key,
    workspaceResourceId: r.workspace_resource_id ?? null,
    type: (source?.source_kind === 'local_checkout'
      ? 'local_directory'
      : (source?.source_kind ?? 'remote_directory')) as ProjectResourceDto['type'],
    label: r.label,
    path: sourcePath(source),
    isPrimary: isTruthyFlag(r.is_primary),
    accessMode: isTruthyFlag(r.is_primary)
      ? 'read_write'
      : r.access_mode === 'read'
        ? 'read'
        : 'read_write',
    status: merged.status as ProjectResourceDto['status'],
    observedAt: merged.observedAt,
    observationSource: merged.observedAt ? 'client' : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revision: r.revision,
    sources: sources.map(toSourceDto)
  };
}

async function executionTargetBelongsToWorkspace(
  db: DatabaseClient,
  executionTargetId: string,
  workspaceId: string
): Promise<boolean> {
  const row = (await db.get(
    `SELECT id FROM execution_targets
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [executionTargetId, workspaceId]
  )) as { id: string } | undefined;
  return Boolean(row);
}

/**
 * Resolve the execution target a `local_checkout` source belongs to (contract v39).
 *
 * An explicit id names an already-declared target and creates nothing — that is how
 * an ordinary browser edits a source for a target someone else declared. Omitting it
 * means "the machine I am calling from holds this path", which is the second and only
 * other declaration act; it requires a real machine-local identity and is refused with
 * `no_execution_target_registered` otherwise, rather than inferring a target from the
 * caller. Git/URL sources never reach here: they are project-global by construction.
 */
async function resolveResourceExecutionTargetId(
  db: DatabaseClient,
  workspaceId: string,
  executionTargetId: string | null | undefined
): Promise<string | null> {
  if (executionTargetId === undefined) {
    const workspaceUserId = await requireWorkspacePermission({
      workspaceId,
      permission: PERMISSIONS.PROJECT_UPDATE,
      db,
      notFoundMessage: 'Project not found'
    });
    const ctx = await buildWebappServiceContextForWorkspace(workspaceId, db, workspaceUserId);
    try {
      return (await declareActingDeviceTarget({ ctx, declaration: 'local_checkout_link' }))
        .executionTargetId;
    } catch (error) {
      if (error instanceof ServiceError && error.code === NO_EXECUTION_TARGET_REGISTERED) {
        throw new ApiError(
          error.status,
          `${error.message} To link a directory from a browser, choose an execution target that already exists; otherwise run the link from that machine's CLI or desktop app.`,
          undefined,
          error.code
        );
      }
      throw error;
    }
  }

  if (executionTargetId === null) return null;

  const trimmed = executionTargetId.trim();
  if (!trimmed) return null;
  if (!(await executionTargetBelongsToWorkspace(db, trimmed, workspaceId))) {
    throw new ApiError(404, 'Execution target not found');
  }
  return trimmed;
}

async function getProjectResourceRow(
  db: DatabaseClient,
  projectId: string,
  resourceId: string,
  permission: Permission = PERMISSIONS.PROJECT_READ
): Promise<ProjectResourceRow> {
  await getProject(projectId, db, permission);
  const row = (await db.get(
    `SELECT id, workspace_id, project_id, resource_key, label,
              is_primary, access_mode, status, workspace_resource_id, created_at, updated_at, revision
         FROM project_resources
        WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
    [resourceId, projectId]
  )) as ProjectResourceRow | undefined;
  if (!row) throw new ApiError(404, 'Resource not found');
  return row;
}

async function clearPrimaryResourcesForTarget(
  db: DatabaseClient,
  {
    projectId,
    now
  }: {
    projectId: string;
    now: string;
  }
): Promise<void> {
  await db.run(
    `UPDATE project_resources
      SET is_primary = ?, updated_at = ?, revision = revision + 1
    WHERE project_id = ? AND deleted_at IS NULL AND is_primary = ?`,
    [bindBool(DATABASE_DIALECT, false), now, projectId, bindBool(DATABASE_DIALECT, true)]
  );
}

async function promoteFallbackPrimary(
  db: DatabaseClient,
  {
    projectId,
    now
  }: {
    projectId: string;
    now: string;
  }
): Promise<void> {
  const primary = (await db.get(
    `SELECT id FROM project_resources
      WHERE project_id = ? AND deleted_at IS NULL AND is_primary = ? LIMIT 1`,
    [projectId, bindBool(DATABASE_DIALECT, true)]
  )) as { id: string } | undefined;
  if (primary) return;

  const fallback = (await db.get(
    `SELECT id FROM project_resources
      WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`,
    [projectId]
  )) as { id: string } | undefined;
  if (!fallback) return;

  await db.run(
    `UPDATE project_resources
        SET is_primary = ?, updated_at = ?, revision = revision + 1
      WHERE id = ?`,
    [bindBool(DATABASE_DIALECT, true), now, fallback.id]
  );
}

function toMissionDto(r: MissionRow, tags: ProjectTagDto[] = []): MissionDto {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    projectId: r.project_id,
    displayId: r.display_id,
    sequenceNumber: r.sequence_number,
    title: r.title,
    statusId: r.status_id,
    previousStatusId: r.previous_status_id ?? null,
    statusEnteredAt: r.status_entered_at ?? null,
    statusType: r.status_type as StatusType,
    boardPosition: r.board_position,
    priority: r.priority as MissionDto['priority'],
    assignedWorkspaceUserId: r.assigned_workspace_user_id,
    notes: r.notes_text,
    scheduleId: r.schedule_id,
    dueDatetime: r.due_datetime,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revision: r.revision,
    objectiveCount: r.objective_count,
    completedObjectiveCount: r.completed_objective_count,
    hasExecutingObjective: r.has_executing_objective === 1,
    hasCompletedObjective: r.has_completed_objective === 1,
    hasPendingObjectiveWithInstructions: r.has_pending_objective_with_instructions === 1,
    hasUnseenBlockingQuestion: r.has_unseen_blocking_question === 1,
    hasUnseenReturnedToExecute: r.has_unseen_returned_to_execute === 1,
    allowParallelObjectives: isTruthyFlag(r.allow_parallel_objectives),
    draftObjectiveResourceKey: r.draft_objective_resource_key?.trim() || null,
    tags,
    createdByKind: toCreatedByKind(r.created_by_kind),
    createdByAgent: r.created_by_agent ?? null,
    createdByWorkspaceUserId: r.created_by_workspace_user_id ?? null,
    createdByToken:
      r.created_by_token_id &&
      r.created_by_token_label !== null &&
      r.created_by_token_label !== undefined
        ? { tokenId: r.created_by_token_id, label: r.created_by_token_label }
        : null
  };
}

// Derives the mission-panel branch status from the real git state in the project's
// primary worktree. `active_branch` being set means a branch was prepared, so the
// floor is `created`; we upgrade to `published` once a remote ref exists, to
// `merged_unpushed` once the branch has landed in the *local* base but the base
// has not been pushed, and to `merged` once it has landed in the *remote* base.
//
// The `merged` / `merged_unpushed` split is the intermediate the merge-with-parent
// flow needs: Action A advances the local parent to contain the branch (→
// `merged_unpushed`); Action B pushes that parent to origin (→ `merged`). The
// flow uses a `--no-ff` merge commit on the parent precisely so the parent tip
// diverges from the branch tip, keeping this derivation unambiguous (a plain
// fast-forward would leave parent and branch tips identical and indistinguishable
// from a freshly-cut branch — see contract/data/README.md `mission_branch_observations`).
async function deriveBranchStatus(_input: {
  projectId: string;
  branchName: string;
  baseBranch: string | null;
  executionTargetId?: string | null;
}): Promise<'created' | 'published' | 'merged_unpushed' | 'merged'> {
  // Live git status is observed on the client via the desktop bridge (WS-F2/F3).
  return 'created';
}

async function getProjectSlug(projectId: string, workspaceId: string): Promise<string> {
  const row = (await requireDatabaseClient().get(
    `SELECT slug FROM projects WHERE id = ? AND workspace_id = ?`,
    [projectId, workspaceId]
  )) as { slug: string } | undefined;
  return row?.slug ?? 'project';
}

// The fallback base/parent branch when neither project configuration nor an
// inspectable primary checkout can provide one.
const FALLBACK_BASE_BRANCH = 'main';

async function primaryCheckoutBranch(
  _projectId: string,
  _executionTargetId?: string | null
): Promise<string | null> {
  return null;
}

// Resolves the base/parent branch for new mission branches: the project-
// configured default branch (Resources settings) when set, otherwise the branch
// checked out in the project's primary/main worktree, otherwise `main`.
async function resolveProjectBaseBranch(
  projectId: string,
  workspaceId: string,
  executionTargetId?: string | null
): Promise<string> {
  const row = (await requireDatabaseClient().get(
    `SELECT settings_json FROM projects WHERE id = ? AND workspace_id = ?`,
    [projectId, workspaceId]
  )) as { settings_json: string } | undefined;
  return (
    (row && readProjectDefaultBranch(row.settings_json)) ||
    (await primaryCheckoutBranch(projectId, executionTargetId)) ||
    FALLBACK_BASE_BRANCH
  );
}

async function preparedBaseBranch(
  missionId: string,
  workspaceId: string,
  branchName: string
): Promise<string | null> {
  const rows = (await requireDatabaseClient().all(
    `SELECT payload_json FROM mission_events
        WHERE workspace_id = ? AND mission_id = ?
          AND payload_json IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 50`,
    [workspaceId, missionId]
  )) as { payload_json: string | null }[];

  for (const row of rows) {
    if (!row.payload_json) continue;
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      let payloadBranch = '';
      if (typeof payload.branchName === 'string') {
        payloadBranch = payload.branchName.trim();
      } else if (typeof payload.branch === 'string') {
        payloadBranch = payload.branch.trim();
      }
      const baseBranch = typeof payload.baseBranch === 'string' ? payload.baseBranch.trim() : '';
      if (payloadBranch === branchName && baseBranch) return baseBranch;
    } catch {
      // Ignore unrelated or legacy event payloads.
    }
  }
  return null;
}

async function resolveMissionBaseBranch({
  projectId,
  missionId,
  workspaceId,
  branchName,
  executionTargetId
}: {
  projectId: string;
  missionId: string;
  workspaceId: string;
  branchName: string;
  executionTargetId?: string | null;
}): Promise<string> {
  return (
    (await preparedBaseBranch(missionId, workspaceId, branchName)) ||
    (await resolveProjectBaseBranch(projectId, workspaceId, executionTargetId))
  );
}

// Normalizes the raw `missions.worktree_preference` column to the contract type.
// Unknown values (forward-compat with future modes) read as "inherit" (null).
function parseWorktreePreference(value: string | null): MissionWorktreePreference | null {
  return value === 'worktree' || value === 'branch' ? value : null;
}

// Resolves a mission's effective branch behavior by combining its per-mission
// preference with the acting user's automation default (coo:9). When the
// preference is null the mission inherits the user default (the original
// behavior); `'worktree'`/`'branch'` opt an individual mission in regardless.
async function resolveBranchAutomation(
  preference: MissionWorktreePreference | null,
  ctx: ServiceContext
): Promise<{
  automationEnabled: boolean;
  willPrepareBranch: boolean;
  willUseWorktree: boolean;
}> {
  const { worktreeBranchAutomationEnabled: automationEnabled } =
    await readActorLaunchSessionDefaults({ ctx });
  const willPrepareBranch =
    preference === 'worktree' ||
    preference === 'branch' ||
    (preference === null && automationEnabled);
  const willUseWorktree = preference === 'worktree' || (preference === null && automationEnabled);
  return { automationEnabled, willPrepareBranch, willUseWorktree };
}

// Where a prepared branch actually lives. Worktree-mode missions live in their
// dedicated worktree (the canonical path); branch-only missions are checked out
// in the project's primary repo. Prefer git's view of where the branch is
// checked out, falling back to the canonical worktree path.
async function resolvePreparedWorktreePath({
  fallback
}: {
  projectId: string;
  branchName: string;
  fallback: string;
  executionTargetId?: string | null;
}): Promise<string> {
  return fallback;
}

// Derives the mission-panel branch metadata from `missions.active_branch` (the
// source of truth the runner writes). When it is null no branch has been
// prepared yet, so we surface the planner's predicted name with a pending status.
async function missionBranchDto(row: MissionRow): Promise<MissionBranchDto> {
  const ctx = await buildWebappServiceContextForWorkspace(row.workspace_id);
  const executionTargetId = await resolveProjectExecutionTargetForLaunch({
    ctx,
    projectId: row.project_id
  });
  const projectSlug = await getProjectSlug(row.project_id, row.workspace_id);
  const worktreeRoot = resolveManagedWorktreeRoot();
  const resourceKey = await primaryResourceKey(row.project_id, row.workspace_id, executionTargetId);
  const overrideBranch = row.branch_override?.trim() || null;
  const worktreePreference = parseWorktreePreference(row.worktree_preference);
  const { automationEnabled, willPrepareBranch, willUseWorktree } = await resolveBranchAutomation(
    worktreePreference,
    ctx
  );
  const name = row.active_branch?.trim();
  if (name) {
    const baseBranch = await resolveMissionBaseBranch({
      projectId: row.project_id,
      missionId: row.id,
      workspaceId: row.workspace_id,
      branchName: name,
      executionTargetId
    });
    const canonical = missionWorktreePath({
      worktreeRoot,
      projectSlug,
      resourceKey,
      branch: name
    });
    const worktreePath = await resolvePreparedWorktreePath({
      projectId: row.project_id,
      branchName: name,
      fallback: canonical,
      executionTargetId
    });
    const branch = {
      name,
      baseBranch,
      worktreePath,
      status: await deriveBranchStatus({
        projectId: row.project_id,
        branchName: name,
        baseBranch,
        executionTargetId
      }),
      dirty: false,
      overrideBranch,
      worktreeAutomationEnabled: automationEnabled,
      worktreePreference,
      willPrepareBranch,
      willUseWorktree
    };
    const observations = await loadMissionBranchObservationsForMissions({
      ctx,
      executionTargetId,
      missionIds: [row.id],
      resourceKey
    });
    return mergeMissionBranchObservation({
      controlPlaneBranch: branch,
      observation: observations.get(row.id)
    });
  }

  // No branch prepared yet: preview the name the next launch will use. A pinned
  // override wins over the planner's canonical prediction so the panel reflects
  // exactly what the next launch will prepare.
  const baseBranch = await resolveProjectBaseBranch(
    row.project_id,
    row.workspace_id,
    executionTargetId
  );
  const preview = previewMissionBranch({
    mission: { title: row.title, sequence: row.sequence_number },
    project: { slug: projectSlug },
    resourceKey,
    base: baseBranch,
    worktreeRoot
  });
  const previewName = overrideBranch ?? preview.branch;
  return {
    name: previewName,
    baseBranch: preview.baseBranch,
    worktreePath:
      previewName === preview.branch
        ? preview.worktreePath
        : missionWorktreePath({
            worktreeRoot,
            projectSlug,
            resourceKey,
            branch: previewName
          }),
    status: 'pending',
    // No branch/worktree exists yet, so there is nothing to be dirty.
    dirty: false,
    overrideBranch,
    worktreeAutomationEnabled: automationEnabled,
    worktreePreference,
    willPrepareBranch,
    willUseWorktree
  };
}

// ---- Branch actions (merge with parent / push / publish) -----------------
//
// Git mutations route through the local-target capability provider (WS-D 4).
// The REST layer resolves mission/project paths, then calls
// `performBranchAction` on an in-process provider when co-located.

export type BranchActionName = 'integrate' | 'commit' | 'push_parent' | 'publish';

interface BranchActionContext {
  missionId: string;
  projectId: string;
  /** The mission's own workspace — not necessarily the caller's active one. */
  workspaceId: string;
  branchName: string;
  baseBranch: string;
  worktreePath: string;
  primaryRepoPath: string;
}

async function resolveProjectResourceScopeTargetId(
  projectId: string,
  workspaceId: string
): Promise<string | null> {
  return resolveProjectExecutionTargetForLaunch({
    ctx: await buildWebappServiceContextForWorkspace(workspaceId),
    projectId
  });
}

// Shared scoped lookup behind primaryResource/resourceByKey: rows scoped to the
// resolved execution target beat global (NULL-target) rows, then the primary
// flag and creation order break ties.
async function activeResourceRow({
  projectId,
  workspaceId,
  resourceKey = null,
  executionTargetId
}: {
  projectId: string;
  workspaceId: string;
  resourceKey?: string | null;
  executionTargetId?: string | null;
}): Promise<{ id: string; path: string; resource_key: string } | undefined> {
  const targetId =
    executionTargetId === undefined
      ? await resolveProjectResourceScopeTargetId(projectId, workspaceId)
      : executionTargetId;

  const conditions = [
    'pr.project_id = ?',
    'pr.workspace_id = ?',
    `pr.status = 'active'`,
    'pr.deleted_at IS NULL',
    `prs.source_kind = 'local_checkout'`
  ];
  const params: unknown[] = [projectId, workspaceId];
  if (resourceKey !== null) {
    conditions.push('pr.resource_key = ?');
    params.push(resourceKey);
  }
  const orderBy: string[] = [];
  if (targetId !== null) {
    conditions.push('(prs.execution_target_id = ? OR prs.execution_target_id IS NULL)');
    params.push(targetId);
    orderBy.push('CASE WHEN prs.execution_target_id = ? THEN 0 ELSE 1 END');
    params.push(targetId);
  }
  orderBy.push('pr.is_primary DESC', 'pr.created_at ASC');

  const db = requireDatabaseClient();
  const pathExpression =
    db.dialect === 'postgres'
      ? "prs.descriptor_json->>'path'"
      : "json_extract(prs.descriptor_json, '$.path')";
  return (await db.get(
    `SELECT pr.id, ${pathExpression} AS path, pr.resource_key FROM project_resources pr
        JOIN project_resource_sources prs ON prs.resource_id = pr.id AND prs.deleted_at IS NULL
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${orderBy.join(', ')}
        LIMIT 1`,
    params
  )) as { id: string; path: string; resource_key: string } | undefined;
}

async function primaryResource(
  projectId: string,
  workspaceId: string,
  executionTargetId?: string | null
): Promise<{ id: string; path: string; resourceKey: string } | null> {
  const row = await activeResourceRow({ projectId, workspaceId, executionTargetId });
  if (!row) return null;
  return {
    id: row.id,
    path: row.path,
    resourceKey: row.resource_key?.trim() || 'project'
  };
}

async function resourceByKey({
  projectId,
  workspaceId,
  resourceKey,
  executionTargetId
}: {
  projectId: string;
  workspaceId: string;
  resourceKey: string;
  executionTargetId?: string | null;
}): Promise<{ id: string; path: string; resourceKey: string } | null> {
  const normalizedKey = resourceKey.trim();
  if (!normalizedKey) return null;
  const row = await activeResourceRow({
    projectId,
    workspaceId,
    resourceKey: normalizedKey,
    executionTargetId
  });
  if (!row) return null;
  return {
    id: row.id,
    path: row.path,
    resourceKey: row.resource_key?.trim() || normalizedKey
  };
}

async function primaryResourceKey(
  projectId: string,
  workspaceId: string,
  executionTargetId?: string | null
): Promise<string> {
  return (
    (await primaryResource(projectId, workspaceId, executionTargetId))?.resourceKey ?? 'project'
  );
}

async function loadBranchActionContext(
  missionRef: string,
  options: { resourceKey?: unknown } = {}
): Promise<BranchActionContext> {
  const row = await getMissionRow(missionRef, undefined, PERMISSIONS.MISSION_UPDATE);
  const branchName = row.active_branch?.trim();
  if (!branchName) {
    throw new ApiError(
      409,
      'No branch has been prepared for this mission yet.',
      undefined,
      'BRANCH_NOT_PREPARED'
    );
  }
  const executionTargetId = await resolveProjectResourceScopeTargetId(
    row.project_id,
    row.workspace_id
  );
  const explicitKey = typeof options.resourceKey === 'string' ? options.resourceKey.trim() : '';
  const resource = explicitKey
    ? await resourceByKey({
        projectId: row.project_id,
        workspaceId: row.workspace_id,
        resourceKey: explicitKey,
        executionTargetId
      })
    : await primaryResource(row.project_id, row.workspace_id, executionTargetId);
  if (!resource) {
    throw new ApiError(
      409,
      explicitKey
        ? `Project resource key "${explicitKey}" is not connected on this device.`
        : 'This project has no connected primary working directory on this device.',
      undefined,
      explicitKey ? 'BRANCH_RESOURCE_NOT_CONNECTED' : 'BRANCH_NO_PRIMARY'
    );
  }
  const projectSlug = await getProjectSlug(row.project_id, row.workspace_id);
  const worktreeRoot = resolveManagedWorktreeRoot();
  const canonicalWorktree = missionWorktreePath({
    worktreeRoot,
    projectSlug,
    resourceKey: resource.resourceKey,
    branch: branchName
  });
  return {
    missionId: row.id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    branchName,
    baseBranch: await resolveMissionBaseBranch({
      projectId: row.project_id,
      missionId: row.id,
      workspaceId: row.workspace_id,
      branchName,
      executionTargetId
    }),
    worktreePath: await resolvePreparedWorktreePath({
      projectId: row.project_id,
      branchName,
      fallback: canonicalWorktree,
      executionTargetId
    }),
    primaryRepoPath: resource.path
  };
}

async function missionHasActiveExecution(missionId: string, workspaceId: string): Promise<boolean> {
  return Boolean(
    await requireDatabaseClient().get(
      `SELECT 1 FROM execution_requests
          WHERE mission_id = ? AND workspace_id = ?
            AND status IN (${ACTIVE_EXECUTION_REQUEST_STATUSES.map(() => '?').join(', ')})
          LIMIT 1`,
      [missionId, workspaceId, ...ACTIVE_EXECUTION_REQUEST_STATUSES]
    )
  );
}

async function recordBranchActionActivity(
  ctx: BranchActionContext,
  summary: string
): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const mission = (await tx.get(
      `SELECT revision FROM missions WHERE id = ? AND workspace_id = ?`,
      [ctx.missionId, ctx.workspaceId]
    )) as { revision: number } | undefined;
    const now = nowIso();
    // Attribute the change to the caller's membership in the mission's own
    // workspace — the request-level actor id belongs to the active workspace.
    const profileId = await resolveActiveProfileId(tx);
    const actorWorkspaceUserId = profileId
      ? await findActiveMembershipId(ctx.workspaceId, profileId, tx)
      : null;
    if (mission) {
      const revision = mission.revision + 1;
      await tx.run(
        `UPDATE missions SET updated_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
        [now, revision, ctx.missionId, ctx.workspaceId]
      );
      await recordChange(
        {
          entityType: 'mission',
          entityId: ctx.missionId,
          operation: 'update',
          entityRevision: revision,
          projectId: ctx.projectId,
          missionId: ctx.missionId,
          workspaceId: ctx.workspaceId,
          actorWorkspaceUserId,
          changedFields: ['updated_at']
        },
        tx
      );
    }
    await tx.run(
      `INSERT INTO mission_events
       (id, workspace_id, project_id, mission_id, objective_id, type, phase, summary,
        payload_json, source, actor_workspace_user_id, created_at)
     VALUES (?, ?, ?, ?, NULL, 'update', 'execute', ?, ?, 'webapp', ?, ?)`,
      [
        newId(),
        ctx.workspaceId,
        ctx.projectId,
        ctx.missionId,
        summary,
        JSON.stringify({ branch: ctx.branchName, baseBranch: ctx.baseBranch }),
        actorWorkspaceUserId,
        now
      ]
    );
  });
}

// Runs an on-demand branch mutation and returns the refreshed mission detail.
// Git side-effects happen first (and throw typed ApiErrors on failure); only on
// success do we record the activity + realtime change in a single transaction.
export async function performBranchAction(
  missionRef: string,
  body: {
    action?: unknown;
    message?: unknown;
    confirmBusy?: unknown;
    clientExecuted?: unknown;
    summary?: unknown;
    resourceKey?: unknown;
  }
): Promise<MissionDetailDto> {
  const action = String(body.action ?? '') as BranchActionName;
  if (
    action !== 'integrate' &&
    action !== 'commit' &&
    action !== 'push_parent' &&
    action !== 'publish'
  ) {
    throw new ApiError(400, 'Invalid branch action.');
  }
  const ctx = await loadBranchActionContext(missionRef, { resourceKey: body.resourceKey });
  if (
    body.confirmBusy !== true &&
    (await missionHasActiveExecution(ctx.missionId, ctx.workspaceId))
  ) {
    throw new ApiError(
      409,
      'An objective is currently executing on this branch. Continuing may conflict with in-progress work in its worktree.',
      'Re-run with confirmation to proceed anyway.',
      'BRANCH_BUSY_EXECUTING'
    );
  }

  if (body.clientExecuted === true) {
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!summary) {
      throw new ApiError(400, 'A branch-action summary is required when clientExecuted is true.');
    }
    await recordBranchActionActivity(ctx, summary);
    return getMissionDetail(ctx.missionId);
  }

  // One resolution, no transport branch: the registry hands back the runner-queue
  // transport for a reachable target and a typed unavailable provider otherwise.
  // The wait is deliberately short — the job outlives it, and a `LOCAL_TARGET_TIMEOUT`
  // just means "still running on that machine", which the refreshed mission
  // detail already reflects once the runner reports.
  const provider = await resolveProjectLocalTargetProvider({
    ctx: await buildWebappServiceContextForWorkspace(ctx.workspaceId),
    projectId: ctx.projectId,
    missionId: ctx.missionId,
    writeTimeoutMs: BRANCH_ACTION_WAIT_MS
  });
  const result = await provider.performBranchAction({
    action,
    branchName: ctx.branchName,
    baseBranch: ctx.baseBranch,
    worktreePath: ctx.worktreePath,
    primaryRepoPath: ctx.primaryRepoPath,
    ...(typeof body.message === 'string' ? { message: body.message } : {})
  });
  // A timeout is not a failure: the runner still holds the job, and its
  // completion report will record the branch activity whenever it lands.
  if (!result.ok && result.code !== 'LOCAL_TARGET_TIMEOUT') {
    throwLocalTargetCapabilityFailure(result);
  }
  // Branch activity is recorded by the runner's completion report, not here, so
  // a result that arrives after this response still lands on the timeline.
  return getMissionDetail(ctx.missionId);
}

/**
 * Drafts a commit message for the uncommitted changes in a mission branch's
 * worktree via the Automations Layer (Gemini). Gathers the diff through the
 * local-target provider, then summarizes it on the backend. Does not persist
 * anything — the client drops the draft into the editable commit field. Throws
 * typed errors when no work exists or the summarizer is unavailable so the UI
 * can explain why no draft appeared.
 */
export async function generateCommitMessage(
  missionRef: string,
  body: { diff?: unknown } = {}
): Promise<GenerateCommitMessageResultDto> {
  await loadBranchActionContext(missionRef);
  const diff = typeof body.diff === 'string' ? body.diff.trim() : '';
  if (!diff) {
    throwCheckoutLocalRequired();
  }

  const message = await generateCommitMessageFromDiff({ diff, env: process.env });
  if (!message) {
    throw new ApiError(
      502,
      'Failed to draft a commit message. Check that the AI summarizer is configured.',
      undefined,
      'COMMIT_MESSAGE_GENERATION_FAILED'
    );
  }
  return { message };
}

// ---- Branch selection (available branches for a mission) ------------------
//
// Powers the mission panel's branch selector: when the planner's default branch
// is wrong, the user picks any existing branch in the project's primary repo and
// pins it as the mission's `branch_override` (consumed by the Runner Layer at the
// next launch). We list real refs so the choice is always valid.

// Returns the mission's current/pinned branch from metadata. Full ref lists come
// from the desktop local-target bridge (WS-F3).
export async function listMissionBranches(missionRef: string): Promise<MissionBranchListDto> {
  const row = await getMissionRow(missionRef);
  const current = row.active_branch?.trim() || row.branch_override?.trim() || null;
  return { branches: current ? [current] : [], current };
}

// ---- Worktree management (Settings → Worktrees) --------------------------
//
// Listing and git mutations run on the client via the desktop bridge (WS-F3).
// The control plane only acknowledges client-executed removals.

export async function listWorktrees(): Promise<WorktreeDto[]> {
  return [];
}

// Removes a single worktree by path. Refuses a dirty worktree unless `force`,
// returning a typed error so the UI can warn before destroying uncommitted work.
export async function removeWorktree(body: RemoveWorktreeBody): Promise<PurgeWorktreesResultDto> {
  const target = typeof body.path === 'string' ? path.resolve(body.path.trim()) : '';
  if (!target) throw new ApiError(400, 'A worktree path is required.');

  if (body.clientExecuted === true) {
    const primaryRepoPath =
      typeof body.primaryRepoPath === 'string' ? body.primaryRepoPath.trim() : '';
    if (!primaryRepoPath) {
      throw new ApiError(400, 'primaryRepoPath is required when clientExecuted is true.');
    }
    return {
      removed: [target],
      skipped: [],
      worktrees: []
    };
  }

  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (projectId) {
    const scope = await requireProjectPermission({
      projectId,
      permission: PERMISSIONS.PROJECT_UPDATE
    });
    const provider = await resolveProjectLocalTargetProvider({
      ctx: await buildWebappServiceContextForWorkspace(
        scope.workspaceId,
        undefined,
        scope.workspaceUserId
      ),
      projectId,
      executionTargetId:
        typeof body.executionTargetId === 'string' ? body.executionTargetId.trim() : null,
      writeTimeoutMs: WORKTREE_MUTATION_WAIT_MS
    });
    // Resolve the provider before validating the payload: when no target can
    // serve this, the answer is "run it locally", not "your body was wrong".
    const primaryRepoPath =
      typeof body.primaryRepoPath === 'string' ? body.primaryRepoPath.trim() : '';
    if (!primaryRepoPath) {
      if (provider instanceof UnavailableProvider) throwCheckoutLocalRequired();
      throw new ApiError(400, 'primaryRepoPath is required to remove a worktree on a target.');
    }
    const result = await provider.removeWorktree({
      path: target,
      primaryRepoPath,
      force: body.force === true
    });
    // Still running on the target: report nothing removed *yet* rather than an
    // error, exactly as the fire-and-forget queue path used to.
    if (!result.ok && result.code === 'LOCAL_TARGET_TIMEOUT') {
      return { removed: [], skipped: [], worktrees: [] };
    }
    if (!result.ok) throwLocalTargetCapabilityFailure(result);
    return { removed: result.value.removed, skipped: result.value.skipped, worktrees: [] };
  }

  throwCheckoutLocalRequired();
}

// Removes every clean, merged worktree in one pass ("Purge all merged"). Dirty
// worktrees are skipped (never force-removed) so in-progress work is preserved.
export async function purgeMergedWorktrees(
  body: {
    projectId?: unknown;
    executionTargetId?: unknown;
    primaryRepoPath?: unknown;
    worktreeRoot?: unknown;
  } = {}
): Promise<PurgeWorktreesResultDto> {
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  if (projectId) {
    const scope = await requireProjectPermission({
      projectId,
      permission: PERMISSIONS.PROJECT_UPDATE
    });
    const provider = await resolveProjectLocalTargetProvider({
      ctx: await buildWebappServiceContextForWorkspace(
        scope.workspaceId,
        undefined,
        scope.workspaceUserId
      ),
      projectId,
      executionTargetId:
        typeof body.executionTargetId === 'string' ? body.executionTargetId.trim() : null,
      writeTimeoutMs: WORKTREE_MUTATION_WAIT_MS
    });
    // Resolve the provider before validating the payload: when no target can
    // serve this, the answer is "run it locally", not "your body was wrong".
    const primaryRepoPath =
      typeof body.primaryRepoPath === 'string' ? body.primaryRepoPath.trim() : '';
    if (!primaryRepoPath) {
      if (provider instanceof UnavailableProvider) throwCheckoutLocalRequired();
      throw new ApiError(400, 'primaryRepoPath is required to purge merged worktrees on a target.');
    }
    // The backend has no filesystem, so it names the repo and lets the target
    // decide both where its managed worktrees live and which are merged and clean.
    const worktreeRoot = typeof body.worktreeRoot === 'string' ? body.worktreeRoot.trim() : '';
    const result = await provider.purgeMergedWorktrees({
      discover: true,
      primaryRepoPath,
      ...(worktreeRoot ? { worktreeRoot } : {})
    });
    if (!result.ok && result.code === 'LOCAL_TARGET_TIMEOUT') {
      return { removed: [], skipped: [], worktrees: [] };
    }
    if (!result.ok) throwLocalTargetCapabilityFailure(result);
    return { removed: result.value.removed, skipped: result.value.skipped, worktrees: [] };
  }

  throwCheckoutLocalRequired();
}

interface ProjectTagRow {
  id: string;
  workspace_id: string;
  project_id: string;
  label: string;
  color: string | null;
  active: boolean | number;
  revision: number;
}

function toProjectTagDto(r: ProjectTagRow): ProjectTagDto {
  return {
    id: r.id,
    projectId: r.project_id,
    label: r.label,
    color: r.color,
    active: isTruthyFlag(r.active)
  };
}

/** Tags assigned to one mission, ordered by label for stable rendering. */
async function getMissionTags(missionId: string): Promise<ProjectTagDto[]> {
  const rows = (await requireDatabaseClient().all(
    `SELECT pt.id, pt.workspace_id, pt.project_id, pt.label, pt.color, pt.active, pt.revision
         FROM mission_tags tt
         JOIN project_tags pt ON pt.id = tt.tag_id AND pt.deleted_at IS NULL
        WHERE tt.mission_id = ?
        ORDER BY ${orderByLabelAsc('pt.label')}`,
    [missionId]
  )) as ProjectTagRow[];
  return rows.map(toProjectTagDto);
}

/**
 * Batch-resolve tags for many missions in one query, returning a map keyed by
 * mission id so board/list reads avoid an N+1 of per-mission tag lookups.
 */
async function getTagsByMission(missionIds: string[]): Promise<Map<string, ProjectTagDto[]>> {
  const byMission = new Map<string, ProjectTagDto[]>();
  if (missionIds.length === 0) return byMission;
  const placeholders = missionIds.map(() => '?').join(', ');
  const rows = (await requireDatabaseClient().all(
    `SELECT tt.mission_id, pt.id, pt.workspace_id, pt.project_id, pt.label, pt.color, pt.active, pt.revision
         FROM mission_tags tt
         JOIN project_tags pt ON pt.id = tt.tag_id AND pt.deleted_at IS NULL
        WHERE tt.mission_id IN (${placeholders})
        ORDER BY ${orderByLabelAsc('pt.label')}`,
    missionIds
  )) as Array<ProjectTagRow & { mission_id: string }>;
  for (const row of rows) {
    const list = byMission.get(row.mission_id) ?? [];
    list.push(toProjectTagDto(row));
    byMission.set(row.mission_id, list);
  }
  return byMission;
}

// Standalone objective mutation responses only need the compatibility boolean.
const OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION = `CASE WHEN EXISTS (
  SELECT 1 FROM run_queue_entries e WHERE e.objective_id = o.id AND e.deleted_at IS NULL
) THEN 1 ELSE 0 END AS queue_member`;

function toObjectiveDto(r: ObjectiveRow): ObjectiveDto {
  let launchConfigOverrides: Record<
    string,
    Record<string, { preCommand: string; flags: ReturnType<typeof normalizeAgentLaunchFlags> }>
  > = {};
  try {
    const parsed = r.launch_config_json ? (JSON.parse(r.launch_config_json) as unknown) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [targetKey, rawAgents] of Object.entries(parsed)) {
        if (!rawAgents || typeof rawAgents !== 'object' || Array.isArray(rawAgents)) continue;
        const agents: Record<
          string,
          { preCommand: string; flags: ReturnType<typeof normalizeAgentLaunchFlags> }
        > = {};
        for (const [agentKey, rawConfig] of Object.entries(rawAgents)) {
          if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) continue;
          const config = rawConfig as { preCommand?: unknown; flags?: unknown };
          agents[agentKey] = {
            preCommand: typeof config.preCommand === 'string' ? config.preCommand : '',
            flags: normalizeAgentLaunchFlags(config.flags)
          };
        }
        if (Object.keys(agents).length > 0) launchConfigOverrides[targetKey] = agents;
      }
    }
  } catch {
    launchConfigOverrides = {};
  }
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    projectId: r.project_id,
    missionId: r.mission_id,
    position: r.position,
    title: r.title,
    instructionText: r.instruction_text,
    state: r.state as ObjectiveDto['state'],
    autoAdvance: Boolean(r.queue_entry_id) || r.queue_member === 1,
    queueEntry:
      r.queue_entry_id &&
      r.queue_id &&
      r.queue_name &&
      typeof r.queue_position === 'number' &&
      r.queue_state
        ? {
            id: r.queue_entry_id,
            queueId: r.queue_id,
            queueName: r.queue_name,
            position: r.queue_position,
            state: r.queue_state as 'waiting' | 'blocked' | 'dispatched' | 'running',
            blockedReason: r.queue_blocked_reason ?? null,
            waitingReason: (r.queue_waiting_reason as RunQueueWaitingReason | null) ?? null,
            waitingOnObjectiveId: r.queue_waiting_on_objective_id ?? null,
            waitingOnObjectiveDisplayId: r.queue_waiting_on_objective_display_key
              ? formatObjectiveDisplayId({
                  missionDisplayId: r.mission_display_id ?? '',
                  displayKey: r.queue_waiting_on_objective_display_key
                })
              : null,
            attemptCount: r.queue_attempt_count ?? 0,
            precededBy: null
          }
        : null,
    assignedAgent: r.assigned_agent,
    model: r.model,
    reasoningEffort: r.reasoning_effort,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    launchedAt: r.launched_at ?? null,
    startedAt: r.started_at ?? null,
    completedAt: r.completed_at ?? null,
    reopenedAt: r.reopened_at ?? null,
    revision: r.revision,
    externalSessionId: r.external_session_id ?? null,
    branch: r.branch ?? null,
    resourceKey: r.resource_key?.trim() || null,
    displayKey: r.display_key,
    displayId: formatObjectiveDisplayId({
      missionDisplayId: r.mission_display_id ?? '',
      displayKey: r.display_key
    }),
    createdByKind: toCreatedByKind(r.created_by_kind),
    createdByAgent: r.created_by_agent ?? null,
    createdByWorkspaceUserId: r.created_by_workspace_user_id ?? null,
    launchConfigOverrides,
    ...toObjectiveBriefDtoFields(r)
  };
}

const BRIEF_SOURCES = new Set(['generated', 'agent', 'user']);
const BRIEF_STATUSES = new Set(['pending', 'failed']);
const SUMMARY_FAILURE_CODES = new Set([
  'provider_unavailable',
  'provider_error',
  'invalid_output',
  'unfaithful_output'
]);

function briefEnum<T extends string>(
  value: string | null | undefined,
  allowed: Set<string>
): T | null {
  return value && allowed.has(value) ? (value as T) : null;
}

/**
 * Presentation projection of the brief columns (ADR 0057/0059). This is the
 * only place the human-facing summary enters a DTO; agent execution contexts
 * (attach, load-context, launch prompts) use their own instruction-only
 * projections and never read these fields.
 */
function toObjectiveBriefDtoFields(
  r: ObjectiveRow
): Pick<
  ObjectiveDto,
  | 'titleSource'
  | 'titleStatus'
  | 'summary'
  | 'summarySource'
  | 'summaryStale'
  | 'summaryStatus'
  | 'summaryFailureCode'
  | 'summarySuppressed'
  | 'summaryEligible'
  | 'summaryRevision'
  | 'summaryUpdatedAt'
  | 'summaryAuthorWorkspaceUserId'
  | 'summaryAuthorAgent'
> {
  const summary = r.summary ?? null;
  const updatedAt = r.summary_updated_at;
  return {
    titleSource: briefEnum(r.title_source, BRIEF_SOURCES),
    titleStatus: briefEnum(r.title_status, BRIEF_STATUSES),
    summary,
    summarySource: summary === null ? null : briefEnum(r.summary_source, BRIEF_SOURCES),
    summaryStale: isObjectiveSummaryStale(
      { summary, summary_instruction_hash: r.summary_instruction_hash ?? null },
      r.instruction_text
    ),
    summaryStatus: briefEnum(r.summary_status, BRIEF_STATUSES),
    summaryFailureCode:
      r.summary_status === 'failed'
        ? briefEnum(r.summary_failure_code, SUMMARY_FAILURE_CODES)
        : null,
    summarySuppressed: isTruthyFlag(r.summary_suppressed),
    summaryEligible: isSummaryEligibleInstruction(r.instruction_text),
    summaryRevision: Number(r.summary_revision ?? 0),
    summaryUpdatedAt: updatedAt instanceof Date ? updatedAt.toISOString() : (updatedAt ?? null),
    summaryAuthorWorkspaceUserId:
      summary === null ? null : (r.summary_author_workspace_user_id ?? null),
    summaryAuthorAgent: summary === null ? null : (r.summary_author_agent ?? null)
  };
}

async function assertObjectiveResourceKeyOnProject(
  db: DatabaseClient,
  projectId: string,
  resourceKey: string | null | undefined
): Promise<string | null> {
  const normalized = resourceKey?.trim() || null;
  if (!normalized) return null;
  const row = (await db.get(
    `SELECT 1 AS ok FROM project_resources
        WHERE project_id = ? AND resource_key = ? AND deleted_at IS NULL
        LIMIT 1`,
    [projectId, normalized]
  )) as { ok: number } | undefined;
  if (!row) {
    const linked = await db.all<{ resource_key: string }>(
      `SELECT DISTINCT resource_key FROM project_resources
        WHERE project_id = ? AND deleted_at IS NULL
        ORDER BY resource_key`,
      [projectId]
    );
    const guidance = linked.length
      ? `Linked keys: ${linked.map(({ resource_key }) => JSON.stringify(resource_key)).join(', ')}.`
      : 'This project has no linked resource keys.';
    throw new ApiError(
      409,
      `Project resource key "${normalized}" is not linked to this project. ${guidance}`,
      undefined,
      'objective_resource_not_linked'
    );
  }
  return normalized;
}

// ---- Projects ------------------------------------------------------------

const selectProjectsSql = `
  SELECT p.*, (
    SELECT COUNT(*) FROM missions t
      WHERE t.project_id = p.id AND t.deleted_at IS NULL
  ) AS mission_count
  FROM projects p
  WHERE p.workspace_id = ? AND p.deleted_at IS NULL
`;

function projectListLifecyclePredicate(lifecycle: ProjectListLifecycle): string {
  return lifecycle === 'all' ? '' : ' AND p.status = ?';
}

function projectListLifecycleParams(lifecycle: ProjectListLifecycle): string[] {
  return lifecycle === 'all' ? [] : [lifecycle];
}

export async function listProjects(
  db: DatabaseClient = requireDatabaseClient(),
  lifecycle: ProjectListLifecycle = 'active'
): Promise<ProjectDto[]> {
  // This is an index, not an active-workspace settings view. A caller can work
  // in every workspace they actively belong to, so aggregate those workspaces
  // explicitly instead of letting the request preference select one tenant.
  const scopes = await authorizedWorkspaceScopesInActiveOrganization(PERMISSIONS.PROJECT_READ, db);
  const allowedProjectIds = getActiveTokenProjectIds();
  if (allowedProjectIds?.length === 0) return [];
  const projectFilter =
    allowedProjectIds === null
      ? ''
      : ` AND p.id IN (${allowedProjectIds.map(() => '?').join(', ')})`;
  const rows = (
    await Promise.all(
      scopes.map(scope =>
        db.all(
          `${selectProjectsSql}${projectListLifecyclePredicate(lifecycle)}${projectFilter} ORDER BY p.status ASC, p.position ASC, p.created_at ASC`,
          [
            scope.workspaceId,
            ...projectListLifecycleParams(lifecycle),
            ...(allowedProjectIds ?? [])
          ]
        )
      )
    )
  ).flat() as unknown as ProjectRow[];
  rows.sort(
    (left, right) =>
      left.status.localeCompare(right.status) ||
      (left.position ?? 0) - (right.position ?? 0) ||
      left.created_at.localeCompare(right.created_at)
  );
  return rows.map(toProjectDto);
}

/**
 * Projects of an arbitrary (not necessarily active) workspace, for the
 * sidebar rendering several workspaces of the active organization at once.
 * Membership is validated per target workspace (coo:96 pattern) — the caller
 * must be an active member of `workspaceId`, independent of which workspace
 * happens to be their currently active one.
 */
export async function listProjectsForWorkspace(
  workspaceId: string,
  db: DatabaseClient = requireDatabaseClient(),
  lifecycle: ProjectListLifecycle = 'active'
): Promise<ProjectDto[]> {
  await requireWorkspacePermission({
    workspaceId,
    permission: PERMISSIONS.PROJECT_READ,
    db,
    notFoundMessage: 'Workspace not found or no active membership'
  });
  const allowedProjectIds = getActiveTokenProjectIds();
  if (allowedProjectIds?.length === 0) return [];
  const projectFilter =
    allowedProjectIds === null
      ? ''
      : ` AND p.id IN (${allowedProjectIds.map(() => '?').join(', ')})`;

  const rows = (await db.all(
    `${selectProjectsSql}${projectListLifecyclePredicate(lifecycle)}${projectFilter} ORDER BY p.status ASC, p.position ASC, p.created_at ASC`,
    [workspaceId, ...projectListLifecycleParams(lifecycle), ...(allowedProjectIds ?? [])]
  )) as ProjectRow[];
  return rows.map(toProjectDto);
}

export async function getProject(
  id: string,
  db: DatabaseClient = requireDatabaseClient(),
  permission: Permission = PERMISSIONS.PROJECT_READ
): Promise<ProjectDto> {
  const { workspaceId } = await requireProjectPermission({
    projectId: id,
    permission,
    db
  });
  const row = (await db.get(`${selectProjectsSql} AND p.id = ?`, [workspaceId, id])) as
    | ProjectRow
    | undefined;
  if (!row) throw new ApiError(404, 'Project not found');
  return toProjectDto(row);
}

export async function reorderProjects(body: ReorderProjectsBody): Promise<ProjectDto[]> {
  return requireDatabaseClient().transaction(async tx => {
    const orderedIds = body.orderedProjectIds;
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new ApiError(400, 'orderedProjectIds is required');
    }
    if (new Set(orderedIds).size !== orderedIds.length) {
      throw new ApiError(400, 'orderedProjectIds contains duplicates');
    }

    const workspaceRows = (await tx.all(
      `SELECT id, workspace_id FROM projects
         WHERE id IN (${orderedIds.map(() => '?').join(', ')}) AND deleted_at IS NULL`,
      orderedIds
    )) as Array<{ id: string; workspace_id: string }>;
    if (workspaceRows.length !== orderedIds.length) {
      throw new ApiError(400, 'Unknown project in reorder list');
    }
    const workspaceIds = new Set(workspaceRows.map(row => row.workspace_id));
    if (workspaceIds.size !== 1) {
      throw new ApiError(400, 'All projects in a reorder must belong to the same workspace');
    }
    const workspaceId = [...workspaceIds][0]!;
    await requireWorkspacePermission({
      workspaceId,
      permission: PERMISSIONS.PROJECT_UPDATE,
      db: tx,
      notFoundMessage: 'Project not found'
    });

    const current = (await tx.all(
      `SELECT id, position, revision
         FROM projects
        WHERE workspace_id = ? AND deleted_at IS NULL`,
      [workspaceId]
    )) as Array<{ id: string; position: number | null; revision: number }>;
    if (orderedIds.length !== current.length) {
      throw new ApiError(400, 'orderedProjectIds must include every project');
    }

    const currentIds = new Set(current.map(project => project.id));
    for (const id of orderedIds) {
      if (!currentIds.has(id)) {
        throw new ApiError(400, 'Unknown project in reorder list');
      }
    }

    const currentById = new Map(current.map(project => [project.id, project]));
    const updates = orderedIds
      .map((id, index) => {
        const existing = currentById.get(id);
        if (!existing) {
          throw new ApiError(400, 'Unknown project in reorder list');
        }
        return {
          id,
          position: index + 1,
          existing
        };
      })
      .filter(({ existing, position }) => existing.position !== position);
    if (updates.length === 0) {
      return listProjectsForWorkspace(workspaceId, tx);
    }

    const now = nowIso();
    const maxPosition = Math.max(...current.map(project => project.position ?? 0), 0);
    const tempBase = maxPosition + updates.length + 1;

    // Move changed rows out of the active range first so swaps never collide
    // with the workspace+position unique index mid-transaction.
    for (const [index, { id }] of updates.entries()) {
      await tx.run(
        `UPDATE projects
            SET position = ?, updated_at = ?
          WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [tempBase + index, now, id, workspaceId]
      );
    }

    for (const { id, position, existing } of updates) {
      const revision = existing.revision + 1;
      await tx.run(
        `UPDATE projects
            SET position = ?, updated_at = ?, revision = ?
          WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [position, now, revision, id, workspaceId]
      );
      await recordChange(
        {
          entityType: 'project',
          entityId: id,
          operation: 'update',
          entityRevision: revision,
          changedFields: ['position'],
          projectId: id,
          workspaceId
        },
        tx
      );
    }

    return listProjectsForWorkspace(workspaceId, tx);
  });
}

async function selectProjectStatuses(
  projectId: string,
  db: DatabaseClient = requireDatabaseClient()
): Promise<ProjectStatusDto[]> {
  const rows = (await db.all(
    `SELECT id, workspace_id, project_id, key, name, type, position, is_default, is_terminal, revision
         FROM project_statuses
        WHERE project_id = ? AND deleted_at IS NULL
        ORDER BY position ASC`,
    [projectId]
  )) as ProjectStatusRow[];
  return rows.map(toStatusDto);
}

export async function listProjectStatuses(
  projectId: string,
  db: DatabaseClient = requireDatabaseClient()
): Promise<ProjectStatusDto[]> {
  await requireProjectPermission({ projectId, permission: PERMISSIONS.PROJECT_READ, db });
  return selectProjectStatuses(projectId, db);
}

export async function listWorkspaceProjectStatuses(
  workspaceId: string,
  db: DatabaseClient = requireDatabaseClient()
): Promise<ProjectStatusDto[]> {
  await requireWorkspacePermission({
    workspaceId,
    permission: PERMISSIONS.WORKSPACE_READ,
    db,
    notFoundMessage: 'Workspace not found or no active membership'
  });
  const rows = (await db.all(
    `SELECT ps.id, ps.workspace_id, ps.project_id, ps.key, ps.name, ps.type, ps.position,
            ps.is_default, ps.is_terminal, ps.revision
       FROM project_statuses ps
       JOIN projects p ON p.id = ps.project_id AND p.workspace_id = ps.workspace_id
      WHERE ps.workspace_id = ? AND ps.deleted_at IS NULL AND p.deleted_at IS NULL
      ORDER BY p.position ASC, ps.position ASC`,
    [workspaceId]
  )) as ProjectStatusRow[];
  return rows.map(toStatusDto);
}

async function resolveStatusProjectScope(
  db: DatabaseClient,
  projectId: string
): Promise<{ projectId: string; workspaceId: string }> {
  const scope = await requireProjectPermission({
    projectId,
    permission: PERMISSIONS.PROJECT_UPDATE,
    db
  });
  return { projectId, workspaceId: scope.workspaceId };
}

export async function createProjectStatus(
  projectId: string,
  body: CreateProjectStatusBody
): Promise<ProjectStatusDto> {
  return requireDatabaseClient().transaction(async tx => {
    const scope = await resolveStatusProjectScope(tx, projectId);
    const name = (body.name ?? '').trim();
    if (!name) throw new ApiError(400, 'Status name is required');
    await assertUniqueStatusName(tx, { name, projectId });

    const type = assertValidStatusType(body.type);
    if (type === 'next' || type === 'execute' || type === 'review') {
      if ((await countActiveStatusesByType(tx, { type, projectId })) > 0) {
        throw new ApiError(409, `This project already has a ${type} status`);
      }
    }

    const isDefault = body.isDefault ?? false;
    if (isDefault && type !== 'draft' && type !== 'next') {
      throw new ApiError(400, 'Only draft- or next-type statuses can be the default');
    }

    const now = nowIso();
    const id = newId();
    const key = await uniqueStatusKey(tx, { name, projectId });
    const maxPos = (await tx.get(
      `SELECT COALESCE(MAX(position), -1) AS max_pos FROM project_statuses
          WHERE project_id = ? AND deleted_at IS NULL`,
      [projectId]
    )) as { max_pos: number };
    const position = maxPos.max_pos + 1;

    if (isDefault) {
      await clearProjectDefaultStatuses(tx, { now, projectId });
    }

    await tx.run(
      `INSERT INTO project_statuses
         (id, workspace_id, project_id, key, name, type, position, is_default, is_terminal,
          created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        scope.workspaceId,
        projectId,
        key,
        name,
        type,
        position,
        bindBool(DATABASE_DIALECT, isDefault),
        bindBool(DATABASE_DIALECT, isTerminalStatusType(type)),
        now,
        now
      ]
    );

    await recordChange(
      {
        workspaceId: scope.workspaceId,
        projectId,
        entityType: 'project_status',
        entityId: id,
        operation: 'insert',
        entityRevision: 1,
        changedFields: ['name', 'type', 'position', ...(isDefault ? ['is_default'] : [])]
      },
      tx
    );

    return toStatusDto(await getProjectStatusRow(tx, id, projectId));
  });
}

export async function updateProjectStatus(
  projectId: string,
  statusId: string,
  body: UpdateProjectStatusBody
): Promise<ProjectStatusDto> {
  return requireDatabaseClient().transaction(async tx => {
    const scope = await resolveStatusProjectScope(tx, projectId);
    const existing = await getProjectStatusRow(tx, statusId, projectId);
    const changed: string[] = [];
    const now = nowIso();
    const fields: string[] = [];
    const setParams: unknown[] = [];

    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name) throw new ApiError(400, 'Status name cannot be empty');
      await assertUniqueStatusName(tx, { name, excludeStatusId: statusId, projectId });
      fields.push('name = ?');
      setParams.push(name);
      changed.push('name');
    }

    if (body.isDefault !== undefined) {
      if (body.isDefault) {
        if (existing.type !== 'draft' && existing.type !== 'next') {
          throw new ApiError(400, 'Only draft- or next-type statuses can be the default');
        }
        await clearProjectDefaultStatuses(tx, { now, projectId });
        fields.push('is_default = ?');
        setParams.push(bindBool(DATABASE_DIALECT, true));
        changed.push('is_default');
      } else if (existing.is_default === 1) {
        throw new ApiError(409, 'Choose another status as the default before clearing this one');
      }
    }

    if (fields.length === 0) {
      return toStatusDto(existing);
    }

    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE project_statuses
          SET ${fields.join(', ')}, updated_at = ?, revision = ?
        WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
      [...setParams, now, revision, statusId, projectId]
    );

    await recordChange(
      {
        workspaceId: scope.workspaceId,
        projectId,
        entityType: 'project_status',
        entityId: statusId,
        operation: 'update',
        entityRevision: revision,
        changedFields: changed
      },
      tx
    );

    return toStatusDto(await getProjectStatusRow(tx, statusId, projectId));
  });
}

export async function deleteProjectStatus(projectId: string, statusId: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const scope = await resolveStatusProjectScope(tx, projectId);
    const existing = await getProjectStatusRow(tx, statusId, projectId);

    if (existing.type === 'execute' || existing.type === 'review') {
      throw new ApiError(409, 'Cannot remove the required execute or review status');
    }
    if (existing.is_default === 1) {
      throw new ApiError(409, 'Set another status as the default before deleting this one');
    }

    const missionCount = await countMissionsOnStatus(tx, statusId);
    if (missionCount > 0) {
      throw new ApiError(
        409,
        `Cannot delete a status used by ${missionCount} mission(s). Move them first.`
      );
    }

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE project_statuses
        SET deleted_at = ?, updated_at = ?, revision = ?
      WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
      [now, now, revision, statusId, projectId]
    );

    await recordChange(
      {
        workspaceId: scope.workspaceId,
        projectId,
        entityType: 'project_status',
        entityId: statusId,
        operation: 'delete',
        entityRevision: revision,
        changedFields: ['deleted_at']
      },
      tx
    );
  });
}

export async function reorderProjectStatuses(
  projectId: string,
  body: ReorderProjectStatusesBody
): Promise<ProjectStatusDto[]> {
  return requireDatabaseClient().transaction(async tx => {
    const scope = await resolveStatusProjectScope(tx, projectId);
    const orderedIds = body.orderedStatusIds;
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new ApiError(400, 'orderedStatusIds is required');
    }

    const current = await selectProjectStatuses(projectId, tx);
    if (orderedIds.length !== current.length) {
      throw new ApiError(400, 'orderedStatusIds must include every status');
    }

    const currentIds = new Set(current.map(status => status.id));
    for (const id of orderedIds) {
      if (!currentIds.has(id)) {
        throw new ApiError(400, 'Unknown status in reorder list');
      }
    }

    const now = nowIso();
    for (const [position, id] of orderedIds.entries()) {
      await tx.run(
        `UPDATE project_statuses
          SET position = ?, updated_at = ?, revision = revision + 1
        WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
        [position, now, id, projectId]
      );
      await recordChange(
        {
          workspaceId: scope.workspaceId,
          projectId,
          entityType: 'project_status',
          entityId: id,
          operation: 'update',
          changedFields: ['position']
        },
        tx
      );
    }

    return selectProjectStatuses(projectId, tx);
  });
}

// ---- Project tags --------------------------------------------------------

const selectProjectTagColumns = `id, workspace_id, project_id, label, color, active, revision`;

async function getProjectTagRow(
  db: DatabaseClient,
  projectId: string,
  tagId: string,
  permission: Permission = PERMISSIONS.PROJECT_READ
): Promise<ProjectTagRow> {
  const project = await getProject(projectId, db, permission);
  const row = (await db.get(
    `SELECT ${selectProjectTagColumns} FROM project_tags
        WHERE id = ? AND project_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [tagId, projectId, project.workspaceId]
  )) as ProjectTagRow | undefined;
  if (!row) throw new ApiError(404, 'Tag not found');
  return row;
}

export async function listProjectTags(projectId: string): Promise<ProjectTagDto[]> {
  const project = await getProject(projectId);
  const rows = (await requireDatabaseClient().all(
    `SELECT ${selectProjectTagColumns} FROM project_tags
        WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL
        ORDER BY ${orderByLabelAsc('label')}`,
    [projectId, project.workspaceId]
  )) as ProjectTagRow[];
  return rows.map(toProjectTagDto);
}

function normalizeTagColor(color: string | null | undefined): string | null {
  if (color === null || color === undefined) return null;
  const trimmed = color.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function createProjectTag(
  projectId: string,
  body: CreateProjectTagBody
): Promise<ProjectTagDto> {
  return requireDatabaseClient().transaction(async tx => {
    const project = await getProject(projectId, tx, PERMISSIONS.PROJECT_UPDATE);
    const label = (body.label ?? '').trim();
    if (!label) throw new ApiError(400, 'Tag label cannot be empty');

    const duplicate = await tx.get(
      `SELECT 1 FROM project_tags
          WHERE project_id = ? AND label = ? AND deleted_at IS NULL`,
      [projectId, label]
    );
    if (duplicate) throw new ApiError(409, 'A tag with this label already exists');

    const now = nowIso();
    const id = newId();
    await tx.run(
      `INSERT INTO project_tags
         (id, workspace_id, project_id, label, color, active, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        project.workspaceId,
        projectId,
        label,
        normalizeTagColor(body.color),
        bindBool(DATABASE_DIALECT, true),
        now,
        now
      ]
    );

    await recordChange(
      {
        entityType: 'project_tag',
        entityId: id,
        operation: 'insert',
        entityRevision: 1,
        projectId,
        workspaceId: project.workspaceId
      },
      tx
    );

    return toProjectTagDto(await getProjectTagRow(tx, projectId, id));
  });
}

export async function updateProjectTag(
  projectId: string,
  tagId: string,
  body: UpdateProjectTagBody
): Promise<ProjectTagDto> {
  return requireDatabaseClient().transaction(async tx => {
    const existing = await getProjectTagRow(tx, projectId, tagId, PERMISSIONS.PROJECT_UPDATE);

    const fields: string[] = [];
    const setParams: unknown[] = [];

    if (body.label !== undefined) {
      const label = body.label.trim();
      if (!label) throw new ApiError(400, 'Tag label cannot be empty');
      const duplicate = await tx.get(
        `SELECT 1 FROM project_tags
            WHERE project_id = ? AND label = ? AND id != ? AND deleted_at IS NULL`,
        [projectId, label, tagId]
      );
      if (duplicate) throw new ApiError(409, 'A tag with this label already exists');
      fields.push('label = ?');
      setParams.push(label);
    }
    if (body.color !== undefined) {
      fields.push('color = ?');
      setParams.push(normalizeTagColor(body.color));
    }
    if (body.active !== undefined) {
      fields.push('active = ?');
      setParams.push(bindBool(DATABASE_DIALECT, body.active));
    }
    if (fields.length === 0) return toProjectTagDto(existing);

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE project_tags SET ${fields.join(', ')}, updated_at = ?, revision = ?
         WHERE id = ? AND project_id = ?`,
      [...setParams, now, revision, tagId, projectId]
    );

    await recordChange(
      {
        entityType: 'project_tag',
        entityId: tagId,
        operation: 'update',
        entityRevision: revision,
        projectId,
        workspaceId: existing.workspace_id
      },
      tx
    );

    return toProjectTagDto(await getProjectTagRow(tx, projectId, tagId));
  });
}

export async function deleteProjectTag(projectId: string, tagId: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const existing = await getProjectTagRow(tx, projectId, tagId, PERMISSIONS.PROJECT_UPDATE);
    const now = nowIso();
    const revision = existing.revision + 1;
    // Soft-delete the definition; `mission_tags` rows cascade away via the FK so the
    // tag disappears from any mission that carried it.
    await tx.run(`DELETE FROM mission_tags WHERE tag_id = ?`, [tagId]);
    await tx.run(
      `UPDATE project_tags SET deleted_at = ?, updated_at = ?, revision = ?
       WHERE id = ? AND project_id = ?`,
      [now, now, revision, tagId, projectId]
    );

    await recordChange(
      {
        entityType: 'project_tag',
        entityId: tagId,
        operation: 'delete',
        entityRevision: revision,
        projectId,
        workspaceId: existing.workspace_id
      },
      tx
    );
  });
}

export async function listProjectResources(projectId: string): Promise<ProjectResourceDto[]> {
  const project = await getProject(projectId);

  const db = requireDatabaseClient();
  const workspaceUserId = await requireWorkspacePermission({
    workspaceId: project.workspaceId,
    permission: PERMISSIONS.PROJECT_READ,
    db,
    notFoundMessage: 'Project not found'
  });
  const rows = (await db.all(
    `SELECT id, workspace_id, project_id, resource_key, label,
              is_primary, access_mode, status, workspace_resource_id, created_at, updated_at, revision
         FROM project_resources
        WHERE project_id = ? AND deleted_at IS NULL
        ORDER BY status ASC, is_primary DESC, label ASC, resource_key ASC`,
    [projectId]
  )) as ProjectResourceRow[];
  const sources = (await db.all(
    `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
            observed_revision, observed_content_digest, revision
       FROM project_resource_sources
      WHERE project_id = ? AND deleted_at IS NULL`,
    [projectId]
  )) as Array<ProjectResourceSourceRow & { revision: number }>;
  const sourcesByResourceId = new Map<string, typeof sources>();
  for (const source of sources) {
    const bucket = sourcesByResourceId.get(source.resource_id) ?? [];
    bucket.push(source);
    sourcesByResourceId.set(source.resource_id, bucket);
  }
  const ctx = await buildWebappServiceContextForWorkspace(project.workspaceId, db, workspaceUserId);
  const [latchHosts, observations] = await Promise.all([
    loadProjectResourceLatchHosts({
      db,
      workspaceId: project.workspaceId,
      workspaceUserId,
      projectId
    }),
    loadTargetResourceObservations({ ctx, resourceIds: rows.map(row => row.id) })
  ]);
  return await Promise.all(
    rows.map(async row => {
      const sourceRows = sourcesByResourceId.get(row.id) ?? [];
      const resource = await toProjectResourceDto(row, observations, sourceRows);
      for (const [index, source] of resource.sources.entries()) {
        const link = latchHosts.get(source.id);
        if (link?.sourceRevision === sourceRows[index]?.revision) source.latchHostLink = link;
      }
      return resource;
    })
  );
}

async function findProjectResourceSource({
  db,
  resourceId,
  executionTargetId,
  sourceKind
}: {
  db: DatabaseClient;
  resourceId: string;
  executionTargetId: string | null;
  sourceKind: string;
}): Promise<{ id: string; descriptor_json: string } | undefined> {
  if (executionTargetId === null) {
    return (await db.get(
      `SELECT id, descriptor_json FROM project_resource_sources
        WHERE resource_id = ? AND execution_target_id IS NULL
          AND source_kind = ? AND deleted_at IS NULL`,
      [resourceId, sourceKind]
    )) as { id: string; descriptor_json: string } | undefined;
  }

  return (await db.get(
    `SELECT id, descriptor_json FROM project_resource_sources
      WHERE resource_id = ? AND execution_target_id = ?
        AND source_kind = ? AND deleted_at IS NULL`,
    [resourceId, executionTargetId, sourceKind]
  )) as { id: string; descriptor_json: string } | undefined;
}

/**
 * An explicit link may only join a workspace resource the caller can already
 * see: one of its live linked projects must be readable under the caller's
 * workspace role and token project scope. Unknown, foreign-workspace and
 * unreadable identities answer the same 404, so the request cannot probe
 * another project's resources (coo:1478).
 */
async function authorizeWorkspaceResourceLink(
  db: DatabaseClient,
  { workspaceId, workspaceResourceId }: { workspaceId: string; workspaceResourceId: string }
) {
  await getWorkspaceResource(db, { workspaceId, workspaceResourceId });
  const links = await listWorkspaceResourceProjectLinks(db, { workspaceId, workspaceResourceId });
  for (const projectId of new Set(links.map(link => link.projectId))) {
    try {
      await requireProjectPermission({ projectId, permission: PERMISSIONS.PROJECT_READ, db });
      return links;
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 403)) {
        throw error;
      }
    }
  }
  throw new ServiceError('Workspace resource not found', 'workspace_resource_not_found', 404);
}

async function insertProjectResource(
  db: DatabaseClient,
  project: Pick<ProjectDto, 'id' | 'workspaceId'>,
  body: CreateProjectResourceBody & { path?: string },
  pathRequiredMessage: string,
  options: { actorWorkspaceUserId?: string | null } = {}
): Promise<string> {
  const resourcePath = (body.directoryPath ?? body.path ?? '').trim();
  const sourceUrl = body.sourceUrl?.trim() ?? '';
  if (!resourcePath && !sourceUrl) throw new ApiError(400, pathRequiredMessage);
  if (sourceUrl && !/^https?:\/\//.test(sourceUrl) && !/^git@[^:]+:.+/.test(sourceUrl)) {
    throw new ApiError(400, 'sourceUrl must be an http(s) or SSH Git URL');
  }
  const resourceKey = deriveProjectResourceKey({
    resourceKey: body.resourceKey,
    label: body.label,
    directoryPath: resourcePath || sourceUrl
  });
  const sourceKind = sourceUrl ? 'git' : 'local_checkout';
  const executionTargetId = sourceUrl
    ? (body.executionTargetId ?? null)
    : await resolveResourceExecutionTargetId(db, project.workspaceId, body.executionTargetId);

  const requestedWorkspaceResourceId = body.workspaceResourceId?.trim() || null;
  const identityLinks = requestedWorkspaceResourceId
    ? await authorizeWorkspaceResourceLink(db, {
        workspaceId: project.workspaceId,
        workspaceResourceId: requestedWorkspaceResourceId
      })
    : [];

  const willBePrimary = body.isPrimary !== false;
  // coo:368: primary resources are always read & write; a non-primary resource
  // defaults to `read` when the caller does not explicitly request `read_write`.
  const resolvedAccessMode = willBePrimary
    ? 'read_write'
    : body.accessMode === 'read_write'
      ? 'read_write'
      : 'read';

  const now = nowIso();
  if (willBePrimary) await clearPrimaryResourcesForTarget(db, { projectId: project.id, now });

  const existing = (await db.get(
    `SELECT id FROM project_resources WHERE project_id = ? AND resource_key = ? AND deleted_at IS NULL`,
    [project.id, resourceKey]
  )) as { id: string } | undefined;
  const resourceId = existing?.id ?? newId();
  if (!existing) {
    const sibling = identityLinks.find(link => link.projectId === project.id);
    if (sibling) {
      throw new ServiceError(
        `Project resource "${sibling.resourceKey}" in this project already links to that workspace resource`,
        'workspace_resource_already_linked',
        409,
        { projectResourceId: sibling.projectResourceId, resourceKey: sibling.resourceKey }
      );
    }
    const workspaceResourceId =
      requestedWorkspaceResourceId ??
      (await createWorkspaceResource(db, {
        workspaceId: project.workspaceId,
        label: body.label?.trim() || resourceKey,
        now
      }));
    await db.run(
      `INSERT INTO project_resources
         (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
          metadata_json, created_at, updated_at, revision, workspace_resource_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '{}', ?, ?, 1, ?)`,
      [
        resourceId,
        project.workspaceId,
        project.id,
        resourceKey,
        body.label ?? null,
        bindBool(DATABASE_DIALECT, willBePrimary),
        resolvedAccessMode,
        now,
        now,
        workspaceResourceId
      ]
    );
  } else if (willBePrimary) {
    await db.run(
      `UPDATE project_resources SET is_primary = ?, access_mode = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
      [bindBool(DATABASE_DIALECT, true), 'read_write', now, resourceId]
    );
  } else if (body.accessMode !== undefined) {
    await db.run(
      `UPDATE project_resources SET access_mode = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
      [resolvedAccessMode, now, resourceId]
    );
  }
  const source = await findProjectResourceSource({
    db,
    resourceId,
    executionTargetId,
    sourceKind
  });
  let descriptorObject: Record<string, unknown> = {};
  if (source) {
    try {
      const parsed = JSON.parse(source.descriptor_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        descriptorObject = parsed as Record<string, unknown>;
      }
    } catch {
      descriptorObject = {};
    }
  }
  if (sourceUrl) {
    descriptorObject.url = sourceUrl;
    delete descriptorObject.path;
  } else {
    descriptorObject.path = resourcePath;
    delete descriptorObject.url;
  }
  const descriptor = JSON.stringify(descriptorObject);
  if (source) {
    await db.run(
      `UPDATE project_resource_sources SET descriptor_json = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
      [descriptor, now, source.id]
    );
  } else {
    await db.run(
      `INSERT INTO project_resource_sources (id, workspace_id, project_id, resource_id, execution_target_id, source_kind, descriptor_json, created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        newId(),
        project.workspaceId,
        project.id,
        resourceId,
        executionTargetId,
        sourceKind,
        descriptor,
        now,
        now
      ]
    );
  }

  if (existing && requestedWorkspaceResourceId) {
    await linkProjectResourceToWorkspaceResource(db, {
      workspaceId: project.workspaceId,
      projectResourceId: resourceId,
      workspaceResourceId: requestedWorkspaceResourceId,
      now
    });
  }
  if (sourceUrl) {
    await bindProjectGitHubRepositoryToResources(db, {
      projectId: project.id,
      workspaceId: project.workspaceId,
      now,
      resourceIds: [resourceId]
    });
  }

  // Client/desktop owns `.overlord/project.json` on linked paths (WS-F3).

  await recordChange(
    {
      entityType: 'project_resource',
      entityId: resourceId,
      operation: 'insert',
      entityRevision: 1,
      projectId: project.id,
      changedFields: [
        sourceUrl ? 'source_url' : 'path',
        'resource_key',
        'is_primary',
        'access_mode',
        ...(requestedWorkspaceResourceId ? ['workspace_resource_id'] : [])
      ],
      workspaceId: project.workspaceId,
      actorWorkspaceUserId: options.actorWorkspaceUserId
    },
    db
  );

  return resourceId;
}

export async function createProjectResource(
  projectId: string,
  body: CreateProjectResourceBody & { path?: string }
): Promise<ProjectResourceDto> {
  return requireDatabaseClient().transaction(async tx => {
    const project = await getProject(projectId, tx, PERMISSIONS.PROJECT_UPDATE);
    const id = await insertProjectResource(tx, project, body, 'directoryPath is required');

    const row = (await tx.get(
      `SELECT id, workspace_id, project_id, resource_key, label,
                is_primary, access_mode, status, workspace_resource_id, created_at, updated_at, revision
           FROM project_resources
          WHERE id = ?`,
      [id]
    )) as ProjectResourceRow;
    const sources = (await tx.all(
      `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
              observed_revision, observed_content_digest
         FROM project_resource_sources WHERE resource_id = ? AND deleted_at IS NULL`,
      [id]
    )) as ProjectResourceSourceRow[];
    return await toProjectResourceDto(row, new Map(), sources);
  });
}

export async function updateProjectResource(
  projectId: string,
  resourceId: string,
  body: UpdateProjectResourceBody
): Promise<ProjectResourceDto> {
  return requireDatabaseClient().transaction(async tx => {
    const existing = await getProjectResourceRow(
      tx,
      projectId,
      resourceId,
      PERMISSIONS.PROJECT_UPDATE
    );
    const now = nowIso();
    const changedFields: string[] = [];
    let revision = existing.revision;

    if (body.resourceKey !== undefined) {
      const nextResourceKey = deriveProjectResourceKey({
        resourceKey: body.resourceKey,
        label: existing.label,
        directoryPath: existing.resource_key
      });
      if (nextResourceKey !== existing.resource_key) {
        revision += 1;
        await tx.run(
          `UPDATE project_resources
              SET resource_key = ?, updated_at = ?, revision = ?
            WHERE id = ?`,
          [nextResourceKey, now, revision, resourceId]
        );
        changedFields.push('resource_key');
      }
    }

    const requestedWorkspaceResourceId = body.workspaceResourceId?.trim() || null;
    if (
      requestedWorkspaceResourceId &&
      requestedWorkspaceResourceId !== (existing.workspace_resource_id ?? null)
    ) {
      await authorizeWorkspaceResourceLink(tx, {
        workspaceId: existing.workspace_id,
        workspaceResourceId: requestedWorkspaceResourceId
      });
      const linked = await linkProjectResourceToWorkspaceResource(tx, {
        workspaceId: existing.workspace_id,
        projectResourceId: resourceId,
        workspaceResourceId: requestedWorkspaceResourceId,
        now
      });
      if (linked.changed) {
        revision += 1;
        changedFields.push('workspace_resource_id');
      }
    }

    const becomingPrimary = body.isPrimary === true && !isTruthyFlag(existing.is_primary);
    if (becomingPrimary) {
      await clearPrimaryResourcesForTarget(tx, {
        projectId,
        now
      });
      // coo:368: a primary resource is always read & write, so promoting a
      // resource to primary also upgrades its access mode.
      await tx.run(
        `UPDATE project_resources
            SET is_primary = ?, access_mode = ?, updated_at = ?, revision = ?
          WHERE id = ?`,
        [bindBool(DATABASE_DIALECT, true), 'read_write', now, revision + 1, resourceId]
      );
      revision += 1;
      changedFields.push('is_primary');
      changedFields.push('access_mode');
    }

    // A standalone access-mode change is honored only when the resource is not
    // (and is not becoming) primary — primary resources are pinned to read_write.
    const staysPrimary = becomingPrimary || isTruthyFlag(existing.is_primary);
    if (body.accessMode !== undefined && !staysPrimary) {
      const nextAccessMode = body.accessMode === 'read_write' ? 'read_write' : 'read';
      if (nextAccessMode !== (existing.access_mode === 'read' ? 'read' : 'read_write')) {
        revision += 1;
        await tx.run(
          `UPDATE project_resources
              SET access_mode = ?, updated_at = ?, revision = ?
            WHERE id = ?`,
          [nextAccessMode, now, revision, resourceId]
        );
        changedFields.push('access_mode');
      }
    }

    if (changedFields.length > 0) {
      await recordChange(
        {
          entityType: 'project_resource',
          entityId: resourceId,
          operation: 'update',
          entityRevision: revision,
          projectId,
          changedFields,
          workspaceId: existing.workspace_id
        },
        tx
      );
    }

    const sources = (await tx.all(
      `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
              observed_revision, observed_content_digest
         FROM project_resource_sources WHERE resource_id = ? AND deleted_at IS NULL`,
      [resourceId]
    )) as ProjectResourceSourceRow[];
    return await toProjectResourceDto(
      await getProjectResourceRow(tx, projectId, resourceId),
      new Map(),
      sources
    );
  });
}

export async function deleteProjectResource(projectId: string, resourceId: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const existing = await getProjectResourceRow(
      tx,
      projectId,
      resourceId,
      PERMISSIONS.PROJECT_UPDATE
    );
    const now = nowIso();
    const revision = existing.revision + 1;

    await tx.run(
      `UPDATE project_resources
        SET deleted_at = ?, updated_at = ?, revision = ?
      WHERE id = ?`,
      [now, now, revision, resourceId]
    );

    await promoteFallbackPrimary(tx, {
      projectId,
      now
    });

    await recordChange(
      {
        entityType: 'project_resource',
        entityId: resourceId,
        operation: 'delete',
        entityRevision: revision,
        projectId,
        workspaceId: existing.workspace_id
      },
      tx
    );
  });
}

/**
 * Disconnect one materialization descriptor while preserving its logical project
 * resource. A resource without sources is intentionally valid: it can be
 * reconnected on another execution target or through a different source kind.
 */
export async function deleteProjectResourceSource(
  projectId: string,
  resourceId: string,
  sourceId: string
): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const resource = await getProjectResourceRow(
      tx,
      projectId,
      resourceId,
      PERMISSIONS.PROJECT_UPDATE
    );
    const source = (await tx.get(
      `SELECT id FROM project_resource_sources
        WHERE id = ? AND project_id = ? AND resource_id = ? AND deleted_at IS NULL`,
      [sourceId, projectId, resourceId]
    )) as { id: string } | undefined;
    if (!source) throw new ApiError(404, 'Project resource source not found');

    const now = nowIso();
    const revision = resource.revision + 1;
    await tx.run(
      `UPDATE project_resource_sources
          SET deleted_at = ?, updated_at = ?, revision = revision + 1
        WHERE id = ?`,
      [now, now, sourceId]
    );
    await tx.run(
      `UPDATE project_resources
          SET updated_at = ?, revision = ?
        WHERE id = ?`,
      [now, revision, resourceId]
    );
    await recordChange(
      {
        entityType: 'project_resource',
        entityId: resourceId,
        operation: 'update',
        entityRevision: revision,
        projectId,
        changedFields: ['sources'],
        workspaceId: resource.workspace_id
      },
      tx
    );
  });
}

/** Replace launch defaults on one source without disturbing its materialization descriptor. */
export async function updateProjectResourceSource(
  projectId: string,
  resourceId: string,
  sourceId: string,
  body: UpdateProjectResourceSourceBody
): Promise<ProjectResourceDto> {
  return requireDatabaseClient().transaction(async tx => {
    const resource = await getProjectResourceRow(
      tx,
      projectId,
      resourceId,
      PERMISSIONS.PROJECT_UPDATE
    );
    const source = await tx.get<ProjectResourceSourceRow>(
      `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
              observed_revision, observed_content_digest
         FROM project_resource_sources
        WHERE id = ? AND project_id = ? AND resource_id = ? AND deleted_at IS NULL`,
      [sourceId, projectId, resourceId]
    );
    if (!source) throw new ApiError(404, 'Project resource source not found');
    if (
      !body.launchDefaults ||
      typeof body.launchDefaults !== 'object' ||
      Array.isArray(body.launchDefaults)
    ) {
      throw new ApiError(400, 'launchDefaults must be an object keyed by agent');
    }

    let descriptor: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(source.descriptor_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        descriptor = parsed as Record<string, unknown>;
      }
    } catch {
      descriptor = {};
    }
    const launchDefaults: Record<
      string,
      { preCommand: string; flags: ReturnType<typeof normalizeAgentLaunchFlags> }
    > = {};
    for (const [rawAgentKey, rawConfig] of Object.entries(body.launchDefaults)) {
      const agentKey = rawAgentKey.trim();
      if (!agentKey || !rawConfig || typeof rawConfig !== 'object') continue;
      const preCommand =
        typeof rawConfig.preCommand === 'string' ? rawConfig.preCommand.trim() : '';
      const flags = normalizeAgentLaunchFlags(rawConfig.flags);
      if (!preCommand && flags.length === 0) continue;
      launchDefaults[agentKey] = { preCommand, flags };
    }
    if (Object.keys(launchDefaults).length > 0) descriptor.launchDefaults = launchDefaults;
    else delete descriptor.launchDefaults;

    const now = nowIso();
    const revision = resource.revision + 1;
    await tx.run(
      `UPDATE project_resource_sources
          SET descriptor_json = ?, updated_at = ?, revision = revision + 1
        WHERE id = ?`,
      [JSON.stringify(descriptor), now, sourceId]
    );
    await tx.run(`UPDATE project_resources SET updated_at = ?, revision = ? WHERE id = ?`, [
      now,
      revision,
      resourceId
    ]);
    await recordChange(
      {
        entityType: 'project_resource',
        entityId: resourceId,
        operation: 'update',
        entityRevision: revision,
        projectId,
        changedFields: ['sources.launch_defaults'],
        workspaceId: resource.workspace_id
      },
      tx
    );

    const sources = await tx.all<ProjectResourceSourceRow>(
      `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
              observed_revision, observed_content_digest
         FROM project_resource_sources WHERE resource_id = ? AND deleted_at IS NULL`,
      [resourceId]
    );
    return toProjectResourceDto(
      await getProjectResourceRow(tx, projectId, resourceId),
      new Map(),
      sources
    );
  });
}

async function getProjectRepositoryResource(
  projectId: string,
  executionTargetId: string | null,
  resourceKey: string | null
): Promise<ProjectResourceDto | null> {
  // A non-null `resourceKey` sorts matching resources first; when the key isn't
  // linked (or is null) `resource_key = NULL` is never true, so the CASE collapses
  // to 1 for every row and ordering falls back to the project primary.
  const db = requireDatabaseClient();
  const row = (await db.get(
    `SELECT id, workspace_id, project_id, resource_key, label,
            is_primary, access_mode, status, created_at, updated_at, revision
       FROM project_resources
      WHERE project_id = ? AND status = 'active' AND deleted_at IS NULL
      ORDER BY CASE WHEN resource_key = ? THEN 0 ELSE 1 END, is_primary DESC, created_at ASC LIMIT 1`,
    [projectId, resourceKey]
  )) as ProjectResourceRow | undefined;
  if (!row) return null;
  const sources = (await db.all(
    `SELECT id, resource_id, execution_target_id, source_kind, descriptor_json,
            observed_revision, observed_content_digest
       FROM project_resource_sources
      WHERE resource_id = ? AND deleted_at IS NULL
      ORDER BY CASE WHEN execution_target_id = ? THEN 0 WHEN execution_target_id IS NULL THEN 1 ELSE 2 END`,
    [row.id, executionTargetId]
  )) as ProjectResourceSourceRow[];
  return await toProjectResourceDto(row, new Map(), sources);
}

export async function getProjectRepository(
  projectId: string,
  executionTargetId: string | null,
  resourceKey: string | null = null
): Promise<ProjectRepositoryDto> {
  await getProject(projectId);

  const scannedAt = nowIso();
  const resource = await getProjectRepositoryResource(projectId, executionTargetId, resourceKey);
  if (!resource) {
    return {
      projectId,
      executionTargetId,
      resource: null,
      status: 'no_resource',
      rootPath: null,
      gitRoot: null,
      branch: null,
      commit: null,
      entries: [],
      truncated: false,
      scannedAt,
      message: 'No active project resource is linked for this execution target.'
    };
  }

  if (resource.type !== 'local_directory') {
    return {
      projectId,
      executionTargetId,
      resource,
      status: 'unsupported_resource',
      rootPath: resource.path,
      gitRoot: null,
      branch: null,
      commit: null,
      entries: [],
      truncated: false,
      scannedAt,
      message: `Repository reading is not supported for ${resource.type} resources yet.`
    };
  }

  const provider = checkoutControlPlaneProvider(backendTargetMetadata(executionTargetId));
  const tree = await provider.readRepositoryTree({
    resourceId: resource.id,
    repoPath: resource.path
  });
  if (tree.ok) {
    return {
      projectId,
      executionTargetId,
      resource,
      status: 'ready',
      rootPath: tree.value.rootPath,
      gitRoot: tree.value.gitRoot,
      branch: tree.value.branch,
      commit: tree.value.commit,
      entries: tree.value.entries,
      truncated: tree.value.truncated,
      scannedAt,
      message: null
    };
  }
  const status =
    tree.code === 'LOCAL_TARGET_REQUIRED' || tree.code === 'LOCAL_TARGET_UNREACHABLE'
      ? 'unsupported_resource'
      : tree.code === 'NOT_GIT_REPOSITORY'
        ? 'not_git_repository'
        : 'unreadable';
  const message =
    tree.code === 'LOCAL_TARGET_REQUIRED'
      ? 'Repository browsing for linked local directories must run on a local execution target.'
      : tree.message;
  return {
    projectId,
    executionTargetId,
    resource,
    status,
    rootPath: resource.path,
    gitRoot: null,
    branch: null,
    commit: null,
    entries: [],
    truncated: false,
    scannedAt,
    message
  };
}

const hexColorPattern = /^#?[0-9a-fA-F]{6}$/;

function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  return hexColorPattern.test(withHash) ? withHash.toLowerCase() : null;
}

export async function createProject(body: CreateProjectBody): Promise<ProjectDto> {
  return requireDatabaseClient().transaction(async tx => {
    const name = (body.name ?? '').trim();
    if (!name) throw new ApiError(400, 'Project name is required');

    const targetWorkspaceId = body.workspaceId?.trim() || getImplicitWorkspaceIdOrNull();
    if (!targetWorkspaceId) {
      throw new ApiError(400, 'workspaceId is required when creating a project');
    }
    const targetWorkspaceUserId = await requireWorkspacePermission({
      workspaceId: targetWorkspaceId,
      permission: PERMISSIONS.PROJECT_CREATE,
      db: tx,
      notFoundMessage: 'Workspace not found or no active membership'
    });

    const color = body.color ? normalizeHexColor(body.color) : null;
    if (body.color && !color) {
      throw new ApiError(400, 'Use a valid 6-digit hex color, like #d4d4d8.');
    }

    const now = nowIso();
    const id = newId();
    const slug = body.slug?.trim() ? slugify(body.slug) : slugify(name);
    const settingsJson = buildProjectSettingsJson({ color: color ?? undefined });
    const maxPosition = (await tx.get(
      `SELECT COALESCE(MAX(position), 0) AS max_position FROM projects
          WHERE workspace_id = ? AND deleted_at IS NULL`,
      [targetWorkspaceId]
    )) as { max_position: number };
    const position = maxPosition.max_position + 1;

    await tx.run(
      `INSERT INTO projects
       (id, workspace_id, slug, name, description, status, settings_json,
        created_by_workspace_user_id, created_at, updated_at, revision, position)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, ?)`,
      [
        id,
        targetWorkspaceId,
        slug,
        name,
        body.description?.trim() || null,
        settingsJson,
        targetWorkspaceUserId,
        now,
        now,
        position
      ]
    );

    await seedDefaultProjectStatuses(tx, { projectId: id, workspaceId: targetWorkspaceId, now });

    await recordChange(
      {
        entityType: 'project',
        entityId: id,
        operation: 'insert',
        entityRevision: 1,
        projectId: id,
        workspaceId: targetWorkspaceId,
        actorWorkspaceUserId: targetWorkspaceUserId
      },
      tx
    );

    const primaryResourcePath = body.primaryResource?.directoryPath?.trim() ?? '';
    if (primaryResourcePath) {
      await insertProjectResource(
        tx,
        { id, workspaceId: targetWorkspaceId },
        {
          directoryPath: primaryResourcePath,
          executionTargetId: body.primaryResource?.executionTargetId,
          isPrimary: true
        },
        'primaryResource.directoryPath is required',
        { actorWorkspaceUserId: targetWorkspaceUserId }
      );
    }

    return getProject(id, tx);
  });
}

function initializationProvisioning(
  row: ProjectInitializationRow,
  resource: ProjectResourceDto | null
): InitializeProjectResultDto['repositoryProvisioning'] {
  const succeeded = row.provisioning_status === 'succeeded';
  return {
    status: row.provisioning_status,
    retryable: row.provisioning_status === 'pending' || row.provisioning_status === 'failed',
    ownerLogin: row.github_owner_login,
    repository:
      succeeded && row.github_repo_id && row.full_name && row.default_branch && row.clone_url
        ? {
            id: row.github_repo_id,
            fullName: row.full_name,
            defaultBranch: row.default_branch,
            private: true,
            cloneUrl: row.clone_url
          }
        : null,
    resource,
    error: row.failure_message
  };
}

/**
 * The mobile composite creation boundary. Internal idea capture is committed in
 * one transaction; the external GitHub side effect is deliberately retried
 * afterwards using the same caller idempotency key.
 */
export async function initializeProject(
  body: InitializeProjectBody,
  deps: {
    createPrivateGitHubRepository: (input: {
      ownerLogin: string;
      name: string;
    }) => Promise<CreatedGitHubRepositoryDto>;
  }
): Promise<InitializeProjectResultDto> {
  const db = requireDatabaseClient();
  const workspaceId = body.workspaceId?.trim();
  const idempotencyKey = body.idempotencyKey?.trim();
  const name = body.name?.trim();
  const description = body.description?.trim();
  const wantsRepository = body.createGitHubRepository === true;
  const ownerLogin = body.githubOwnerLogin?.trim() || null;
  if (!workspaceId || !idempotencyKey || idempotencyKey.length > 200 || !name || !description) {
    throw new ApiError(400, 'workspaceId, idempotencyKey, name, and description are required.');
  }
  if (wantsRepository !== Boolean(ownerLogin)) {
    throw new ApiError(400, 'githubOwnerLogin is required only when creating a GitHub repository.');
  }
  const profileId = await resolveActiveProfileId(db);
  if (!profileId) throw new ApiError(401, 'Authentication required.');

  let initialization = await db.transaction(async tx => {
    const existing = await readProjectInitialization(tx, profileId, idempotencyKey);
    if (existing) return existing;
    const workspaceUserId = await requireWorkspacePermission({
      workspaceId,
      permission: PERMISSIONS.PROJECT_CREATE,
      db: tx,
      notFoundMessage: 'Workspace not found or no active membership'
    });
    const now = nowIso();
    const projectId = newId();
    const maxPosition = (await tx.get(
      `SELECT COALESCE(MAX(position), 0) AS max_position FROM projects
        WHERE workspace_id = ? AND deleted_at IS NULL`,
      [workspaceId]
    )) as { max_position: number };
    await tx.run(
      `INSERT INTO projects (id, workspace_id, slug, name, description, status, settings_json,
          created_by_workspace_user_id, created_at, updated_at, revision, position)
       VALUES (?, ?, ?, ?, ?, 'active', '{}', ?, ?, ?, 1, ?)`,
      [
        projectId,
        workspaceId,
        slugify(name),
        name,
        description,
        workspaceUserId,
        now,
        now,
        maxPosition.max_position + 1
      ]
    );
    await seedDefaultProjectStatuses(tx, { projectId, workspaceId, now });
    await recordChange(
      {
        entityType: 'project',
        entityId: projectId,
        operation: 'insert',
        entityRevision: 1,
        projectId,
        workspaceId,
        actorWorkspaceUserId: workspaceUserId
      },
      tx
    );
    const mission = await createMissionTx(
      { projectId, title: name, firstObjective: description },
      tx,
      true
    );
    const id = newId();
    const status = wantsRepository ? 'pending' : 'not_requested';
    return createProjectInitialization(tx, {
      id,
      profileId,
      workspaceId,
      projectId,
      missionId: mission.missionId,
      idempotencyKey,
      ownerLogin,
      status,
      now
    });
  });

  if (
    initialization.provisioning_status !== 'not_requested' &&
    initialization.provisioning_status !== 'succeeded'
  ) {
    try {
      const repo = await deps.createPrivateGitHubRepository({
        ownerLogin: ownerLogin!,
        name: slugify(name)
      });
      initialization = await persistInitializedRepository({ db, initialization, repo });
    } catch (error) {
      const message =
        error instanceof ApiError ? error.message : 'GitHub repository provisioning failed.';
      const now = nowIso();
      await recordProvisioningFailure(db, {
        id: initialization.id,
        message,
        now
      });
      initialization = (await readProjectInitialization(db, profileId, idempotencyKey))!;
    }
  }

  const project = await getProject(initialization.project_id);
  const mission = await getMissionDetail(initialization.mission_id);
  const resources = await listProjectResources(initialization.project_id);
  const resource = initialization.clone_url
    ? (resources.find(item =>
        item.sources.some(source => source.descriptor.url === initialization.clone_url)
      ) ?? null)
    : null;
  return {
    project,
    mission,
    repositoryProvisioning: initializationProvisioning(initialization, resource)
  };
}

async function persistInitializedRepository({
  db,
  initialization,
  repo
}: {
  db: DatabaseClient;
  initialization: ProjectInitializationRow;
  repo: CreatedGitHubRepositoryDto;
}): Promise<ProjectInitializationRow> {
  return db.transaction(async tx => {
    const current = (await readProjectInitializationById(tx, initialization.id))!;
    if (current.provisioning_status === 'succeeded') return current;
    const project = await getProject(current.project_id, tx, PERMISSIONS.PROJECT_READ);
    const now = nowIso();
    await recordPrivateRepositoryLink(tx, { project, repo, now });
    const resourceId = await insertProjectResource(
      tx,
      project,
      {
        sourceUrl: repo.cloneUrl,
        label: repo.fullName,
        isPrimary: false,
        accessMode: 'read'
      },
      'GitHub clone URL is required'
    );
    // GitHub returned this repository's ID when it created it, and this
    // resource's source is its clone URL: a verified repository match.
    await bindVerifiedProviderRepository(tx, {
      workspaceId: project.workspaceId,
      projectResourceId: resourceId,
      repository: { provider: 'github', repositoryId: repo.id },
      now
    });
    return recordProvisioningSuccess(tx, { id: current.id, repo, now });
  });
}

export async function updateProject(id: string, body: UpdateProjectBody): Promise<ProjectDto> {
  return requireDatabaseClient().transaction(async tx => {
    const { workspaceId, workspaceUserId } = await requireProjectPermission({
      projectId: id,
      permission: PERMISSIONS.PROJECT_UPDATE,
      db: tx
    });
    const existing = (await tx.get(
      `SELECT * FROM projects
         WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL${tx.dialect === 'postgres' ? ' FOR UPDATE' : ''}`,
      [id, workspaceId]
    )) as ProjectRow | undefined;
    if (!existing) throw new ApiError(404, 'Project not found');

    const fields: string[] = [];
    const setParams: unknown[] = [];
    const changed: string[] = [];

    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name) throw new ApiError(400, 'Project name cannot be empty');
      fields.push('name = ?');
      setParams.push(name);
      changed.push('name');
    }
    if (body.description !== undefined) {
      fields.push('description = ?');
      setParams.push(body.description?.trim() || null);
      changed.push('description');
    }
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'archived') {
        throw new ApiError(400, 'Invalid project status');
      }
      fields.push('status = ?');
      setParams.push(body.status);
      changed.push('status');
    }
    // Merge settings into one write. The Postgres row lock serializes concurrent
    // settings edits; the SQLite adapter serializes transactions on its client.
    const settingsUpdates: {
      color?: string | null;
      defaultBranch?: string | null;
      preLaunchCommands?: string[];
      launchEnvVars?: Record<string, string>;
      attachInstructions?: string | null;
    } = {};
    if (body.color !== undefined) {
      const color = body.color ? normalizeHexColor(body.color) : null;
      if (body.color && !color) {
        throw new ApiError(400, 'Use a valid 6-digit hex color, like #d4d4d8.');
      }
      settingsUpdates.color = color;
    }
    if (body.defaultBranch !== undefined) {
      const branch = body.defaultBranch?.trim() || null;
      if (branch && !isValidBranchName(branch)) {
        throw new ApiError(400, 'Enter a valid git branch name (e.g. main, develop, release/v2).');
      }
      settingsUpdates.defaultBranch = branch;
    }
    if (body.preLaunchCommands !== undefined) {
      if (!Array.isArray(body.preLaunchCommands)) {
        throw new ApiError(400, 'preLaunchCommands must be an array of command strings.');
      }
      settingsUpdates.preLaunchCommands = normalizePreLaunchCommands(body.preLaunchCommands);
    }
    if (body.launchEnvVars !== undefined) {
      if (
        !body.launchEnvVars ||
        typeof body.launchEnvVars !== 'object' ||
        Array.isArray(body.launchEnvVars)
      ) {
        throw new ApiError(400, 'launchEnvVars must be an object of name/value strings.');
      }
      settingsUpdates.launchEnvVars = normalizeLaunchEnvVars(body.launchEnvVars);
    }
    if (body.attachInstructions !== undefined) {
      if (
        body.attachInstructions !== null &&
        (typeof body.attachInstructions !== 'string' || body.attachInstructions.length > 4000)
      ) {
        throw new ApiError(400, 'Attach instructions must be text of up to 4,000 characters.');
      }
      const text = body.attachInstructions;
      if (text !== null && (text.includes('\0') || toUSVString(text) !== text)) {
        throw new ApiError(
          400,
          'Attach instructions must be valid Unicode text without null characters.'
        );
      }
      settingsUpdates.attachInstructions = text?.trim() || null;
    }
    if (Object.keys(settingsUpdates).length > 0) {
      fields.push('settings_json = ?');
      setParams.push(mergeProjectSettingsJson(existing.settings_json, settingsUpdates));
      changed.push('settings_json');
    }
    if (fields.length === 0) return getProject(id, tx);

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE projects SET ${fields.join(', ')}, updated_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
      [...setParams, now, revision, id, workspaceId]
    );

    await recordChange(
      {
        entityType: 'project',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        projectId: id,
        changedFields: changed,
        workspaceId,
        actorWorkspaceUserId: workspaceUserId
      },
      tx
    );
    return getProject(id, tx);
  });
}

export async function deleteProject(id: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const { workspaceId, workspaceUserId } = await requireProjectPermission({
      projectId: id,
      permission: PERMISSIONS.PROJECT_DELETE,
      db: tx
    });
    const existing = (await tx.get(
      `SELECT id, revision FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [id, workspaceId]
    )) as { id: string; revision: number } | undefined;
    if (!existing) throw new ApiError(404, 'Project not found');

    const now = nowIso();
    const revision = existing.revision + 1;

    // Cascade soft-delete to missions and their objectives.
    const missionIds = (
      (await tx.all(
        `SELECT id FROM missions WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [id, workspaceId]
      )) as { id: string }[]
    ).map(r => r.id);

    for (const missionId of missionIds) {
      await tx.run(
        `UPDATE objectives SET deleted_at = ?, revision = revision + 1
         WHERE mission_id = ? AND deleted_at IS NULL`,
        [now, missionId]
      );
    }

    if (missionIds.length > 0) {
      await tx.run(
        `UPDATE missions SET deleted_at = ?, revision = revision + 1
         WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [now, id, workspaceId]
      );
    }

    await tx.run(
      `DELETE FROM outbox_messages WHERE workspace_id = ? AND topic = ?
       AND ${claudeWakeOrchestrationSql(tx.dialect)} IN (SELECT o.id FROM orchestrations o
         JOIN missions m ON m.id = o.mission_id AND m.workspace_id = o.workspace_id
         WHERE m.project_id = ? AND m.workspace_id = ?)`,
      [workspaceId, CLAUDE_WAKE_TOPIC, id, workspaceId]
    );
    await tx.run(
      `DELETE FROM orchestrations WHERE mission_id IN
       (SELECT id FROM missions WHERE project_id = ? AND workspace_id = ?)`,
      [id, workspaceId]
    );
    await tx.run(
      `UPDATE projects SET deleted_at = ?, updated_at = ?, revision = ?
       WHERE id = ? AND workspace_id = ?`,
      [now, now, revision, id, workspaceId]
    );

    await recordChange(
      {
        entityType: 'project',
        entityId: id,
        operation: 'delete',
        entityRevision: revision,
        projectId: id,
        workspaceId,
        actorWorkspaceUserId: workspaceUserId
      },
      tx
    );
  });
}

// ---- Missions -------------------------------------------------------------

function missionHasUnseenBlockingQuestionSql(dialect: SqlDialect): string {
  // An ask links its request through its own `payload_json.agentRequestId`;
  // `agent_requests.source_event_id` references `agent_session_events` and is
  // never set for an ask.
  const askRequestId = jsonTextFieldSql('me.payload_json', 'agentRequestId', dialect);
  const answerRequestId = jsonTextFieldSql('answer.payload_json', 'agentRequestId', dialect);
  return `
         (SELECT COUNT(*) > 0 FROM mission_events me
            WHERE me.mission_id = t.id AND me.type = 'ask'
              AND NOT EXISTS (
                SELECT 1 FROM mission_events answer
                 WHERE answer.mission_id = me.mission_id
                   AND answer.type = 'answer'
                   AND ${answerRequestId} = ${askRequestId}
              )
              AND (
                NOT EXISTS (SELECT 1 FROM mission_status_seen mss
                  WHERE mss.mission_id = t.id AND mss.status_id = 'blocking_question')
                OR me.created_at > (SELECT mss.seen_at FROM mission_status_seen mss
                  WHERE mss.mission_id = t.id AND mss.status_id = 'blocking_question')
              ))
            AS has_unseen_blocking_question`;
}

const missionHasUnseenReturnedToExecuteSql = `
         (CASE WHEN t.returned_to_execute_at IS NOT NULL
                    AND (
                      NOT EXISTS (SELECT 1 FROM mission_status_seen mss
                        WHERE mss.mission_id = t.id AND mss.status_id = 'returned_to_execute')
                      OR t.returned_to_execute_at > (SELECT mss.seen_at FROM mission_status_seen mss
                        WHERE mss.mission_id = t.id AND mss.status_id = 'returned_to_execute')
                    )
               THEN 1 ELSE 0 END)
            AS has_unseen_returned_to_execute`;

function selectMissionsSql(dialect: SqlDialect): string {
  return `
  SELECT t.id, t.workspace_id, t.project_id, t.display_id, t.sequence_number, t.title,
         t.status_id, t.previous_status_id, t.status_entered_at, t.status_type,
         t.board_position, t.priority,
         t.assigned_workspace_user_id,
         t.notes_text,
         t.schedule_id, t.due_datetime,
         t.created_at, t.updated_at, t.revision, t.active_branch, t.branch_override,
         t.worktree_preference, t.allow_parallel_objectives,
         t.created_by_kind, t.created_by_agent, t.created_by_workspace_user_id,
         t.created_by_token_id, t.created_by_token_label,
         t.created_by_session_id,
         (SELECT COUNT(*) FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL) AS objective_count,
         (SELECT COUNT(*) FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'complete')
            AS completed_objective_count,
         -- pending_delivery counts as executing: the agent re-attached after
         -- finishing a turn and is still on the objective, so the card should
         -- keep reading as live work rather than going quiet until delivery.
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL
              AND o.state IN (${sqlObjectiveStates(ACTIVE_OBJECTIVE_STATES)}))
            AS has_executing_objective,
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'complete')
            AS has_completed_objective,
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL
              AND o.state = 'draft' AND TRIM(o.instruction_text) != '')
            AS has_pending_objective_with_instructions,
${missionHasUnseenBlockingQuestionSql(dialect)},
${missionHasUnseenReturnedToExecuteSql},
         -- firstDraft (automations): the first live draft by position, blank allowed.
         (SELECT o.resource_key FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'draft'
            ORDER BY o.position ASC, o.created_at ASC, o.id ASC
            LIMIT 1) AS draft_objective_resource_key
  FROM missions t
  WHERE t.workspace_id = ? AND t.deleted_at IS NULL
`;
}

/**
 * Every non-deleted objective belonging to `missionIds`, grouped by mission and
 * ordered by `position`, resolved in a single statement. This is the batched
 * counterpart to `listObjectives` and exists so a client that renders objective
 * bodies for a whole board (the mobile chat feed) does not have to issue one
 * request — and one query — per mission. The caller is responsible for
 * authorizing the mission set before calling.
 */
async function getObjectivesByMission(
  missionIds: string[],
  db: DatabaseClient = requireDatabaseClient()
): Promise<Map<string, ObjectiveDto[]>> {
  const byMission = new Map<string, ObjectiveDto[]>();
  if (missionIds.length === 0) return byMission;
  const placeholders = missionIds.map(() => '?').join(', ');
  const rows = (await db.all(
    `SELECT o.*, m.display_id AS mission_display_id,
         e.id AS queue_entry_id, e.queue_id, q.name AS queue_name,
         CASE WHEN e.id IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM run_queue_entries er WHERE er.queue_id = e.queue_id AND er.deleted_at IS NULL AND (er.position < e.position OR (er.position = e.position AND er.id <= e.id))) END AS queue_position,
         e.state AS queue_state, e.blocked_reason AS queue_blocked_reason,
         e.waiting_reason AS queue_waiting_reason, e.waiting_on_objective_id AS queue_waiting_on_objective_id,
         e.attempt_count AS queue_attempt_count, wo.display_key AS queue_waiting_on_objective_display_key,
         (
           SELECT s.external_session_id
             FROM agent_sessions s
            WHERE s.objective_id = o.id AND s.deleted_at IS NULL
            ORDER BY s.started_at DESC
            LIMIT 1
         ) AS external_session_id
         FROM objectives o
         JOIN missions m ON m.id = o.mission_id
         LEFT JOIN run_queue_entries e ON e.objective_id = o.id AND e.deleted_at IS NULL
         LEFT JOIN run_queues q ON q.id = e.queue_id AND q.deleted_at IS NULL
         LEFT JOIN objectives wo ON wo.id = e.waiting_on_objective_id AND wo.deleted_at IS NULL
        WHERE o.mission_id IN (${placeholders}) AND o.deleted_at IS NULL
        ORDER BY o.mission_id ASC, o.position ASC`,
    missionIds
  )) as ObjectiveRow[];
  for (const row of rows) {
    const list = byMission.get(row.mission_id) ?? [];
    list.push(toObjectiveDto(row));
    byMission.set(row.mission_id, list);
  }
  return byMission;
}

/**
 * Rolling window applied to terminal (`complete` / `cancelled`) missions on the
 * board surfaces (coo:941). Finished missions accumulate without bound, so the
 * project board loads only those touched inside this window by
 * default; a client that needs the full archive opts out with
 * `includeAllCompleted`. Missions of every other status type are never windowed.
 */
export const COMPLETED_MISSION_WINDOW_DAYS = 21;

/** Status types the completed-mission window applies to. */
const WINDOWED_MISSION_STATUS_TYPES = ['complete', 'cancelled'] as const;

const COMPLETED_MISSION_WINDOW_MS = COMPLETED_MISSION_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/**
 * `AND` fragment restricting terminal missions to the rolling window, with the
 * parameters it binds. Returns an empty fragment when the caller asked for the
 * whole archive. `updated_at` stands in for a completion timestamp: the schema
 * has none, and a finished mission's last touch is what an operator recognizes
 * as its recency. Aligned with `idx_missions_project_status_updated`.
 */
function completedMissionWindowSql(
  includeAllCompleted: boolean,
  now: number = Date.now()
): { sql: string; params: string[] } {
  if (includeAllCompleted) return { sql: '', params: [] };
  const placeholders = WINDOWED_MISSION_STATUS_TYPES.map(() => '?').join(', ');
  return {
    sql: ` AND (t.status_type NOT IN (${placeholders}) OR t.updated_at >= ?)`,
    params: [
      ...WINDOWED_MISSION_STATUS_TYPES,
      new Date(now - COMPLETED_MISSION_WINDOW_MS).toISOString()
    ]
  };
}

export async function listMissions(
  projectId: string,
  options: { includeObjectives?: boolean; includeAllCompleted?: boolean } = {}
): Promise<MissionDto[]> {
  const { workspaceId } = await requireProjectPermission({
    projectId,
    permission: PERMISSIONS.MISSION_READ
  });
  if (options.includeObjectives) {
    await requireProjectPermission({ projectId, permission: PERMISSIONS.OBJECTIVE_READ });
  }
  // Board order: ascending board_position within each column, with
  // sequence_number DESC as a stable tiebreaker (e.g. brand-new missions that
  // share a position before the column is first reordered).
  const db = requireDatabaseClient();
  const completedWindow = completedMissionWindowSql(options.includeAllCompleted === true);
  const rows = (await db.all(
    `${selectMissionsSql(db.dialect)} AND t.project_id = ?${completedWindow.sql}
         ORDER BY t.board_position ASC, t.sequence_number DESC`,
    [workspaceId, projectId, ...completedWindow.params]
  )) as MissionRow[];
  const tagsByMission = await getTagsByMission(rows.map(row => row.id));
  const objectivesByMission = options.includeObjectives
    ? await getObjectivesByMission(rows.map(row => row.id))
    : null;
  return rows.map(row => {
    const dto = toMissionDto(row, tagsByMission.get(row.id) ?? []);
    return objectivesByMission
      ? { ...dto, objectives: objectivesByMission.get(row.id) ?? [] }
      : dto;
  });
}

async function hydrateMissionDtos({
  workspaceId,
  missionIds,
  client
}: {
  workspaceId: string;
  missionIds: string[];
  client: DatabaseClient;
}): Promise<MissionDto[]> {
  if (missionIds.length === 0) return [];
  const rows = (await client.all(
    `${selectMissionsSql(client.dialect)} AND t.id IN (${missionIds.map(() => '?').join(', ')})`,
    [workspaceId, ...missionIds]
  )) as MissionRow[];
  const byId = new Map(rows.map(row => [row.id, row]));
  const tagsByMission = await getTagsByMission(missionIds);
  return missionIds.flatMap(id => {
    const row = byId.get(id);
    return row ? [toMissionDto(row, tagsByMission.get(id) ?? [])] : [];
  });
}

async function searchMissionsInWorkspace({
  query,
  projectId,
  projectIds,
  statusTypes,
  resourceKeys,
  dateField,
  from,
  to,
  limit = 25,
  workspaceId,
  client
}: {
  query?: string | null;
  projectId?: string | null;
  projectIds?: string[] | null;
  statusTypes?: string[] | null;
  resourceKeys?: string[] | null;
  dateField?: MissionSearchDateField | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
  workspaceId: string;
  client: DatabaseClient;
}) {
  const resolvedProjectIds = projectIds?.length ? projectIds : projectId ? [projectId] : [];
  return searchWorkspaceMissions({
    db: client,
    workspaceId,
    query,
    projectIds: resolvedProjectIds,
    statusTypes,
    resourceKeys,
    dateField,
    from,
    to,
    limit
  });
}

function authorizedSearchProjectIds(requested: string[] | null | undefined): string[] | undefined {
  const allowed = getActiveTokenProjectIds();
  if (allowed === null) return requested ?? undefined;
  if (requested?.some(id => !allowed.includes(id))) throw new ApiError(404, 'Project not found');
  // Search helpers interpret [] as all projects, so use an impossible key for
  // a token whose selected projects have all been deleted.
  return requested?.length ? requested : allowed.length ? [...allowed] : ['__no_project__'];
}

export async function searchMissions({
  query,
  projectId,
  statusTypes,
  resourceKeys,
  dateField,
  from,
  to,
  limit = 25
}: {
  query?: string | null;
  projectId?: string | null;
  statusTypes?: string[] | null;
  resourceKeys?: string[] | null;
  dateField?: MissionSearchDateField | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
}): Promise<MissionDto[]> {
  const client = requireDatabaseClient();
  const scopedProjects = authorizedSearchProjectIds(projectId ? [projectId] : null);
  if (projectId) {
    const { workspaceId } = await requireProjectPermission({
      projectId,
      permission: PERMISSIONS.MISSION_READ,
      db: client
    });
    const result = await searchMissionsInWorkspace({
      query,
      projectIds: scopedProjects,
      statusTypes,
      resourceKeys,
      dateField,
      from,
      to,
      limit,
      workspaceId,
      client
    });
    return hydrateMissionDtos({
      workspaceId,
      missionIds: result.hits.map(hit => hit.id),
      client
    });
  }

  const scopes = await authorizedWorkspaceScopesInActiveOrganization(
    PERMISSIONS.MISSION_READ,
    client
  );
  const quotas = allocateWorkspaceSearchLimits({
    workspaceIds: scopes.map(scope => scope.workspaceId),
    limit
  });
  const ranked = (
    await Promise.all(
      scopes.map(async scope => {
        const result = await searchMissionsInWorkspace({
          query,
          projectIds: scopedProjects,
          statusTypes,
          resourceKeys,
          dateField,
          from,
          to,
          limit: quotas.get(scope.workspaceId) ?? 0,
          workspaceId: scope.workspaceId,
          client
        });
        return result.hits;
      })
    )
  )
    .flat()
    .sort(
      (left, right) =>
        right.relevance - left.relevance || right.updatedAt.localeCompare(left.updatedAt)
    )
    .slice(0, limit);

  const byWorkspace = new Map<string, string[]>();
  for (const hit of ranked) {
    const ids = byWorkspace.get(hit.workspaceId) ?? [];
    ids.push(hit.id);
    byWorkspace.set(hit.workspaceId, ids);
  }
  const dtosById = new Map<string, MissionDto>();
  await Promise.all(
    [...byWorkspace.entries()].map(async ([workspaceId, missionIds]) => {
      const dtos = await hydrateMissionDtos({ workspaceId, missionIds, client });
      for (const dto of dtos) dtosById.set(dto.id, dto);
    })
  );
  return ranked.flatMap(hit => {
    const dto = dtosById.get(hit.id);
    return dto ? [dto] : [];
  });
}

export async function searchMissionsAcrossWorkspacesV3({
  query,
  projectIds,
  statusTypes,
  resourceKeys,
  dateField,
  from,
  to,
  limit = 25,
  entityTypes,
  objectiveStates,
  matchesPerResult,
  candidateLimit
}: {
  query?: string | null;
  projectIds?: string[] | null;
  statusTypes?: string[] | null;
  resourceKeys?: string[] | null;
  dateField?: MissionSearchDateField | null;
  from?: string | null;
  to?: string | null;
  limit?: number;
  entityTypes?: string[] | null;
  objectiveStates?: string[] | null;
  matchesPerResult?: number | string | null;
  candidateLimit?: number | null;
}): Promise<SearchResponseV3> {
  const client = requireDatabaseClient();
  const projects =
    authorizedSearchProjectIds(projectIds?.filter(id => id.trim() !== '') ?? null) ?? [];
  const searchInWorkspace = ({
    workspaceId,
    workspaceLimit
  }: {
    workspaceId: string;
    workspaceLimit: number;
  }) =>
    searchWorkspaceMissionsV3({
      db: client,
      workspaceId,
      query,
      projectIds: projects,
      statusTypes,
      resourceKeys,
      dateField,
      from,
      to,
      limit: workspaceLimit,
      entityTypes,
      objectiveStates,
      matchesPerResult,
      candidateLimit
    });

  if (projects.length === 1 && projects[0] !== '__no_project__') {
    const { workspaceId } = await requireProjectPermission({
      projectId: projects[0]!,
      permission: PERMISSIONS.MISSION_READ,
      db: client
    });
    return toSearchResponseV3(await searchInWorkspace({ workspaceId, workspaceLimit: limit }));
  }

  const scopes = await authorizedWorkspaceScopesInActiveOrganization(
    PERMISSIONS.MISSION_READ,
    client
  );
  const quotas = allocateWorkspaceSearchLimits({
    workspaceIds: scopes.map(scope => scope.workspaceId),
    limit
  });
  const results = await Promise.all(
    scopes.map(scope =>
      searchInWorkspace({
        workspaceId: scope.workspaceId,
        workspaceLimit: quotas.get(scope.workspaceId) ?? 0
      })
    )
  );
  return mergeWorkspaceSearchV3({ results, limit });
}

/**
 * Exhaustive exact-reference lookup in exactly one project (contract v155). The project
 * must be readable by the caller and, for a project-scoped token, selected by it.
 */
export async function searchMissionReferences({
  projectIds,
  reference,
  cursor,
  limit
}: {
  projectIds: string[] | null;
  reference: string;
  cursor?: string | null;
  limit?: number | null;
}): Promise<MissionReferenceSearchResponse> {
  if (projectIds?.length !== 1) {
    throw new ApiError(400, 'An exact reference lookup requires exactly one --project-id');
  }
  const client = requireDatabaseClient();
  const [projectId] = authorizedSearchProjectIds(projectIds)!;
  const { workspaceId } = await requireProjectPermission({
    projectId: projectId!,
    permission: PERMISSIONS.MISSION_READ,
    db: client
  });
  return searchMissionReferencesInProject({
    db: client,
    workspaceId,
    projectId: projectId!,
    reference,
    cursor,
    limit
  });
}

// New cards drop in at the top of their column. Gap-based: one step (100) above
// the current minimum so no renumber is needed until the column is reordered.
async function getProjectStatus(
  db: DatabaseClient,
  projectId: string,
  statusId: string
): Promise<ProjectStatusRow> {
  const statusRow = (await db.get(
    `SELECT * FROM project_statuses WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
    [statusId, projectId]
  )) as ProjectStatusRow | undefined;
  if (!statusRow) {
    throw new ApiError(409, 'That status is not available for missions in this project');
  }
  return statusRow;
}

/** Repoint denormalized project_id columns on mission-owned rows. */
async function cascadeMissionProjectId(
  db: DatabaseClient,
  {
    workspaceId,
    missionId,
    newProjectId,
    now
  }: {
    workspaceId: string;
    missionId: string;
    newProjectId: string;
    now: string;
  }
): Promise<void> {
  await db.run(
    `UPDATE objectives
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
  await db.run(
    `UPDATE agent_sessions
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
  await db.run(
    `UPDATE mission_events SET project_id = ?
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, missionId, workspaceId]
  );
  await db.run(
    `UPDATE deliveries
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
  await db.run(
    `UPDATE artifacts
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
  await db.run(
    `UPDATE changed_files
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
  await db.run(
    `UPDATE execution_requests
       SET project_id = ?, updated_at = ?, revision = revision + 1
     WHERE mission_id = ? AND workspace_id = ?`,
    [newProjectId, now, missionId, workspaceId]
  );
}

async function getMissionRow(
  missionRef: string,
  db: DatabaseClient = requireDatabaseClient(),
  permission: Permission = PERMISSIONS.MISSION_READ
): Promise<MissionRow> {
  const { workspaceId, missionId } = await requireMissionPermission({
    missionRef,
    permission,
    db
  });
  const row = (await db.get(`${selectMissionsSql(db.dialect)} AND t.id = ?`, [
    workspaceId,
    missionId
  ])) as MissionRow | undefined;
  if (!row) throw new ApiError(404, 'Mission not found');
  return row;
}

/**
 * Stamps seen rows in `mission_status_seen` for every unseen status indicator
 * on the mission, clearing the mission card's corner dots. Called when a user
 * opens a mission's detail. No-ops (and records no change) when there are no
 * unseen statuses, so repeated opens don't churn the change feed or loop the
 * realtime board invalidation. Does not touch `updated_at`/`revision`, keeping
 * board ordering and optimistic concurrency untouched.
 */
export async function markMissionStatusesSeen(missionRef: string): Promise<void> {
  const db = requireDatabaseClient();
  const row = await getMissionRow(missionRef, db);

  const toMark: string[] = [];
  if (row.has_unseen_blocking_question === 1) toMark.push('blocking_question');
  if (row.has_unseen_returned_to_execute === 1) toMark.push('returned_to_execute');
  if (toMark.length === 0) return;

  const now = nowIso();
  await db.transaction(async tx => {
    for (const statusId of toMark) {
      await tx.run(
        `INSERT INTO mission_status_seen (mission_id, status_id, seen_at)
         VALUES (?, ?, ?)
         ON CONFLICT (mission_id, status_id) DO UPDATE SET seen_at = excluded.seen_at`,
        [row.id, statusId, now]
      );
    }
    await recordChange(
      {
        entityType: 'mission',
        entityId: row.id,
        operation: 'update',
        entityRevision: row.revision,
        projectId: row.project_id,
        missionId: row.id,
        workspaceId: row.workspace_id,
        changedFields: toMark.map(s => `${s}_seen`)
      },
      tx
    );
    // A seen ask no longer leads the Live Activity, so the card drops back to
    // the objective meter on the next push.
    if (toMark.includes('blocking_question')) {
      await enqueueLiveActivityRefreshForMission({
        db: tx,
        workspaceId: row.workspace_id,
        missionId: row.id,
        now
      });
    }
  });
}

/**
 * Resolves what the authoring agent was working on when it filed this mission.
 *
 * `missions.created_by_session_id` is a soft reference with no foreign key, so
 * the session (and its mission) may be gone; every failure to resolve returns
 * `null` rather than throwing, and the mission page renders without the
 * provenance line. This is detail-only on purpose — a board of 200 cards should
 * not pay two joins each for a sentence nobody can read at card size.
 */
async function missionCreatedFromDto(
  row: MissionRow,
  db: DatabaseClient = requireDatabaseClient()
): Promise<MissionCreatedFromDto | null> {
  const sessionId = row.created_by_session_id?.trim();
  if (!sessionId) return null;
  const found = (await db.get(
    `SELECT s.id, s.mission_id, s.agent_identifier, m.display_id, m.project_id
       FROM agent_sessions s
       LEFT JOIN missions m ON m.id = s.mission_id AND m.deleted_at IS NULL
      WHERE s.id = ? AND s.workspace_id = ? AND s.deleted_at IS NULL`,
    [sessionId, row.workspace_id]
  )) as
    | {
        id: string;
        mission_id: string;
        agent_identifier: string;
        display_id: string | null;
        project_id: string | null;
      }
    | undefined;
  if (!found?.display_id || !found.project_id || !projectInTokenScope(found.project_id))
    return null;
  return {
    sessionId: found.id,
    missionId: found.mission_id,
    missionDisplayId: found.display_id,
    agentIdentifier: found.agent_identifier
  };
}

export async function getMissionDetail(
  missionRef: string,
  { includeConversationLinks = false }: { includeConversationLinks?: boolean } = {}
): Promise<MissionDetailDto> {
  const row = await getMissionRow(missionRef);
  const mission = toMissionDto(row, await getMissionTags(row.id));
  const objectives = await listObjectives(row.id);
  const statuses = await selectProjectStatuses(row.project_id);
  const executionRequests = await listMissionExecutionRequests(row.id);
  const terminalSessions = await listMissionTerminalSessions(row.id);
  // Only the interactive detail route opts in. Token reads, other detail-shaped
  // responses and agent/export consumers keep the ordinary projection.
  const ownerId =
    includeConversationLinks && getActiveTokenId() === null && getActiveTokenProjectIds() === null
      ? await requireWorkspacePermission({
          workspaceId: row.workspace_id,
          permission: PERMISSIONS.MISSION_READ
        })
      : null;
  const conversationLinks = ownerId
    ? await listMissionConversationLinks({
        db: requireDatabaseClient(),
        workspaceId: row.workspace_id,
        projectId: row.project_id,
        missionId: row.id,
        ownerWorkspaceUserId: ownerId
      })
    : undefined;
  return {
    ...mission,
    objectives,
    statuses,
    executionRequests,
    terminalSessions,
    ...(conversationLinks && Object.keys(conversationLinks).length > 0
      ? { conversationLinksByObjective: conversationLinks }
      : {}),
    branch: await missionBranchDto(row),
    createdFrom: await missionCreatedFromDto(row)
  };
}

interface MissionEventRow {
  id: string;
  mission_id: string;
  objective_id: string | null;
  type: string;
  phase: string | null;
  summary: string;
  source: string;
  actor_workspace_user_id: string | null;
  actor_display_name: string | null;
  actor_handle: string | null;
  actor_metadata_json: string | null;
  external_url: string | null;
  payload_json: string | null;
  created_at: string;
}

/**
 * Returns a mission's workflow history newest-first for the live activity feed.
 * `mission_events` is append-only, so there is no soft-delete filter; the
 * workspace scope guards against cross-workspace reads.
 */
export async function listMissionEvents(
  missionRef: string,
  limit = 200
): Promise<MissionEventDto[]> {
  const mission = await getMissionRow(missionRef, undefined, PERMISSIONS.EVENT_READ);
  const rows = (await requireDatabaseClient().all(
    `SELECT me.id, me.mission_id, me.objective_id, me.type, me.phase, me.summary,
              me.source, me.actor_workspace_user_id, me.external_url, me.payload_json, me.created_at,
              p.display_name AS actor_display_name,
              p.handle AS actor_handle,
              p.metadata_json AS actor_metadata_json
         FROM mission_events me
         LEFT JOIN workspace_users wu
           ON wu.id = me.actor_workspace_user_id
          AND wu.workspace_id = me.workspace_id
          AND wu.deleted_at IS NULL
         LEFT JOIN profiles p
           ON p.id = wu.profile_id
          AND p.deleted_at IS NULL
        WHERE me.mission_id = ? AND me.workspace_id = ?
        ORDER BY me.created_at DESC, me.id DESC
        LIMIT ?`,
    [mission.id, mission.workspace_id, limit]
  )) as MissionEventRow[];
  return rows.map(row => ({
    id: row.id,
    missionId: row.mission_id,
    objectiveId: row.objective_id,
    type: row.type,
    phase: row.phase,
    summary: row.summary,
    source: row.source,
    actorWorkspaceUserId: row.actor_workspace_user_id,
    actor:
      row.actor_workspace_user_id && row.actor_display_name
        ? {
            workspaceUserId: row.actor_workspace_user_id,
            displayName: row.actor_display_name,
            handle: row.actor_handle,
            avatarUrl: avatarUrlFromProfileMetadata(row.actor_metadata_json ?? '{}')
          }
        : null,
    externalUrl: row.external_url,
    ...(row.type === 'delivery'
      ? { deliveryId: deliveryIdFromEventPayload(row.payload_json) }
      : {}),
    ...missionEventLaunchAttribution(row.type, row.payload_json),
    createdAt: row.created_at
  }));
}

function deliveryIdFromEventPayload(payloadJson: string | null): string | null {
  if (!payloadJson) return null;
  try {
    const payload = JSON.parse(payloadJson) as { deliveryId?: unknown };
    return typeof payload.deliveryId === 'string' && payload.deliveryId.trim()
      ? payload.deliveryId
      : null;
  } catch {
    return null;
  }
}

export function deliveryReportFromPayload(
  payloadJson: string | null,
  summary: string
): DeliveryReportPayloadV1 {
  if (!payloadJson) return readDeliveryReport({ summary, deliveryReport: undefined });
  try {
    const payload = JSON.parse(payloadJson) as { deliveryReport?: unknown };
    return readDeliveryReport({ summary, deliveryReport: payload.deliveryReport });
  } catch {
    return readDeliveryReport({ summary, deliveryReport: undefined });
  }
}

interface DeliveryRow {
  id: string;
  mission_id: string;
  objective_id: string;
  session_id: string | null;
  summary: string;
  verification_summary: string | null;
  follow_up_notes: string | null;
  payload_json: string | null;
  delivered_at: string;
  agent_identifier: string | null;
  model_identifier: string | null;
}

function asTotal(value: unknown): number {
  const total = Number(value);
  return Number.isFinite(total) ? total : 0;
}

/** Returns delivery records without exposing their arbitrary persisted payload JSON. */
export async function listMissionDeliveries(
  missionRef: string,
  limit = MISSION_EVIDENCE_LIST_LIMIT
): Promise<MissionDeliveriesDto> {
  const mission = await getMissionRow(missionRef, undefined, PERMISSIONS.MISSION_READ);
  const db = requireDatabaseClient();
  const countRow = (await db.get(
    `SELECT COUNT(*) AS total
       FROM deliveries
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [mission.id, mission.workspace_id]
  )) as { total: number | string | bigint } | undefined;
  const rows = (await db.all(
    `SELECT d.id, d.mission_id, d.objective_id, d.session_id, d.summary,
            d.verification_summary, d.follow_up_notes, d.payload_json, d.delivered_at,
            s.agent_identifier, s.model_identifier
       FROM deliveries d
       LEFT JOIN agent_sessions s ON s.id = d.session_id AND s.deleted_at IS NULL
      WHERE d.mission_id = ? AND d.workspace_id = ? AND d.deleted_at IS NULL
      ORDER BY d.delivered_at DESC, d.id DESC
      LIMIT ?`,
    [mission.id, mission.workspace_id, limit]
  )) as DeliveryRow[];
  const resolutions = await loadResolutions(rows.map(row => row.id));
  const crossCloses = new Map(
    await Promise.all(
      rows.map(
        async row =>
          [row.id, await closedElsewhere(requireDatabaseClient(), row.id, row.mission_id)] as const
      )
    )
  );

  return {
    items: rows.map(row => {
      const report = deliveryReportFromPayload(row.payload_json, row.summary);
      return {
        id: row.id,
        missionId: row.mission_id,
        objectiveId: row.objective_id,
        sessionId: row.session_id,
        summary: row.summary,
        verificationSummary: row.verification_summary,
        followUpNotes: row.follow_up_notes,
        report,
        deliveredAt: row.delivered_at,
        agentIdentifier: row.agent_identifier,
        modelIdentifier: row.model_identifier,
        closedElsewhere: crossCloses.get(row.id) ?? [],
        deferredWorkItems: deferredWorkEntries(report).map(entry =>
          deferredWorkItemDto(entry, findResolution(resolutions, row.id, entry))
        )
      };
    }),
    total: asTotal(countRow?.total),
    limit
  };
}

interface FileChangeRow {
  id: string;
  mission_id: string;
  objective_id: string;
  file_path: string;
  source: string | null;
  hook_health: string | null;
  resource_key: string | null;
  observed_at: string | Date;
}

/**
 * Returns a mission's observed changed files newest-first as compact cumulative
 * path evidence (no per-file prose). Like the activity feed, the global SSE change
 * feed invalidates the client query so changes recorded by the agent or CLI in
 * another process stream into the panel without a manual refresh. Objective views
 * use the objective-scoped read, never a partition of this capped list.
 */
/**
 * REST `GET /api/missions/:id/file-changes?objectiveId=`: the server objective
 * read (ObjectiveFileChangesDto). Mission read authorization runs first; the
 * service then validates the objective against that mission before any SQL.
 */
export async function listObjectiveFileChangesForMission(
  missionRef: string,
  objectiveRef: string
): Promise<ObjectiveFileChangesDto> {
  const mission = await getMissionRow(missionRef);
  const ctx = await buildWebappServiceContextForWorkspace(mission.workspace_id);
  return listObjectiveFileChanges({ ctx, missionId: mission.id, objectiveId: objectiveRef });
}

export async function listMissionFileChanges(
  missionRef: string,
  limit = MISSION_EVIDENCE_LIST_LIMIT
): Promise<MissionFileChangesDto> {
  const mission = await getMissionRow(missionRef);
  const db = requireDatabaseClient();
  const countRow = (await db.get(
    `SELECT COUNT(*) AS total
       FROM changed_files
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [mission.id, mission.workspace_id]
  )) as { total: number | string | bigint } | undefined;
  const rows = (await db.all(
    `SELECT cf.id, cf.mission_id, cf.objective_id, cf.file_path, cf.source, cf.hook_health,
            cf.last_observed_at AS observed_at,
            COALESCE(pr_cf.resource_key, o.resource_key) AS resource_key
       FROM changed_files cf
       LEFT JOIN objectives o
         ON o.id = cf.objective_id AND o.deleted_at IS NULL
       LEFT JOIN project_resources pr_cf
         ON pr_cf.id = cf.resource_id AND pr_cf.deleted_at IS NULL
      WHERE cf.mission_id = ? AND cf.workspace_id = ?
        AND cf.deleted_at IS NULL
      ORDER BY cf.last_observed_at DESC, cf.id DESC
      LIMIT ?`,
    [mission.id, mission.workspace_id, limit]
  )) as FileChangeRow[];
  return {
    items: rows.map(row => ({
      id: row.id,
      missionId: row.mission_id,
      objectiveId: row.objective_id,
      resourceKey: row.resource_key?.trim() || null,
      filePath: row.file_path,
      source: row.source === 'declared_edit' || row.source === 'agent_declared' ? row.source : null,
      observedAt: row.observed_at instanceof Date ? row.observed_at.toISOString() : row.observed_at,
      hookHealth: row.hook_health
    })),
    total: asTotal(countRow?.total),
    limit
  };
}

interface ArtifactRow {
  id: string;
  workspace_id: string;
  project_id: string;
  mission_id: string;
  objective_id: string | null;
  session_id: string | null;
  delivery_id: string | null;
  type: string;
  label: string;
  content_text: string | null;
  content_json: string | null;
  external_url: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
}

function toArtifactDto(row: ArtifactRow): ArtifactDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    missionId: row.mission_id,
    objectiveId: row.objective_id,
    sessionId: row.session_id,
    deliveryId: row.delivery_id,
    type: row.type,
    label: row.label,
    contentText: row.content_text,
    contentJson: row.content_json ? (JSON.parse(row.content_json) as unknown) : null,
    externalUrl: row.external_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision
  };
}

export async function listArtifacts(missionRef: string, limit = 200): Promise<ArtifactDto[]> {
  const mission = await getMissionRow(missionRef, undefined, PERMISSIONS.ARTIFACT_READ);
  const rows = (await requireDatabaseClient().all(
    `SELECT id, workspace_id, project_id, mission_id, objective_id, session_id, delivery_id,
              type, label, content_text, content_json, external_url, created_at, updated_at, revision
         FROM artifacts
        WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    [mission.id, mission.workspace_id, limit]
  )) as ArtifactRow[];
  return rows.map(toArtifactDto);
}

type SharedContextRow = {
  id: string;
  mission_id: string;
  key: string;
  value_kind: string;
  value_text: string | null;
  value_json: string | null;
  updated_at: string;
  revision: number;
};

function toSharedContextEntryDto(row: SharedContextRow): SharedContextEntryDto {
  const valueKind = row.value_kind === 'json' ? 'json' : 'string';
  return {
    id: row.id,
    missionId: row.mission_id,
    key: row.key,
    value:
      valueKind === 'json' && row.value_json
        ? (JSON.parse(row.value_json) as unknown)
        : row.value_text,
    valueKind,
    tags: [],
    updatedAt: row.updated_at,
    revision: row.revision
  };
}

/** GET /api/missions/:id/context — durable shared mission memory. */
export async function listMissionSharedContext(
  missionRef: string,
  limit = 100
): Promise<SharedContextEntryDto[]> {
  const mission = await getMissionRow(missionRef, undefined, PERMISSIONS.MISSION_READ);
  const rows = (await requireDatabaseClient().all(
    `SELECT id, mission_id, key, value_kind, value_text, value_json, updated_at, revision
       FROM shared_context_entries
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, key ASC
      LIMIT ?`,
    [mission.id, mission.workspace_id, limit]
  )) as SharedContextRow[];
  return rows.map(toSharedContextEntryDto);
}

/** PUT /api/missions/:id/context — upsert one shared-context entry by key. */
export async function upsertMissionSharedContext(
  missionRef: string,
  body: UpsertSharedContextBody
): Promise<SharedContextEntryDto> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Shared context body must be an object');
  }

  const key = typeof body.key === 'string' ? body.key.trim() : '';
  if (!key) {
    throw new ApiError(400, 'Shared context key is required');
  }
  if (body.value === undefined) {
    throw new ApiError(400, 'Shared context value is required');
  }

  return requireDatabaseClient().transaction(async tx => {
    const mission = await getMissionRow(missionRef, tx, PERMISSIONS.MISSION_UPDATE);
    const ctx = await buildWebappServiceContextForWorkspace(
      mission.workspace_id,
      tx,
      getActorWorkspaceUserId()
    );
    const written = await writeSharedContext({
      ctx,
      missionId: mission.id,
      key,
      value: body.value
    });

    const row = (await tx.get(
      `SELECT id, mission_id, key, value_kind, value_text, value_json, updated_at, revision
         FROM shared_context_entries
        WHERE id = ? AND workspace_id = ?`,
      [written.id, mission.workspace_id]
    )) as SharedContextRow;

    return toSharedContextEntryDto(row);
  });
}

function normalizeExternalUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'Artifact externalUrl must be a string or null');
  }
  const externalUrl = value.trim() || null;
  if (!externalUrl) return null;
  try {
    const url = new URL(externalUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Unsupported protocol');
    }
  } catch {
    throw new ApiError(400, 'Artifact externalUrl must be an http(s) URL');
  }
  return externalUrl;
}

/** Create a mission artifact without a delivery (mid-turn / agent-published). */
export async function createArtifact(
  missionRef: string,
  body: CreateArtifactBody
): Promise<ArtifactDto> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Artifact create body must be an object');
  }

  const type = typeof body.type === 'string' ? body.type.trim() : '';
  if (!type) {
    throw new ApiError(400, 'Artifact type is required');
  }

  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label) {
    throw new ApiError(400, 'Artifact label is required');
  }

  let contentText: string | null = null;
  if (body.contentText !== undefined && body.contentText !== null) {
    if (typeof body.contentText !== 'string') {
      throw new ApiError(400, 'Artifact contentText must be a string or null');
    }
    contentText = body.contentText.trim() ? body.contentText : null;
  }
  const externalUrl = normalizeExternalUrl(body.externalUrl);
  if (!contentText && !externalUrl) {
    throw new ApiError(400, 'Provide contentText and/or externalUrl');
  }

  return requireDatabaseClient().transaction(async tx => {
    const mission = await getMissionRow(missionRef, tx, PERMISSIONS.ARTIFACT_CREATE);

    let objectiveId: string | null =
      typeof body.objectiveId === 'string' && body.objectiveId.trim()
        ? body.objectiveId.trim()
        : null;
    let sessionId: string | null =
      typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;

    const sessionKey =
      typeof body.sessionKey === 'string' && body.sessionKey.trim() ? body.sessionKey.trim() : null;
    if (sessionKey) {
      const session = (await tx.get(
        `SELECT id, mission_id, objective_id
           FROM agent_sessions
          WHERE workspace_id = ? AND session_key_hash = ? AND ended_at IS NULL AND deleted_at IS NULL
          ORDER BY started_at DESC LIMIT 1`,
        [mission.workspace_id, hashSessionKey(sessionKey)]
      )) as { id: string; mission_id: string; objective_id: string } | undefined;
      if (!session) {
        throw new ApiError(401, 'Invalid or ended session key');
      }
      if (session.mission_id !== mission.id) {
        throw new ApiError(400, 'Session key does not match mission');
      }
      sessionId = session.id;
      objectiveId = session.objective_id;
    } else if (objectiveId) {
      // Protocol/MCP callers pass the objective display id (`coo:756.k7xm`) far
      // more often than the UUID, so resolve the reference before matching.
      const resolvedRef = await resolveObjectiveIdForRest({ ref: objectiveId, db: tx });
      const objective = (await tx.get(
        `SELECT id FROM objectives
          WHERE id = ? AND mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [resolvedRef.id, mission.id, mission.workspace_id]
      )) as { id: string } | undefined;
      if (!objective) {
        throw new ApiError(404, 'Objective not found on mission');
      }
      objectiveId = objective.id;
    } else if (sessionId) {
      const session = (await tx.get(
        `SELECT id, objective_id FROM agent_sessions
          WHERE id = ? AND mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [sessionId, mission.id, mission.workspace_id]
      )) as { id: string; objective_id: string } | undefined;
      if (!session) {
        throw new ApiError(404, 'Session not found on mission');
      }
      if (!objectiveId) objectiveId = session.objective_id;
    }

    const now = nowIso();
    const ctx = await buildWebappServiceContextForWorkspace(
      mission.workspace_id,
      tx,
      getActorWorkspaceUserId()
    );
    let id: string;
    try {
      ({ id } = await insertArtifactRow({
        ctx,
        workspaceId: mission.workspace_id,
        projectId: mission.project_id,
        missionId: mission.id,
        objectiveId,
        sessionId,
        deliveryId: null,
        type,
        label,
        contentText,
        externalUrl,
        createdByWorkspaceUserId: getActorWorkspaceUserId(),
        now
      }));
    } catch (error) {
      if (error instanceof ServiceError) {
        throw new ApiError(error.status, error.message, undefined, error.code);
      }
      throw error;
    }

    const created = (await tx.get(
      `SELECT id, workspace_id, project_id, mission_id, objective_id, session_id, delivery_id,
              type, label, content_text, content_json, external_url, created_at, updated_at, revision
         FROM artifacts
        WHERE id = ? AND workspace_id = ?`,
      [id, mission.workspace_id]
    )) as ArtifactRow;

    await recordChange(
      {
        entityType: 'artifact',
        entityId: id,
        operation: 'insert',
        entityRevision: 1,
        workspaceId: mission.workspace_id,
        projectId: mission.project_id,
        missionId: mission.id,
        objectiveId,
        changedFields: ['type', 'label', 'content_text', 'external_url']
      },
      tx
    );
    return toArtifactDto(created);
  });
}

/** Update the human-facing presentation fields of an existing mission artifact. */
export async function updateArtifact(
  missionRef: string,
  artifactId: string,
  body: UpdateArtifactBody
): Promise<ArtifactDto> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Artifact update body must be an object');
  }

  return requireDatabaseClient().transaction(async tx => {
    const mission = await getMissionRow(missionRef, tx, PERMISSIONS.MISSION_UPDATE);
    const artifact = (await tx.get(
      `SELECT id, workspace_id, project_id, mission_id, objective_id, session_id, delivery_id,
              type, label, content_text, content_json, external_url, created_at, updated_at, revision
         FROM artifacts
        WHERE id = ? AND mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [artifactId, mission.id, mission.workspace_id]
    )) as ArtifactRow | undefined;
    if (!artifact) throw new ApiError(404, 'Artifact not found');
    if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
      throw new ApiError(400, 'Artifact expectedRevision must be a positive integer');
    }
    if (body.expectedRevision !== artifact.revision) {
      throw new ApiError(409, 'Artifact was updated by someone else; refresh and try again');
    }

    const fields: string[] = [];
    const params: unknown[] = [];
    const changedFields: string[] = [];
    let contentText = artifact.content_text;
    let externalUrl = artifact.external_url;

    if (body.label !== undefined) {
      if (typeof body.label !== 'string' || !body.label.trim()) {
        throw new ApiError(400, 'Artifact label cannot be empty');
      }
      fields.push('label = ?');
      params.push(body.label.trim());
      changedFields.push('label');
    }
    if (body.contentText !== undefined) {
      if (body.contentText !== null && typeof body.contentText !== 'string') {
        throw new ApiError(400, 'Artifact contentText must be a string or null');
      }
      contentText = body.contentText?.trim() ? body.contentText : null;
      fields.push('content_text = ?');
      params.push(contentText);
      changedFields.push('content_text');
    }
    if (body.externalUrl !== undefined) {
      if (body.externalUrl !== null && typeof body.externalUrl !== 'string') {
        throw new ApiError(400, 'Artifact externalUrl must be a string or null');
      }
      externalUrl = body.externalUrl?.trim() || null;
      if (externalUrl) {
        try {
          const url = new URL(externalUrl);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            throw new Error('Unsupported protocol');
          }
        } catch {
          throw new ApiError(400, 'Artifact externalUrl must be an http(s) URL');
        }
      }
      fields.push('external_url = ?');
      params.push(externalUrl);
      changedFields.push('external_url');
    }
    if (fields.length === 0) {
      throw new ApiError(400, 'Provide at least one editable artifact field');
    }
    if (!contentText && !artifact.content_json && !externalUrl) {
      throw new ApiError(400, 'An artifact must retain text, structured content, or a URL');
    }

    const updatedAt = nowIso();
    const revision = artifact.revision + 1;
    await tx.run(
      `UPDATE artifacts
          SET ${fields.join(', ')}, updated_at = ?, revision = ?
        WHERE id = ? AND workspace_id = ? AND revision = ?`,
      [...params, updatedAt, revision, artifact.id, mission.workspace_id, artifact.revision]
    );
    const updated = (await tx.get(
      `SELECT id, workspace_id, project_id, mission_id, objective_id, session_id, delivery_id,
              type, label, content_text, content_json, external_url, created_at, updated_at, revision
         FROM artifacts
        WHERE id = ? AND workspace_id = ?`,
      [artifact.id, mission.workspace_id]
    )) as ArtifactRow;

    await recordChange(
      {
        entityType: 'artifact',
        entityId: artifact.id,
        operation: 'update',
        entityRevision: revision,
        workspaceId: mission.workspace_id,
        projectId: mission.project_id,
        missionId: mission.id,
        objectiveId: artifact.objective_id,
        changedFields
      },
      tx
    );
    return toArtifactDto(updated);
  });
}

/**
 * Tombstone a mission artifact (`deleted_at`). Every artifact read already
 * excludes tombstoned rows, so the artifact leaves the mission's list, the
 * attach/load context and later edits; its delivery keeps its own record.
 */
export async function deleteArtifact(missionRef: string, artifactId: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const mission = await getMissionRow(missionRef, tx, PERMISSIONS.MISSION_UPDATE);
    const artifact = (await tx.get(
      `SELECT id, objective_id, revision
         FROM artifacts
        WHERE id = ? AND mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [artifactId, mission.id, mission.workspace_id]
    )) as { id: string; objective_id: string | null; revision: number } | undefined;
    if (!artifact) throw new ApiError(404, 'Artifact not found');

    const now = nowIso();
    const revision = artifact.revision + 1;
    await tx.run(
      `UPDATE artifacts
          SET deleted_at = ?, updated_at = ?, revision = ?
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [now, now, revision, artifact.id, mission.workspace_id]
    );

    await recordChange(
      {
        entityType: 'artifact',
        entityId: artifact.id,
        operation: 'delete',
        entityRevision: revision,
        workspaceId: mission.workspace_id,
        projectId: mission.project_id,
        missionId: mission.id,
        objectiveId: artifact.objective_id,
        changedFields: ['deleted_at']
      },
      tx
    );
  });
}

type CreateMissionResult = {
  missionId: string;
  objectiveIds: string[];
  instruction: string;
  shouldGenerateMissionTitle: boolean;
};

async function createMissionTx(
  body: CreateMissionBody,
  client: DatabaseClient = requireDatabaseClient(),
  alreadyInTransaction = false
): Promise<CreateMissionResult> {
  const execute = async (tx: DatabaseClient): Promise<CreateMissionResult> => {
    const objectiveInputs =
      body.objectives && body.objectives.length > 0
        ? body.objectives
        : body.firstObjective
          ? [{ instructions: body.firstObjective }]
          : [];
    const instruction = (objectiveInputs[0]?.instructions ?? body.title ?? '').trim();
    if (!instruction) {
      throw new ApiError(400, 'Describe the work to be done (title or first objective)');
    }

    const explicitTitle = (body.title ?? '').trim();

    // Resolve the target project's own workspace (coo:135) — a mission created
    // on a secondary-workspace project must not be validated/stamped against the
    // request's active workspace, mirroring `requireProjectPermission`.
    const { workspaceId, workspaceUserId } = await requireProjectPermission({
      projectId: body.projectId,
      permission: PERMISSIONS.MISSION_CREATE,
      db: tx
    });

    // REST-specific request validation stays here, ahead of the shared create,
    // so the API keeps answering 400 for malformed input rather than surfacing a
    // service-layer error shape.
    const priority = body.priority ?? 'normal';
    if (!['low', 'normal', 'high', 'urgent'].includes(priority)) {
      throw new ApiError(400, 'Invalid priority');
    }
    if (
      body.dueDatetime !== undefined &&
      body.dueDatetime !== null &&
      Number.isNaN(Date.parse(body.dueDatetime))
    ) {
      throw new ApiError(400, 'dueDatetime must be a valid ISO-8601 datetime or null');
    }

    // Per-objective launch selection is free-form connector/model text, so the
    // only REST-side rule is the shape; the service layer owns the semantic
    // "a model needs an agent" rejection.
    for (const [index, item] of objectiveInputs.entries()) {
      for (const key of ['agent', 'model', 'reasoningEffort', 'summary'] as const) {
        const value = item[key];
        if (value !== undefined && value !== null && typeof value !== 'string') {
          throw new ApiError(400, `objectives[${index}].${key} must be a string or null`);
        }
      }
    }

    // The board can create a mission straight into a chosen column; validating
    // the id here keeps a project-scoped error and lets
    // the shared create take an already-checked status.
    if (body.statusId) await getProjectStatus(tx, body.projectId, body.statusId);

    // Automation-created work is unassigned unless the caller names a member.
    const assignedWorkspaceUserId =
      body.assignedWorkspaceUserId === undefined
        ? getActiveTokenProjectIds() === null
          ? workspaceUserId
          : null
        : await resolveAssignedWorkspaceUserId(tx, workspaceId, body.assignedWorkspaceUserId);

    const ctx = await buildWebappServiceContextForWorkspace(workspaceId, tx, workspaceUserId);
    const created = await createMissionWithObjectives({
      ctx,
      projectId: body.projectId,
      objectives: objectiveInputs.map(item => ({
        instructions: item.instructions,
        ...(item.title !== undefined ? { title: item.title } : {}),
        ...(item.summary !== undefined ? { summary: item.summary } : {}),
        autoAdvance: item.autoAdvance ?? false,
        ...(item.agent !== undefined ? { agent: item.agent } : {}),
        ...(item.model !== undefined ? { model: item.model } : {}),
        ...(item.reasoningEffort !== undefined ? { reasoningEffort: item.reasoningEffort } : {}),
        ...(item.resourceKey !== undefined ? { resourceKey: item.resourceKey } : {})
      })),
      title: explicitTitle || initialTitleFromInstruction(instruction),
      ...(body.statusId ? { statusId: body.statusId } : {}),
      priority,
      dueDatetime: body.dueDatetime ?? null,
      assignedWorkspaceUserId,
      ...(body.tagIds !== undefined ? { tagIds: body.tagIds } : {})
    });

    return {
      missionId: created.mission.id,
      objectiveIds: created.objectives.map(objective => objective.id),
      instruction,
      shouldGenerateMissionTitle: !explicitTitle
    };
  };
  return alreadyInTransaction ? execute(client) : client.transaction(execute);
}

/**
 * Replace a mission's tag assignments. De-duplicates the input and validates that
 * every tag belongs to the mission's project (and is not soft-deleted) so a mission
 * can never carry a foreign-project tag. Unknown or cross-project tag ids raise a 400.
 */
async function syncMissionTags(
  db: DatabaseClient,
  {
    workspaceId,
    projectId,
    missionId,
    tagIds,
    now
  }: {
    workspaceId: string;
    projectId: string;
    missionId: string;
    tagIds: string[];
    now: string;
  }
): Promise<void> {
  const unique = [...new Set(tagIds.map(value => value.trim()).filter(Boolean))];

  for (const tagId of unique) {
    const tag = (await db.get(
      `SELECT id FROM project_tags
       WHERE id = ? AND project_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [tagId, projectId, workspaceId]
    )) as { id: string } | undefined;
    if (!tag) throw new ApiError(400, 'Tag does not belong to this project');
  }

  if (unique.length === 0) {
    await db.run(`DELETE FROM mission_tags WHERE mission_id = ?`, [missionId]);
    return;
  }

  const placeholders = unique.map(() => '?').join(', ');
  await db.run(
    `DELETE FROM mission_tags WHERE mission_id = ? AND tag_id NOT IN (${placeholders})`,
    [missionId, ...unique]
  );

  for (const tagId of unique) {
    // Portable upsert-ignore: works on both modern SQLite and PostgreSQL.
    await db.run(
      `INSERT INTO mission_tags (mission_id, tag_id, created_at) VALUES (?, ?, ?)
         ON CONFLICT DO NOTHING`,
      [missionId, tagId, now]
    );
  }
}

/**
 * Assign tag definitions to a mission that has none yet. Intended to run inside
 * the create transaction; delegates to the shared service helper that mission
 * creation itself uses, so the "tag must belong to this project" rule has one
 * implementation on the create path.
 */
async function assignMissionTags(
  db: DatabaseClient,
  {
    workspaceId,
    missionId,
    projectId,
    tagIds,
    now
  }: {
    workspaceId: string;
    missionId: string;
    projectId: string;
    tagIds: string[] | undefined;
    now: string;
  }
): Promise<void> {
  if (!tagIds || tagIds.length === 0) return;
  const ctx = await buildWebappServiceContextForWorkspace(workspaceId, db);
  await assignMissionTagsOnCreate({ ctx, missionId, projectId, tagIds, now });
}

export async function createMission(body: CreateMissionBody): Promise<MissionDetailDto> {
  const { missionId, instruction, shouldGenerateMissionTitle } = await createMissionTx(body);
  const detail = await getMissionDetail(missionId);

  if (shouldGenerateMissionTitle) {
    scheduleMissionTitleGeneration({
      missionId: detail.id,
      projectId: detail.projectId,
      instructionText: instruction
    });
  }

  // Objective titles and summaries are durable brief jobs enqueued with each
  // objective (ADR 0058); an authored objective title is never requested.
  return detail;
}

type InboxItemRow = {
  id: string;
  title: string;
  objectives_json: string;
  due_datetime: string | null;
  priority: InboxItemDto['priority'];
  attachment_count: number;
  created_at: string;
  updated_at: string;
};

const INBOX_ITEM_COLUMNS = `id, title, objectives_json, due_datetime, priority,
  (SELECT COUNT(*) FROM attachments a
    WHERE a.inbox_item_id = inbox_items.id AND a.deleted_at IS NULL) AS attachment_count,
  created_at, updated_at`;

function validateInboxBody(body: {
  title?: unknown;
  objectives?: unknown;
  dueDatetime?: unknown;
  priority?: unknown;
}): {
  title: string;
  objectives: string[];
  dueDatetime: string | null;
  priority: InboxItemDto['priority'];
} {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) throw new ApiError(400, 'Inbox title is required');
  if (!Array.isArray(body.objectives) || body.objectives.length !== 1) {
    throw new ApiError(400, 'Inbox objectives must contain exactly one item');
  }
  const objectives = body.objectives.map(item => (typeof item === 'string' ? item.trim() : ''));
  if (!objectives[0]) throw new ApiError(400, 'Inbox objective is required');
  const dueDatetime =
    body.dueDatetime === undefined || body.dueDatetime === null ? null : body.dueDatetime;
  if (
    dueDatetime !== null &&
    (typeof dueDatetime !== 'string' || Number.isNaN(Date.parse(dueDatetime)))
  ) {
    throw new ApiError(400, 'dueDatetime must be a valid ISO-8601 datetime or null');
  }
  const priority = body.priority === undefined || body.priority === null ? null : body.priority;
  if (priority !== null && !['low', 'normal', 'high', 'urgent'].includes(String(priority))) {
    throw new ApiError(400, 'Invalid priority');
  }
  return { title, objectives, dueDatetime, priority: priority as InboxItemDto['priority'] };
}

function toInboxItemDto(row: InboxItemRow): InboxItemDto {
  let objectives: string[];
  try {
    objectives = JSON.parse(row.objectives_json) as string[];
  } catch {
    throw new ApiError(500, 'Stored inbox item is invalid');
  }
  return {
    id: row.id,
    title: row.title,
    objectives,
    dueDatetime: row.due_datetime,
    priority: row.priority,
    attachmentCount: Number(row.attachment_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function activeInboxProfileId(db: DatabaseClient): Promise<string> {
  const profileId = await resolveActiveProfileId(db);
  if (!profileId) throw new ApiError(401, 'Authentication required');
  return profileId;
}

async function ownedInboxRow(
  db: DatabaseClient,
  profileId: string,
  id: string
): Promise<InboxItemRow> {
  const row = await db.get<InboxItemRow>(
    `SELECT ${INBOX_ITEM_COLUMNS}
       FROM inbox_items WHERE id = ? AND profile_id = ?`,
    [id, profileId]
  );
  if (!row) throw new ApiError(404, 'Inbox item not found');
  return row;
}

export async function listInboxItems(): Promise<InboxItemDto[]> {
  const db = requireDatabaseClient();
  const profileId = await activeInboxProfileId(db);
  const rows = await db.all<InboxItemRow>(
    `SELECT ${INBOX_ITEM_COLUMNS}
       FROM inbox_items WHERE profile_id = ? ORDER BY created_at DESC`,
    [profileId]
  );
  return rows.map(toInboxItemDto);
}

export async function getInboxItem(id: string): Promise<InboxItemDto> {
  const db = requireDatabaseClient();
  return toInboxItemDto(await ownedInboxRow(db, await activeInboxProfileId(db), id));
}

export async function createInboxItem(body: CreateInboxItemBody): Promise<InboxItemDto> {
  const db = requireDatabaseClient();
  const profileId = await activeInboxProfileId(db);
  const input = validateInboxBody(body);
  const now = nowIso();
  const row: InboxItemRow = {
    id: newId(),
    title: input.title,
    objectives_json: JSON.stringify(input.objectives),
    due_datetime: input.dueDatetime,
    priority: input.priority,
    attachment_count: 0,
    created_at: now,
    updated_at: now
  };
  await db.run(
    `INSERT INTO inbox_items (id, profile_id, title, objectives_json, due_datetime, priority, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, profileId, row.title, row.objectives_json, row.due_datetime, row.priority, now, now]
  );
  return toInboxItemDto(row);
}

export async function updateInboxItem(
  id: string,
  body: UpdateInboxItemBody
): Promise<InboxItemDto> {
  const db = requireDatabaseClient();
  const profileId = await activeInboxProfileId(db);
  const existing = await ownedInboxRow(db, profileId, id);
  const input = validateInboxBody({
    title: body.title ?? existing.title,
    objectives: body.objectives ?? JSON.parse(existing.objectives_json),
    dueDatetime: body.dueDatetime === undefined ? existing.due_datetime : body.dueDatetime,
    priority: body.priority === undefined ? existing.priority : body.priority
  });
  const now = nowIso();
  await db.run(
    `UPDATE inbox_items SET title = ?, objectives_json = ?, due_datetime = ?, priority = ?, updated_at = ?
      WHERE id = ? AND profile_id = ?`,
    [
      input.title,
      JSON.stringify(input.objectives),
      input.dueDatetime,
      input.priority,
      now,
      id,
      profileId
    ]
  );
  return {
    id,
    title: input.title,
    objectives: input.objectives,
    dueDatetime: input.dueDatetime,
    priority: input.priority,
    attachmentCount: Number(existing.attachment_count),
    createdAt: existing.created_at,
    updatedAt: now
  };
}

export async function deleteInboxItem(id: string): Promise<void> {
  const db = requireDatabaseClient();
  const profileId = await activeInboxProfileId(db);
  const cleanup = await db.transaction(async tx => {
    await ownedInboxRow(tx, profileId, id);
    const objects = await tombstoneInboxItemAttachmentsTx(tx, { inboxItemId: id });
    await tx.run(`DELETE FROM inbox_items WHERE id = ? AND profile_id = ?`, [id, profileId]);
    return objects;
  });
  await removeStoredObjects(cleanup);
}

export async function promoteInboxItem(id: string, projectId: string): Promise<MissionDetailDto> {
  const db = requireDatabaseClient();
  const profileId = await activeInboxProfileId(db);
  await ownedInboxRow(db, profileId, id);
  // Attachment bytes stored in another workspace are copied into the
  // destination workspace's bucket before the transaction; the row re-point
  // below is atomic with mission creation and the capture's consumption.
  const { workspaceId } = await requireProjectPermission({
    projectId,
    permission: PERMISSIONS.MISSION_CREATE,
    db
  });
  const copies = await copyInboxAttachmentsToWorkspace(id, workspaceId);
  const missionId = await db
    .transaction(async tx => {
      const item = await ownedInboxRow(tx, profileId, id);
      const objectives = JSON.parse(item.objectives_json) as string[];
      const created = await createMissionTx(
        {
          projectId,
          title: item.title,
          objectives: objectives.map(instructions => ({ instructions })),
          dueDatetime: item.due_datetime,
          ...(item.priority ? { priority: item.priority } : {})
        },
        tx,
        true
      );
      await repointInboxAttachmentsTx(tx, {
        inboxItemId: id,
        workspaceId,
        projectId,
        missionId: created.missionId,
        objectiveId: created.objectiveIds[0],
        copies
      });
      await tx.run(`DELETE FROM inbox_items WHERE id = ? AND profile_id = ?`, [id, profileId]);
      return created.missionId;
    })
    .catch(async (error: unknown) => {
      await removeStoredObjects(copies.map(copy => copy.target));
      throw error;
    });
  await removeStoredObjects(copies.map(copy => copy.source));
  return getMissionDetail(missionId);
}

/**
 * Manually (re)generates a mission's title via the Automations Layer
 * summarizer, using the same instruction-text source as creation-time
 * generation (the earliest-position objective with non-empty instructions).
 * Persists the result and returns the refreshed mission detail.
 */
export async function generateMissionTitle(missionRef: string): Promise<MissionDetailDto> {
  // Regenerating rewrites the title, so it needs the mission write action.
  const scope = await requireMissionPermission({
    missionRef,
    permission: PERMISSIONS.MISSION_UPDATE
  });
  const detail = await getMissionDetail(scope.missionId);
  const instructionText = detail.objectives
    .find(objective => objective.instructionText.trim().length > 0)
    ?.instructionText.trim();
  if (!instructionText) {
    throw new ApiError(400, 'Add an objective before generating a title.');
  }

  const title = await generateMissionTitleNow({
    missionId: detail.id,
    projectId: detail.projectId,
    instructionText
  });
  if (!title) {
    throw new ApiError(502, 'Failed to generate a title.');
  }

  return getMissionDetail(scope.missionId);
}

/**
 * Validate a mission assignee. Returns the `workspace_users.id` when it names an
 * active member of the current workspace, or `null` to unassign. Throws 400 for
 * an unknown member so callers cannot point a mission at a foreign workspace.
 */
async function resolveAssignedWorkspaceUserId(
  db: DatabaseClient,
  workspaceId: string,
  value: string | null | undefined
): Promise<string | null> {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const member = (await db.get(
    `SELECT id FROM workspace_users
        WHERE id = ? AND workspace_id = ? AND status = 'active' AND deleted_at IS NULL`,
    [trimmed, workspaceId]
  )) as { id: string } | undefined;
  if (!member) throw new ApiError(400, 'Assignee is not a member of this workspace');
  return member.id;
}

async function patchMissionFieldsTx(missionRef: string, body: UpdateMissionBody): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const existing = await getMissionRow(missionRef, tx, PERMISSIONS.MISSION_UPDATE);
    // `missionRef` may be a display id (`coo:955`). Everything below writes rows
    // and change-feed entries keyed on the mission's UUID, so work from the
    // resolved row rather than the caller's reference (coo:957).
    const id = existing.id;

    const fields: string[] = [];
    const setParams: unknown[] = [];
    const changed: string[] = [];

    if (body.title !== undefined) {
      const title = body.title.trim();
      if (!title) throw new ApiError(400, 'Mission title cannot be empty');
      fields.push('title = ?');
      setParams.push(title);
      changed.push('title');
    }
    if (body.priority !== undefined) {
      if (body.priority !== null && !['low', 'normal', 'high', 'urgent'].includes(body.priority)) {
        throw new ApiError(400, 'Invalid priority');
      }
      fields.push('priority = ?');
      setParams.push(body.priority);
      changed.push('priority');
    }
    if (body.assignedWorkspaceUserId !== undefined) {
      fields.push('assigned_workspace_user_id = ?');
      setParams.push(
        await resolveAssignedWorkspaceUserId(
          tx,
          existing.workspace_id,
          body.assignedWorkspaceUserId
        )
      );
      changed.push('assigned_workspace_user_id');
    }
    let scheduleTriggerStatusType: StatusType | null = null;
    let returnedToExecute = false;
    if (body.statusId !== undefined) {
      const statusRow = await getProjectStatus(tx, existing.project_id, body.statusId);
      fields.push('status_id = ?', 'status_type = ?');
      setParams.push(statusRow.id, statusRow.type);
      changed.push('status_id', 'status_type');
      if (statusRow.id !== existing.status_id) {
        fields.push('board_position = ?');
        setParams.push(await topBoardPosition(tx, existing.project_id, statusRow.id, id));
        changed.push('board_position');
        // Entering a different status stamps the entry time; a no-op re-save of the
        // same status keeps it (contract/data/README.md, missions.status_entered_at).
        fields.push('status_entered_at = ?');
        setParams.push(nowIso());
        changed.push('status_entered_at');
        // Only an actual transition into this status should spawn a scheduled
        // duplicate — re-saving the same status (e.g. a no-op PATCH) must not.
        scheduleTriggerStatusType = statusRow.type as StatusType;
        if (statusRow.type === 'execute' && existing.status_type !== 'execute') {
          returnedToExecute = true;
        }
      }
    }
    if (body.notes !== undefined) {
      fields.push('notes_text = ?');
      setParams.push(body.notes?.trim() || null);
      changed.push('notes_text');
    }
    if (body.branchOverride !== undefined) {
      const override = body.branchOverride?.trim() || null;
      fields.push('branch_override = ?');
      setParams.push(override);
      changed.push('branch_override');
    }
    if (body.worktreePreference !== undefined) {
      const preference = body.worktreePreference;
      if (preference !== null && preference !== 'worktree' && preference !== 'branch') {
        throw new ApiError(400, "worktreePreference must be 'worktree', 'branch', or null");
      }
      fields.push('worktree_preference = ?');
      setParams.push(preference);
      changed.push('worktree_preference');
    }
    if (body.allowParallelObjectives !== undefined) {
      if (typeof body.allowParallelObjectives !== 'boolean') {
        throw new ApiError(400, 'allowParallelObjectives must be a boolean');
      }
      fields.push('allow_parallel_objectives = ?');
      setParams.push(bindBool(DATABASE_DIALECT, body.allowParallelObjectives));
      changed.push('allow_parallel_objectives');
    }
    if (body.resetActiveBranch === true) {
      if (!existing.active_branch?.trim()) {
        throw new ApiError(400, 'Mission has no prepared branch to reset.');
      }
      fields.push('active_branch = ?');
      setParams.push(null);
      changed.push('active_branch');
      await tx.run(
        `DELETE FROM mission_branch_observations
          WHERE workspace_id = ? AND mission_id = ?`,
        [existing.workspace_id, id]
      );
    }
    if (body.dueDatetime !== undefined) {
      if (body.dueDatetime !== null && Number.isNaN(Date.parse(body.dueDatetime))) {
        throw new ApiError(400, 'dueDatetime must be a valid ISO-8601 datetime or null');
      }
      fields.push('due_datetime = ?');
      setParams.push(body.dueDatetime);
      changed.push('due_datetime');
    }

    const now = nowIso();
    if (returnedToExecute) {
      fields.push('returned_to_execute_at = ?');
      setParams.push(now);
      changed.push('returned_to_execute_at');
    }
    const tagsChanged = body.tagIds !== undefined;
    if (tagsChanged) {
      await syncMissionTags(tx, {
        workspaceId: existing.workspace_id,
        missionId: id,
        projectId: existing.project_id,
        tagIds: body.tagIds ?? [],
        now
      });
      changed.push('tags');
    }

    if (fields.length === 0 && !tagsChanged) return;

    const revision = existing.revision + 1;
    if (fields.length > 0) {
      await tx.run(
        `UPDATE missions SET ${fields.join(', ')}, updated_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
        [...setParams, now, revision, id, existing.workspace_id]
      );
    } else {
      await tx.run(
        `UPDATE missions SET updated_at = ?, revision = ? WHERE id = ? AND workspace_id = ?`,
        [now, revision, id, existing.workspace_id]
      );
    }

    await recordChange(
      {
        entityType: 'mission',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        projectId: existing.project_id,
        missionId: id,
        changedFields: changed,
        workspaceId: existing.workspace_id
      },
      tx
    );

    // Turning parallel objectives on releases every sibling this mission was
    // holding across all queues; turning it off may require new waits. Either
    // way the dispatcher's picture of this mission just changed.
    if (changed.includes('allow_parallel_objectives')) {
      await enqueueRunQueueDispatch(tx, existing.project_id, existing.workspace_id);
    }

    if (scheduleTriggerStatusType) {
      await createScheduledDuplicateIfNeeded(tx, existing, scheduleTriggerStatusType);
    }

    // Closing the mission is the end of the story the assignee has been tracking,
    // so it earns its own category rather than another awaiting-review ping.
    if (scheduleTriggerStatusType === 'complete' && existing.status_type !== 'complete') {
      await emitNotification({
        db: tx,
        workspaceId: existing.workspace_id,
        missionId: id,
        type: 'mission_complete',
        now
      });
    }
    if (returnedToExecute) {
      await emitNotification({
        db: tx,
        workspaceId: existing.workspace_id,
        missionId: id,
        type: 'returned_to_execute',
        now
      });
    }
  });
}

/**
 * Run Queues belong to their project, so a mission's queue state cannot follow
 * it to another project. Called first in the move transaction:
 *
 * - a live entry (any state) refuses the move with 409
 *   `mission_has_queued_objectives`; the caller removes the objectives from
 *   their queues first, so queued intent is never dropped silently;
 * - the mission's finished (soft-deleted) entries are purged — they reference
 *   a source-project queue and would otherwise violate
 *   `run_queue_entries (project_id, mission_id)` on PostgreSQL;
 * - a live mission queue in the source project is retired when empty, or
 *   unlinked from the mission when it still holds other missions' entries, so
 *   the target project can create the mission's queue lazily.
 *
 * SQLite runs the move with `foreign_keys` off, so these rules are what keep
 * both adapters identical.
 */
async function detachMissionRunQueuesForProjectMove(
  tx: DatabaseClient,
  { missionId, workspaceId }: { missionId: string; workspaceId: string }
): Promise<void> {
  // Serializes with enqueue/removal, which lock the same mission row.
  await lockMissionObjectiveQueue(tx, missionId);
  const queued = await tx.get<{ id: string }>(
    `SELECT id FROM run_queue_entries
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL LIMIT 1`,
    [missionId, workspaceId]
  );
  if (queued) {
    throw new ApiError(
      409,
      "Remove this mission's objectives from their Run Queues before moving it to another project",
      undefined,
      'mission_has_queued_objectives'
    );
  }
  await tx.run(
    `DELETE FROM run_queue_entries
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NOT NULL`,
    [missionId, workspaceId]
  );
  const missionQueues = await tx.all<{ id: string }>(
    `SELECT id FROM run_queues
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL ORDER BY id`,
    [missionId, workspaceId]
  );
  for (const queue of missionQueues) {
    if (await retireRunQueueIfEmpty(tx, queue.id)) continue;
    await tx.run(
      `UPDATE run_queues SET mission_id = NULL, updated_at = ?, revision = revision + 1
        WHERE id = ?`,
      [nowIso(), queue.id]
    );
  }
}

async function moveMissionProjectTx({
  body,
  existing,
  targetProjectId,
  statusRow
}: {
  body: UpdateMissionBody;
  existing: MissionRow;
  targetProjectId: string;
  statusRow: ProjectStatusRow;
}): Promise<void> {
  // The caller may have been handed a display id (`coo:955`); every write below
  // is keyed on the mission's UUID, so take it from the resolved row (coo:957).
  const id = existing.id;
  await requireDatabaseClient().transaction(async tx => {
    // On PostgreSQL the composite mission/objective FKs are deferred for the unit
    // of work instead of toggling a connection pragma (the SQLite path disables
    // `foreign_keys` around this transaction in `updateMission`).
    if (tx.dialect === 'postgres') {
      await tx.exec('SET CONSTRAINTS ALL DEFERRED');
    }
    await detachMissionRunQueuesForProjectMove(tx, {
      missionId: id,
      workspaceId: existing.workspace_id
    });

    const fields = ['project_id = ?', 'status_id = ?', 'status_type = ?', 'board_position = ?'];
    const setParams: unknown[] = [
      targetProjectId,
      statusRow.id,
      statusRow.type,
      await topBoardPosition(tx, targetProjectId, statusRow.id, id)
    ];
    const changed = ['project_id', 'status_id', 'status_type', 'board_position'];
    if (statusRow.id !== existing.status_id) {
      // Statuses belong to one project, so a move always enters a new status.
      fields.push('status_entered_at = ?');
      setParams.push(nowIso());
      changed.push('status_entered_at');
    }

    if (body.title !== undefined) {
      const title = body.title.trim();
      if (!title) throw new ApiError(400, 'Mission title cannot be empty');
      fields.push('title = ?');
      setParams.push(title);
      changed.push('title');
    }
    if (body.priority !== undefined) {
      if (body.priority !== null && !['low', 'normal', 'high', 'urgent'].includes(body.priority)) {
        throw new ApiError(400, 'Invalid priority');
      }
      fields.push('priority = ?');
      setParams.push(body.priority);
      changed.push('priority');
    }
    if (body.assignedWorkspaceUserId !== undefined) {
      fields.push('assigned_workspace_user_id = ?');
      setParams.push(
        await resolveAssignedWorkspaceUserId(
          tx,
          existing.workspace_id,
          body.assignedWorkspaceUserId
        )
      );
      changed.push('assigned_workspace_user_id');
    }
    if (body.notes !== undefined) {
      fields.push('notes_text = ?');
      setParams.push(body.notes?.trim() || null);
      changed.push('notes_text');
    }

    const now = nowIso();
    const returnedToExecute = statusRow.type === 'execute' && existing.status_type !== 'execute';
    if (returnedToExecute) {
      fields.push('returned_to_execute_at = ?');
      setParams.push(now);
      changed.push('returned_to_execute_at');
    }
    const revision = existing.revision + 1;
    await cascadeMissionProjectId(tx, {
      workspaceId: existing.workspace_id,
      missionId: id,
      newProjectId: targetProjectId,
      now
    });
    await repointMissionItemsProject(tx, {
      missionId: id,
      workspaceId: existing.workspace_id,
      projectId: targetProjectId,
      attribution: await restChangeAttribution(existing.workspace_id, tx),
      now
    });
    await tx.run(
      `UPDATE missions SET ${fields.join(', ')}, updated_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
      [...setParams, now, revision, id, existing.workspace_id]
    );

    await recordChange(
      {
        entityType: 'mission',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        projectId: targetProjectId,
        missionId: id,
        changedFields: changed,
        workspaceId: existing.workspace_id
      },
      tx
    );
    if (returnedToExecute) {
      await emitNotification({
        db: tx,
        workspaceId: existing.workspace_id,
        missionId: id,
        type: 'returned_to_execute',
        now
      });
    }
  });
}

/** PATCH /api/missions/:id — field updates and cross-project moves. */
export async function updateMission(
  missionRef: string,
  body: UpdateMissionBody
): Promise<MissionDetailDto> {
  const client = requireDatabaseClient();
  const existing = await getMissionRow(missionRef, undefined, PERMISSIONS.MISSION_UPDATE);
  if (body.projectId !== undefined && body.projectId !== existing.project_id) {
    // A cross-project move must stay within the mission's own workspace — the
    // mission's display_id and workspace-scoped statuses/sequence are tied to
    // that workspace, not the request's active one (coo:135).
    const targetProject = (await client.get(
      `SELECT id FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [body.projectId, existing.workspace_id]
    )) as { id: string } | undefined;
    if (!targetProject) throw new ApiError(404, 'Project not found');

    const sourceStatus = await getProjectStatus(client, existing.project_id, existing.status_id);
    let statusRow: ProjectStatusRow | undefined;
    if (body.statusId) {
      statusRow = await getProjectStatus(client, targetProject.id, body.statusId);
    } else {
      statusRow = (await client.get(
        `SELECT * FROM project_statuses WHERE project_id = ? AND key = ? AND deleted_at IS NULL`,
        [targetProject.id, sourceStatus.key]
      )) as ProjectStatusRow | undefined;
      if (!statusRow) {
        statusRow = (await client.get(
          `SELECT * FROM project_statuses
            WHERE project_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL`,
          [targetProject.id, sourceStatus.name]
        )) as ProjectStatusRow | undefined;
      }
      if (!statusRow) {
        statusRow = (await client.get(
          `SELECT * FROM project_statuses
            WHERE project_id = ? AND is_default = ? AND deleted_at IS NULL LIMIT 1`,
          [targetProject.id, bindBool(client.dialect, true)]
        )) as ProjectStatusRow | undefined;
      }
    }
    if (!statusRow) throw new ApiError(409, 'Project has no default status');

    // Composite mission/objective FKs require briefly disabling enforcement; SQLite
    // will not allow toggling the pragma inside an open transaction, so it is done
    // around the transaction here (Postgres defers the constraints inside the tx).
    if (client.dialect === 'sqlite') await client.exec('PRAGMA foreign_keys = OFF');
    try {
      await moveMissionProjectTx({
        body,
        existing,
        targetProjectId: body.projectId,
        statusRow
      });
    } finally {
      if (client.dialect === 'sqlite') await client.exec('PRAGMA foreign_keys = ON');
    }
    return getMissionDetail(existing.id);
  }

  await patchMissionFieldsTx(existing.id, body);
  return getMissionDetail(existing.id);
}

export async function deleteMissions(
  missionRefs: string[]
): Promise<{ deletedMissionIds: string[] }> {
  if (missionRefs.length === 0) throw new ApiError(400, 'At least one mission is required');

  return requireDatabaseClient().transaction(async tx => {
    const missions: MissionRow[] = [];
    for (const missionRef of missionRefs) {
      missions.push(await getMissionRow(missionRef, tx, PERMISSIONS.MISSION_DELETE));
    }
    if (new Set(missions.map(mission => mission.id)).size !== missions.length) {
      throw new ApiError(400, 'missionIds contains duplicate missions');
    }

    const now = nowIso();
    for (const existing of missions) {
      const revision = existing.revision + 1;
      // Soft-delete the mission and its objectives so referential integrity holds.
      await tx.run(
        `UPDATE objectives SET deleted_at = ?, revision = revision + 1
         WHERE mission_id = ? AND deleted_at IS NULL`,
        [now, existing.id]
      );
      await tx.run(
        `UPDATE missions SET deleted_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
        [now, revision, existing.id, existing.workspace_id]
      );
      await tx.run(
        `DELETE FROM outbox_messages WHERE workspace_id = ? AND topic = ?
         AND ${claudeWakeOrchestrationSql(tx.dialect)} IN (SELECT id FROM orchestrations WHERE mission_id = ?)`,
        [existing.workspace_id, CLAUDE_WAKE_TOPIC, existing.id]
      );
      await tx.run('DELETE FROM orchestrations WHERE mission_id = ?', [existing.id]);

      await recordChange(
        {
          entityType: 'mission',
          entityId: existing.id,
          operation: 'delete',
          entityRevision: revision,
          projectId: existing.project_id,
          missionId: existing.id,
          workspaceId: existing.workspace_id
        },
        tx
      );
    }

    return { deletedMissionIds: missions.map(mission => mission.id) };
  });
}

export async function deleteMission(id: string): Promise<void> {
  await deleteMissions([id]);
}

export async function deleteObjectives(
  objectiveRefs: string[]
): Promise<{ deletedObjectiveIds: string[] }> {
  if (objectiveRefs.length === 0) throw new ApiError(400, 'At least one objective is required');

  return requireDatabaseClient().transaction(async tx => {
    const objectives: Array<{
      existing: ObjectiveRow;
      workspaceId: string;
      workspaceUserId: string;
    }> = [];
    for (const objectiveRef of objectiveRefs) {
      const { workspaceId, workspaceUserId, objectiveId } = await requireObjectivePermission({
        objectiveId: objectiveRef,
        permission: PERMISSIONS.OBJECTIVE_UPDATE,
        db: tx
      });
      const existing = (await tx.get(
        `SELECT o.*, m.display_id AS mission_display_id
           FROM objectives o
           JOIN missions m ON m.id = o.mission_id
          WHERE o.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL`,
        [objectiveId, workspaceId]
      )) as ObjectiveRow | undefined;
      if (!existing) throw new ApiError(404, 'Objective not found');
      objectives.push({ existing, workspaceId, workspaceUserId });
    }
    if (new Set(objectives.map(({ existing }) => existing.id)).size !== objectives.length) {
      throw new ApiError(400, 'objectiveIds contains duplicate objectives');
    }

    // Deleting changes the mission's queued set; serialize with reorder.
    for (const missionId of [
      ...new Set(objectives.map(({ existing }) => existing.mission_id))
    ].sort()) {
      await lockMissionObjectiveQueue(tx, missionId);
    }
    const now = nowIso();
    for (const { existing, workspaceId, workspaceUserId } of objectives) {
      const revision = existing.revision + 1;
      await tx.run(
        `UPDATE objectives SET deleted_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
        [now, revision, existing.id, workspaceId]
      );

      await recordChange(
        {
          entityType: 'objective',
          entityId: existing.id,
          operation: 'delete',
          entityRevision: revision,
          projectId: existing.project_id,
          missionId: existing.mission_id,
          objectiveId: existing.id,
          workspaceId
        },
        tx
      );

      // A deleted objective must also leave the runner queue: the runner's claim
      // query joins objectives without filtering soft-deletes, so stale queued
      // requests could otherwise still be claimed.
      await dequeueObjective({
        objectiveId: existing.id,
        projectId: existing.project_id,
        missionId: existing.mission_id,
        workspaceId,
        workspaceUserId,
        reason: 'deleted',
        newState: null,
        now,
        tx
      });
    }

    return { deletedObjectiveIds: objectives.map(({ existing }) => existing.id) };
  });
}

/**
 * Reorder one board column. `orderedMissionIds` is the full top-to-bottom order
 * the `statusId` column should have afterwards. Each mission is renumbered to a
 * dense gap-based position (100, 200, 300, …); any mission arriving from another
 * column also has its status changed to match. Missions whose status and
 * position are already correct are skipped so no redundant change feed rows are
 * written. Returns the destination column in its new order.
 */
export async function reorderBoardColumn(
  projectId: string,
  body: ReorderBoardColumnBody
): Promise<MissionDto[]> {
  const statusId = body.statusId;
  const orderedIds = body.orderedMissionIds;
  if (!statusId) throw new ApiError(400, 'statusId is required');
  if (!Array.isArray(orderedIds)) throw new ApiError(400, 'orderedMissionIds must be an array');

  await requireDatabaseClient().transaction(async tx => {
    const { workspaceId, workspaceUserId } = await requireProjectPermission({
      projectId,
      permission: PERMISSIONS.MISSION_UPDATE,
      db: tx
    });
    const statusRow = (await tx.get(
      `SELECT * FROM project_statuses WHERE id = ? AND project_id = ? AND deleted_at IS NULL`,
      [statusId, projectId]
    )) as ProjectStatusRow | undefined;
    if (!statusRow)
      throw new ApiError(409, 'That status is not available for missions in this project');

    if (new Set(orderedIds).size !== orderedIds.length) {
      throw new ApiError(400, 'orderedMissionIds contains duplicates');
    }

    const now = nowIso();
    for (const [index, missionId] of orderedIds.entries()) {
      const existing = (await tx.get(
        `SELECT * FROM missions
             WHERE id = ? AND workspace_id = ? AND project_id = ? AND deleted_at IS NULL`,
        [missionId, workspaceId, projectId]
      )) as MissionRow | undefined;
      if (!existing) throw new ApiError(404, `Mission ${missionId} not found in project`);

      const boardPosition = (index + 1) * 100;
      const statusChanged = existing.status_id !== statusId;
      const positionChanged = existing.board_position !== boardPosition;
      if (!statusChanged && !positionChanged) continue;

      const setClauses = ['board_position = ?'];
      const setParams: unknown[] = [boardPosition];
      const changed = ['board_position'];
      if (statusChanged) {
        setClauses.push('status_id = ?', 'status_type = ?', 'status_entered_at = ?');
        setParams.push(statusId, statusRow.type, now);
        changed.push('status_id', 'status_type', 'status_entered_at');
        if (statusRow.type === 'execute' && existing.status_type !== 'execute') {
          setClauses.push('returned_to_execute_at = ?');
          setParams.push(now);
          changed.push('returned_to_execute_at');
        }
      }

      const revision = existing.revision + 1;
      await tx.run(
        `UPDATE missions SET ${setClauses.join(', ')}, updated_at = ?, revision = ?
           WHERE id = ? AND workspace_id = ?`,
        [...setParams, now, revision, missionId, workspaceId]
      );

      await recordChange(
        {
          entityType: 'mission',
          entityId: missionId,
          operation: 'update',
          entityRevision: revision,
          projectId,
          missionId,
          changedFields: changed,
          workspaceId
        },
        tx
      );

      if (statusChanged) {
        await enqueueWebhookEventRest(
          {
            type: 'mission.status_changed',
            projectId,
            entity: { missionId },
            scope: { workspaceId, workspaceUserId }
          },
          tx
        );
        await createScheduledDuplicateIfNeeded(tx, existing, statusRow.type as StatusType);
        if (statusRow.type === 'execute' && existing.status_type !== 'execute') {
          await emitNotification({
            db: tx,
            workspaceId,
            missionId,
            type: 'returned_to_execute',
            now
          });
        }
      }
    }
  });

  // The status-change response is the full contents of one column, including a
  // terminal column's older missions, so it opts out of the board's rolling
  // completed-mission window (coo:941).
  return (await listMissions(projectId, { includeAllCompleted: true })).filter(
    t => t.statusId === statusId
  );
}

// ---- Mission scheduling (coo:124) -----------------------------------------
//
// A `schedules` row is a repeating recurrence rule computed by the
// SchedulingEngine (`@overlord/automations`). A mission with a `schedule_id`
// carries a computed `due_datetime`; when the mission reaches a `complete`-type
// status, `createScheduledDuplicateIfNeeded` below spawns a duplicate mission
// with the next occurrence. See
// planning/feature-plans/mission-scheduling-engine.md and
// automations/src/scheduling-engine/schedulingEngine.md.

// The schedule SQL and SchedulingEngine translation live in the shared service
// (packages/core/service/mission-schedules.ts); these REST handlers only add
// RBAC (requireMissionPermission) and map the summaries onto the REST DTOs.

function toMissionScheduleDto(summary: MissionScheduleSummary): MissionScheduleDto {
  return {
    dueDatetime: summary.dueDatetime,
    schedule: summary.schedule
      ? {
          ...summary.schedule,
          periodType: summary.schedule.periodType as ScheduleDto['periodType']
        }
      : null
  };
}

/** POST /api/missions/schedule/preview */
export function previewMissionSchedule(body: PreviewScheduleBody): { dueDatetime: string } {
  if (!body?.schedule) throw new ApiError(400, 'schedule is required');
  return { dueDatetime: previewScheduleDueDatetime(body.schedule, body.itemDueDatetime) };
}

/** GET /api/missions/:id/schedule */
export async function getMissionSchedule(missionRef: string): Promise<MissionScheduleDto> {
  const db = requireDatabaseClient();
  const scope = await requireMissionPermission({
    missionRef,
    permission: PERMISSIONS.MISSION_READ,
    db
  });
  const ctx = await buildWebappServiceContextForWorkspace(
    scope.workspaceId,
    db,
    scope.workspaceUserId
  );
  return toMissionScheduleDto(await getMissionScheduleService({ ctx, missionId: scope.missionId }));
}

/** PUT /api/missions/:id/schedule — create or update the linked schedule and recompute due_datetime. */
export async function upsertMissionSchedule(
  missionRef: string,
  input: ScheduleInput
): Promise<MissionScheduleDto> {
  if (!input) throw new ApiError(400, 'schedule is required');

  return requireDatabaseClient().transaction(async tx => {
    const scope = await requireMissionPermission({
      missionRef,
      permission: PERMISSIONS.MISSION_UPDATE,
      db: tx
    });
    const ctx = await buildWebappServiceContextForWorkspace(
      scope.workspaceId,
      tx,
      scope.workspaceUserId
    );
    return toMissionScheduleDto(
      await upsertMissionScheduleService({ ctx, missionId: scope.missionId, input })
    );
  });
}

/** DELETE /api/missions/:id/schedule — unlink and delete the schedule if unreferenced. */
export async function clearMissionSchedule(missionRef: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const scope = await requireMissionPermission({
      missionRef,
      permission: PERMISSIONS.MISSION_UPDATE,
      db: tx
    });
    const ctx = await buildWebappServiceContextForWorkspace(
      scope.workspaceId,
      tx,
      scope.workspaceUserId
    );
    await clearMissionScheduleService({ ctx, missionId: scope.missionId });
  });
}

/**
 * Resolves the project status a scheduled duplicate lands in by its stable key,
 * falling back to the mission project's default.
 */
async function resolveScheduleDuplicateStatus(
  db: DatabaseClient,
  projectId: string,
  nextStatusKey: string | null
): Promise<ProjectStatusRow> {
  if (nextStatusKey) {
    const configured = (await db.get(
      `SELECT * FROM project_statuses WHERE project_id = ? AND key = ? AND deleted_at IS NULL`,
      [projectId, nextStatusKey]
    )) as ProjectStatusRow | undefined;
    if (configured) return configured;
  }

  const defaultStatus = (await db.get(
    `SELECT * FROM project_statuses
       WHERE project_id = ? AND is_default = ? AND deleted_at IS NULL LIMIT 1`,
    [projectId, bindBool(DATABASE_DIALECT, true)]
  )) as ProjectStatusRow | undefined;
  if (!defaultStatus) throw new ApiError(409, 'Project has no default status');
  return defaultStatus;
}

/**
 * Mission-completion recurrence hook (coo:124): when a scheduled mission is moved
 * into a `complete`-type status (`complete` or `cancelled` — see
 * `isTerminalStatusType`), spawns a duplicate mission with the next computed due
 * date. Skips `cancelled`: the ticket-scheduling behavior this was ported from
 * explicitly does not regenerate cancelled work. Must run inside the same
 * transaction as the status change so the duplicate and the status update land
 * atomically. Callers must only invoke this on an actual transition into
 * `newStatusType` (not a same-status no-op PATCH), or every redundant save would
 * spawn another duplicate.
 */
async function createScheduledDuplicateIfNeeded(
  tx: DatabaseClient,
  mission: MissionRow,
  newStatusType: StatusType
): Promise<void> {
  if (!isTerminalStatusType(newStatusType) || !mission.schedule_id) return;
  if (newStatusType === 'cancelled') return;

  const schedule = await getScheduleSummary(tx, mission.workspace_id, mission.schedule_id);
  if (!schedule) return;

  let nextDueDatetime: string;
  try {
    nextDueDatetime = previewScheduleDueDatetime(
      scheduleInputFromSummary(schedule),
      mission.due_datetime
    );
  } catch {
    // The schedule became invalid since it was saved (e.g. edited elsewhere into
    // an unreachable rule); don't block the status change that triggered this.
    return;
  }

  const targetStatus = await resolveScheduleDuplicateStatus(
    tx,
    mission.project_id,
    schedule.nextStatusKey
  );

  // Scheduled regenerations are Overlord automation, not a human retyping the
  // original: no actor, and origin stamps created_by_kind = 'automation' on the
  // regenerated objective.
  const automationCtx = {
    ...(await buildWebappServiceContextForWorkspace(mission.workspace_id, tx, null)),
    origin: { kind: 'automation' as const }
  };
  const now = nowIso();
  const newMissionId = newId();
  const sequence = await nextMissionSequence(automationCtx);
  const displayId = `${automationCtx.workspace.slug}:${sequence}`;
  const boardPosition = await topBoardPosition(tx, mission.project_id, targetStatus.id);

  await tx.run(
    `INSERT INTO missions
       (id, workspace_id, project_id, display_id, sequence_number, title,
        status_id, status_type, board_position, priority, assigned_workspace_user_id,
        notes_text, execution_target_intent_json,
        metadata_json, schedule_id, due_datetime, allow_parallel_objectives,
        created_by_kind, created_by_agent, created_by_session_id,
        status_entered_at, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, 'automation', NULL, NULL, ?, ?, ?, 1)`,
    [
      newMissionId,
      mission.workspace_id,
      mission.project_id,
      displayId,
      sequence,
      mission.title,
      targetStatus.id,
      targetStatus.type,
      boardPosition,
      mission.priority ?? 'normal',
      mission.assigned_workspace_user_id,
      mission.notes_text,
      mission.schedule_id,
      nextDueDatetime,
      bindBool(DATABASE_DIALECT, isTruthyFlag(mission.allow_parallel_objectives)),
      now,
      now,
      now
    ]
  );

  await recordChange(
    {
      entityType: 'mission',
      entityId: newMissionId,
      operation: 'insert',
      entityRevision: 1,
      projectId: mission.project_id,
      missionId: newMissionId,
      workspaceId: mission.workspace_id
    },
    tx
  );

  const tagRows = (await tx.all(`SELECT tag_id FROM mission_tags WHERE mission_id = ?`, [
    mission.id
  ])) as { tag_id: string }[];
  if (tagRows.length > 0) {
    await assignMissionTags(tx, {
      workspaceId: mission.workspace_id,
      missionId: newMissionId,
      projectId: mission.project_id,
      tagIds: tagRows.map(row => row.tag_id),
      now
    });
  }

  const latestObjective = (await tx.get(
    `SELECT instruction_text FROM objectives
       WHERE mission_id = ? AND deleted_at IS NULL AND TRIM(instruction_text) != ''
       ORDER BY position DESC LIMIT 1`,
    [mission.id]
  )) as { instruction_text: string } | undefined;

  await createObjectiveOnMission({
    ctx: automationCtx,
    missionId: newMissionId,
    instructionText: latestObjective?.instruction_text ?? ''
  });
}

/** Every active workspace membership for the authenticated profile, across organizations. */
export async function callerWorkspaceMemberships(
  client: DatabaseClient = requireDatabaseClient()
): Promise<Array<{ workspaceId: string; workspaceUserId: string }>> {
  const profileId = await resolveActiveProfileId(client);
  if (!profileId) return [];
  const rows = await client.all<{ workspace_id: string; workspace_user_id: string }>(
    `SELECT wu.workspace_id, wu.id AS workspace_user_id
       FROM workspace_users wu
       JOIN workspaces w ON w.id = wu.workspace_id AND w.deleted_at IS NULL
      WHERE wu.profile_id = ? AND wu.status = 'active' AND wu.deleted_at IS NULL
      ORDER BY wu.created_at ASC, wu.id ASC`,
    [profileId]
  );
  return rows.map(row => ({
    workspaceId: row.workspace_id,
    workspaceUserId: row.workspace_user_id
  }));
}

/**
 * The caller's active `(workspace_id, workspace_user_id)` memberships across
 * every live workspace of the active organization.
 * Empty pre-onboarding (no active organization) or with no active profile.
 */
export async function callerMembershipsInActiveOrganization(
  client: DatabaseClient = requireDatabaseClient()
): Promise<Array<{ workspaceId: string; workspaceUserId: string }>> {
  const authorized = getAuthorizedWorkspacesContext();
  if (authorized) {
    return authorized.workspaces.map(workspace => ({
      workspaceId: workspace.workspaceId,
      workspaceUserId: workspace.workspaceUserId
    }));
  }
  const profileId = await resolveActiveProfileId(client);
  const organizationId = await getActiveOrganizationIdOrNull(client);
  if (!profileId || !organizationId) return [];
  const rows = await client.all<{ workspace_id: string; workspace_user_id: string }>(
    `SELECT wu.workspace_id, wu.id AS workspace_user_id
       FROM workspace_users wu
       JOIN workspaces w ON w.id = wu.workspace_id AND w.deleted_at IS NULL
      WHERE w.organization_id = ? AND wu.profile_id = ?
        AND wu.status = 'active' AND wu.deleted_at IS NULL`,
    [organizationId, profileId]
  );
  return rows.map(row => ({
    workspaceId: row.workspace_id,
    workspaceUserId: row.workspace_user_id
  }));
}

/**
 * The caller's memberships in the active organization
 * ({@link callerMembershipsInActiveOrganization}) narrowed to the workspaces
 * where `actorCan` grants `permission`, in membership order: the one reader for
 * every organization-aggregate read ("in which workspaces of my active
 * organization may I do P?"). A workspace without the permission is skipped,
 * never failing the others; a database or internal error propagates.
 *
 * A list means **all of** the permissions. This is the opposite of
 * `requireWorkspacePermission`, where a list means any one of them.
 *
 * Auth captures the membership set once per request as an immutable,
 * organization-bounded snapshot; without one (local or background callers) the
 * live memberships are still constrained to the one active organization.
 */
export async function authorizedWorkspaceScopesInActiveOrganization(
  permission: Permission | readonly Permission[],
  db: DatabaseClient = requireDatabaseClient()
): Promise<Array<{ workspaceId: string; workspaceUserId: string }>> {
  const permissions: readonly Permission[] =
    typeof permission === 'string' ? [permission] : permission;
  const memberships = await callerMembershipsInActiveOrganization(db);
  const checked = await Promise.all(
    memberships.map(async scope => {
      for (const required of permissions) {
        if (!(await actorCan(required, scope))) return { scope, allowed: false };
      }
      return { scope, allowed: true };
    })
  );
  return checked.filter(entry => entry.allowed).map(entry => entry.scope);
}

// ---- Inbox missions (overdue + due soon + agent Next) ---------------------

/** Rolling window for "recently created" on the Inbox missions list (coo:826). */
const INBOX_MISSION_RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const INBOX_MISSION_AGENT_NEXT_LIMIT = 60;
/** Cap on the due-today/tomorrow slice of the Inbox missions list (coo:858). */
const INBOX_MISSION_DUE_SOON_LIMIT = 60;
/** Cap on the past-due slice of the Inbox missions list (coo:858). */
const INBOX_MISSION_OVERDUE_LIMIT = 60;

/**
 * UTC day boundaries the Inbox due slices are cut on, as ISO timestamps.
 * `todayStart` is the exclusive end of the overdue slice
 * (`due_datetime < todayStart`) and the inclusive start of the due-soon slice;
 * `dueSoonEnd` is its exclusive end, two days later. Due dates picked in the UI
 * are anchored at 12:00 UTC (see `webapp/web/lib/due-datetime.ts`), so UTC day
 * boundaries select the calendar date the operator chose without needing a
 * per-caller timezone.
 */
function inboxDueWindow(now: Date): { todayStart: string; dueSoonEnd: string } {
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dayMs = 24 * 60 * 60 * 1000;
  return {
    todayStart: new Date(startOfToday).toISOString(),
    dueSoonEnd: new Date(startOfToday + 2 * dayMs).toISOString()
  };
}

interface InboxMissionRow extends MissionRow {
  project_name: string;
  project_settings_json: string;
}

/**
 * SELECT for Inbox mission triage cards, joined to project name/color.
 */
function selectInboxMissionsSql(workspacePlaceholders: string, dialect: SqlDialect): string {
  return `
  SELECT t.id, t.workspace_id, t.project_id, t.display_id, t.sequence_number, t.title,
         t.status_id, t.status_type, t.board_position, t.priority,
         t.assigned_workspace_user_id,
         t.notes_text,
         t.schedule_id, t.due_datetime,
         t.created_at, t.updated_at, t.revision,
         t.created_by_kind, t.created_by_agent, t.created_by_workspace_user_id,
         t.allow_parallel_objectives,
         p.name AS project_name, p.settings_json AS project_settings_json,
         (SELECT COUNT(*) FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL) AS objective_count,
         (SELECT COUNT(*) FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'complete')
            AS completed_objective_count,
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL
              AND o.state IN (${sqlObjectiveStates(ACTIVE_OBJECTIVE_STATES)}))
            AS has_executing_objective,
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'complete')
            AS has_completed_objective,
         (SELECT COUNT(*) > 0 FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL
              AND o.state = 'draft' AND TRIM(o.instruction_text) != '')
            AS has_pending_objective_with_instructions,
${missionHasUnseenBlockingQuestionSql(dialect)},
${missionHasUnseenReturnedToExecuteSql},
         -- firstDraft (automations): the first live draft by position, blank allowed.
         (SELECT o.resource_key FROM objectives o
            WHERE o.mission_id = t.id AND o.deleted_at IS NULL AND o.state = 'draft'
            ORDER BY o.position ASC, o.created_at ASC, o.id ASC
            LIMIT 1) AS draft_objective_resource_key
    FROM missions t
    JOIN projects p ON p.id = t.project_id AND p.workspace_id = t.workspace_id
      AND p.deleted_at IS NULL AND p.status = 'active'
   WHERE t.deleted_at IS NULL
     AND t.workspace_id IN (${workspacePlaceholders})
`;
}

function toInboxMissionDto(
  r: InboxMissionRow,
  tags: ProjectTagDto[],
  reasons: InboxMissionReason[]
): InboxMissionDto {
  return {
    ...toMissionDto(r, tags),
    projectName: r.project_name,
    projectColor: readProjectColor(r.project_settings_json),
    reasons
  };
}

/**
 * GET /api/inbox/missions — agent-authored missions in status type `next`,
 * unioned with missions of any creator that are past due or due today or
 * tomorrow, from active projects across every workspace the caller may
 * `mission:read` in the active organization. Other human-created missions never
 * appear here; unallocated captures live on profile-owned `/api/inbox`.
 * Overdue rows lead, most recently overdue first, then due-soon rows
 * soonest-first, then agent-Next rows newest-first; each slice is capped
 * independently. Rows created within the rolling recent window carry a `recent`
 * reason for UI labeling only.
 */
export async function listInboxMissions(): Promise<InboxMissionsResponse> {
  const generatedAt = new Date().toISOString();
  const readableWorkspaceIds = (
    await authorizedWorkspaceScopesInActiveOrganization(PERMISSIONS.MISSION_READ)
  ).map(scope => scope.workspaceId);
  if (readableWorkspaceIds.length === 0) {
    return { missions: [], generatedAt };
  }
  const allowedProjectIds = getActiveTokenProjectIds();
  if (allowedProjectIds?.length === 0) return { missions: [], generatedAt };

  const workspacePlaceholders = readableWorkspaceIds.map(() => '?').join(', ');
  const now = new Date();
  const recentCutoff = new Date(now.getTime() - INBOX_MISSION_RECENT_MS).toISOString();
  const dueWindow = inboxDueWindow(now);
  const client = requireDatabaseClient();
  const baseSql =
    selectInboxMissionsSql(workspacePlaceholders, client.dialect) +
    (allowedProjectIds === null
      ? ''
      : ` AND t.project_id IN (${allowedProjectIds.map(() => '?').join(', ')})`);
  const baseParams = [...readableWorkspaceIds, ...(allowedProjectIds ?? [])];

  // Past due leads the whole list: a missed date is the most urgent thing on
  // the surface. Descending due date puts the most recently missed work — the
  // most likely to still matter — at the top, so stale months-old rows sink
  // rather than burying today's triage.
  const overdueRows = (await client.all(
    `${baseSql}
       AND t.due_datetime IS NOT NULL
       AND t.due_datetime < ?
       AND t.status_type NOT IN ('complete', 'cancelled')
     ORDER BY t.due_datetime DESC, t.sequence_number DESC, t.id ASC
     LIMIT ?`,
    [...baseParams, dueWindow.todayStart, INBOX_MISSION_OVERDUE_LIMIT]
  )) as InboxMissionRow[];

  // Due today/tomorrow follows: time-sensitive regardless of who filed the
  // mission. Finished and abandoned work is never triage.
  const dueSoonRows = (await client.all(
    `${baseSql}
       AND t.due_datetime IS NOT NULL
       AND t.due_datetime >= ?
       AND t.due_datetime < ?
       AND t.status_type NOT IN ('complete', 'cancelled')
     ORDER BY t.due_datetime ASC, t.sequence_number DESC, t.id ASC
     LIMIT ?`,
    [...baseParams, dueWindow.todayStart, dueWindow.dueSoonEnd, INBOX_MISSION_DUE_SOON_LIMIT]
  )) as InboxMissionRow[];

  const agentNextRows = (await client.all(
    `${baseSql}
       AND t.created_by_kind = 'agent'
       AND t.status_type = 'next'
     ORDER BY t.created_at DESC, t.sequence_number DESC, t.id ASC
     LIMIT ?`,
    [...baseParams, INBOX_MISSION_AGENT_NEXT_LIMIT]
  )) as InboxMissionRow[];

  // A mission can qualify several ways; it is one card carrying every reason,
  // kept at the position of its most urgent one. Overdue and due-soon are
  // mutually exclusive by construction — the windows do not overlap.
  const overdueIds = new Set(overdueRows.map(row => row.id));
  const dueSoonIds = new Set(dueSoonRows.map(row => row.id));
  const orderedRows = [
    ...overdueRows,
    ...dueSoonRows,
    ...agentNextRows.filter(row => !overdueIds.has(row.id) && !dueSoonIds.has(row.id))
  ];
  const agentNextIds = new Set(agentNextRows.map(row => row.id));

  const tagsByMission = await getTagsByMission(orderedRows.map(row => row.id));
  return {
    generatedAt,
    missions: orderedRows.map(row => {
      const reasons: InboxMissionReason[] = [];
      if (overdueIds.has(row.id)) reasons.push('overdue');
      if (dueSoonIds.has(row.id)) reasons.push('due_soon');
      if (agentNextIds.has(row.id)) reasons.push('agent_next');
      if (row.created_at >= recentCutoff) {
        reasons.push('recent');
      }
      return toInboxMissionDto(row, tagsByMission.get(row.id) ?? [], reasons);
    })
  };
}

// ---- Objectives ----------------------------------------------------------

export async function listObjectives(
  missionId: string,
  db: DatabaseClient = requireDatabaseClient()
): Promise<ObjectiveDto[]> {
  // Accepts a mission UUID or display id; query by the resolved UUID.
  const { missionId: resolvedMissionId } = await requireMissionPermission({
    missionRef: missionId,
    permission: PERMISSIONS.OBJECTIVE_READ,
    db
  });
  const rows = (await db.all(
    `SELECT o.*, m.display_id AS mission_display_id,
         e.id AS queue_entry_id, e.queue_id, q.name AS queue_name,
         CASE WHEN e.id IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM run_queue_entries er WHERE er.queue_id = e.queue_id AND er.deleted_at IS NULL AND (er.position < e.position OR (er.position = e.position AND er.id <= e.id))) END AS queue_position,
         e.state AS queue_state, e.blocked_reason AS queue_blocked_reason,
         e.waiting_reason AS queue_waiting_reason, e.waiting_on_objective_id AS queue_waiting_on_objective_id,
         e.attempt_count AS queue_attempt_count, wo.display_key AS queue_waiting_on_objective_display_key,
         (
           SELECT s.external_session_id
             FROM agent_sessions s
            WHERE s.objective_id = o.id AND s.deleted_at IS NULL
            ORDER BY s.started_at DESC
            LIMIT 1
         ) AS external_session_id
         FROM objectives o
         JOIN missions m ON m.id = o.mission_id
         LEFT JOIN run_queue_entries e ON e.objective_id = o.id AND e.deleted_at IS NULL
         LEFT JOIN run_queues q ON q.id = e.queue_id AND q.deleted_at IS NULL
         LEFT JOIN objectives wo ON wo.id = e.waiting_on_objective_id AND wo.deleted_at IS NULL
        WHERE o.mission_id = ? AND o.deleted_at IS NULL
        ORDER BY o.position ASC`,
    [resolvedMissionId]
  )) as ObjectiveRow[];
  return rows.map(toObjectiveDto);
}

/**
 * Objective columns a Run Queue hold can be waiting on. Changing one of these
 * on a queued objective is exactly the human action `blocked` asks for, so it
 * earns an immediate dispatch tick.
 */
const RUN_QUEUE_DISPATCH_FIELDS = [
  'assigned_agent',
  'instruction_text',
  'state',
  'resource_key'
] as const;

/**
 * Persists objective position changes with a two-phase write so
 * mission_id+position uniqueness is not violated mid-transaction.
 */
async function applyObjectivePositionUpdates(
  tx: DatabaseClient,
  options: {
    workspaceId: string;
    missionId: string;
    projectId: string;
    rows: ObjectiveRow[];
    positionById: Map<string, number>;
    now: string;
    /**
     * Reorder only: every written row must still be `draft`/`submitted`. A row
     * that left the queue concurrently (a launch) fails the write with 409 and
     * rolls the caller's transaction back.
     */
    requireQueuedState?: boolean;
  }
): Promise<void> {
  const { workspaceId, missionId, projectId, rows, positionById, now } = options;
  const stateGuard = options.requireQueuedState
    ? ` AND state IN (${sqlObjectiveStates(QUEUED_OBJECTIVE_STATES)})`
    : '';
  const checkedRun = async (sql: string, params: unknown[]) => {
    const result = await tx.run(sql + stateGuard, params);
    if (options.requireQueuedState && result.changes !== 1) {
      throw new ApiError(
        409,
        'The mission draft queue changed while reordering; reload and try again.'
      );
    }
  };
  const byId = new Map(rows.map(row => [row.id, row]));

  const updates = [...positionById.entries()]
    .map(([objectiveId, position]) => {
      const existing = byId.get(objectiveId);
      if (!existing || existing.position === position) return null;
      return { existing, position, revision: existing.revision + 1 };
    })
    .filter((update): update is NonNullable<typeof update> => update !== null);

  if (updates.length === 0) return;

  const maxPosition = Math.max(
    ...rows.map(row => row.position),
    ...updates.map(update => update.position)
  );
  const tempBase = maxPosition + updates.length + 1;

  for (const [index, { existing }] of updates.entries()) {
    await checkedRun(
      `UPDATE objectives SET position = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ?`,
      [tempBase + index, now, existing.id, workspaceId]
    );
  }

  for (const { existing, position, revision } of updates) {
    await checkedRun(
      `UPDATE objectives SET position = ?, updated_at = ?, revision = ?
         WHERE id = ? AND workspace_id = ?`,
      [position, now, revision, existing.id, workspaceId]
    );

    await recordChange(
      {
        entityType: 'objective',
        entityId: existing.id,
        operation: 'update',
        entityRevision: revision,
        projectId,
        missionId,
        objectiveId: existing.id,
        changedFields: ['position'],
        workspaceId
      },
      tx
    );
  }
}

/**
 * Reorder a mission's draft queue (coo:1274). `orderedObjectiveIds` must be
 * exactly the mission's live `draft` + `submitted` objectives, top to bottom.
 * They are written into the sorted position slots they already hold, so a
 * `launching`, active or complete objective between them never moves. Rows
 * whose position is already right are skipped (no revision, no change-feed
 * row); an unchanged order writes nothing. Mission order is carried into every
 * Run Queue holding the mission's waiting entries in the same transaction.
 *
 * Queue-shaping writes for the mission are serialized by
 * `lockMissionObjectiveQueue`. A launch moving a listed row out of the queue
 * concurrently is caught by the state-checked position writes, which roll the
 * whole reorder back with 409 so the client refetches.
 */
export async function reorderObjectives(
  missionId: string,
  body: ReorderObjectivesBody
): Promise<ObjectiveDto[]> {
  const orderedIds = body.orderedObjectiveIds;
  if (!Array.isArray(orderedIds)) {
    throw new ApiError(400, 'orderedObjectiveIds must be an array');
  }
  if (new Set(orderedIds).size !== orderedIds.length) {
    throw new ApiError(400, 'orderedObjectiveIds contains duplicates');
  }

  await requireDatabaseClient().transaction(async tx => {
    const { workspaceId } = await requireMissionPermission({
      missionRef: missionId,
      permission: PERMISSIONS.OBJECTIVE_UPDATE,
      db: tx
    });
    const mission = (await tx.get(
      `SELECT id, project_id FROM missions WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [missionId, workspaceId]
    )) as { id: string; project_id: string } | undefined;
    if (!mission) throw new ApiError(404, 'Mission not found');

    await lockMissionObjectiveQueue(tx, mission.id);
    const rows = (await tx.all(
      `SELECT * FROM objectives
           WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
      [mission.id, workspaceId]
    )) as ObjectiveRow[];

    let positionById: Map<string, number>;
    try {
      positionById = planQueuedObjectiveReorder(rows, orderedIds);
    } catch (error) {
      if (error instanceof ObjectiveQueueError) {
        throw new ApiError(error.code === 'unknown_objective' ? 404 : 400, error.message);
      }
      throw error;
    }
    if (positionById.size === 0) return;

    await applyObjectivePositionUpdates(tx, {
      workspaceId,
      missionId: mission.id,
      projectId: mission.project_id,
      rows,
      positionById,
      now: nowIso(),
      requireQueuedState: true
    });

    // Mission order and Run Queue order are one sequence. Carry the new
    // objective order into every queue holding this mission's entries.
    await syncRunQueueOrderFromMissionPositions(tx, mission.id);
  });

  return listObjectives(missionId);
}

/**
 * Applies a `launchConfigOverride` / `launchConfigAgent` pair to an objective's
 * stored `launch_config_json`. Create and update share it, so both reject a
 * missing agent key the same way and store the any-target (`*`) override in the
 * same shape. Returns `undefined` when the body carries no override (leave the
 * column alone) and `null` when nothing is left to store.
 */
function applyLaunchConfigOverride(
  currentJson: string | null | undefined,
  body: Pick<UpdateObjectiveBody, 'launchConfigOverride' | 'launchConfigAgent'>
): string | null | undefined {
  if (body.launchConfigOverride === undefined) return undefined;
  const agentKey = body.launchConfigAgent?.trim();
  if (!agentKey) throw new ApiError(400, 'launchConfigAgent is required');
  let launchConfigs: Record<string, Record<string, unknown>> = {};
  try {
    const parsed = currentJson ? (JSON.parse(currentJson) as unknown) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      launchConfigs = parsed as Record<string, Record<string, unknown>>;
    }
  } catch {
    launchConfigs = {};
  }
  const anyTarget = { ...(launchConfigs['*'] ?? {}) };
  if (body.launchConfigOverride === null) {
    delete anyTarget[agentKey];
  } else {
    anyTarget[agentKey] = {
      preCommand: body.launchConfigOverride.preCommand?.trim() ?? '',
      flags: normalizeAgentLaunchFlags(body.launchConfigOverride.flags)
    };
  }
  if (Object.keys(anyTarget).length > 0) launchConfigs['*'] = anyTarget;
  else delete launchConfigs['*'];
  return Object.keys(launchConfigs).length > 0 ? JSON.stringify(launchConfigs) : null;
}

// Internal insert used by both createObjective and createMission's first objective.
// Runs on the provided transaction-scoped client. `ctx` carries the mission's own
// workspace (resolved by the caller, independent of the request's active
// workspace — coo:135) and the acting member's identity within it.
//
// The insert itself lives in the shared service layer so REST, CLI, Protocol and
// MCP all create objectives through one implementation (contract/architecture.md's "REST API →
// Database uses the same service layer as CLI and Protocol"). This wrapper only
// adapts the REST shapes: a workspace-scoped ctx in, a full `ObjectiveDto` out.
async function insertObjective(
  db: DatabaseClient,
  ctx: { workspaceId: string; workspaceUserId: string | null },
  body: CreateObjectiveBody
): Promise<ObjectiveDto> {
  // Validate the launch-config override before any write; the agent/model
  // rules are enforced once, by the shared service insert below.
  const launchConfigJson = applyLaunchConfigOverride(null, body);
  const serviceCtx = await buildWebappServiceContextForWorkspace(
    ctx.workspaceId,
    db,
    ctx.workspaceUserId
  );
  const created = await createObjectiveOnMission({
    ctx: serviceCtx,
    missionId: body.missionId,
    instructionText: body.instructionText ?? '',
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.summary !== undefined ? { summary: body.summary } : {}),
    ...(body.state !== undefined ? { state: body.state } : {}),
    autoAdvance: body.autoAdvance ?? false,
    ...(body.assignedAgent !== undefined ? { assignedAgent: body.assignedAgent } : {}),
    ...(body.model !== undefined ? { model: body.model } : {}),
    ...(body.reasoningEffort !== undefined ? { reasoningEffort: body.reasoningEffort } : {}),
    ...(body.resourceKey !== undefined ? { resourceKey: body.resourceKey } : {}),
    ...(launchConfigJson !== undefined ? { launchConfigJson } : {})
  });

  const row = (await db.get(
    `SELECT o.*, m.display_id AS mission_display_id,
               ${OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION}
       FROM objectives o
       JOIN missions m ON m.id = o.mission_id
      WHERE o.id = ?`,
    [created.id]
  )) as ObjectiveRow;
  return toObjectiveDto(row);
}

function createObjectiveTx(body: CreateObjectiveBody): Promise<ObjectiveDto> {
  return requireDatabaseClient().transaction(async tx => {
    const { workspaceId, workspaceUserId } = await requireMissionPermission({
      missionRef: body.missionId,
      permission: PERMISSIONS.OBJECTIVE_UPDATE,
      db: tx
    });
    return insertObjective(tx, { workspaceId, workspaceUserId }, body);
  });
}

/** The generated title, when one is wanted, is a durable brief job (ADR 0058). */
export async function createObjective(body: CreateObjectiveBody): Promise<ObjectiveDto> {
  return createObjectiveTx(body);
}

/**
 * Who is writing through `updateObjective`. REST callers are people; the
 * protocol (CLI, hosted MCP) passes its agent origin so current-instruction
 * authorship and title ownership are recorded correctly (ADR 0057).
 */
export type UpdateObjectiveOptions = {
  origin?: CreationOrigin;
};

/** An update result with the non-fatal outcomes the caller should surface. */
export type ObjectiveUpdateResult = {
  objective: ObjectiveDto;
  warnings: ObjectiveBriefWarning[];
};

function readExpectedSummaryRevision(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ApiError(
      400,
      'expectedSummaryRevision must be a non-negative integer',
      undefined,
      'validation_error'
    );
  }
  return value;
}

function readExpectedObjectiveRevision(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ApiError(
      400,
      'expectedRevision must be a positive integer',
      undefined,
      'validation_error'
    );
  }
  return value;
}

/**
 * 409 `objective_conflict` for a stale `expectedRevision`, with what the objective holds now so
 * a caller (the Objective Queue widget) can restore the server's settings and say why.
 */
function objectiveRevisionConflict(row: ObjectiveRow): ServiceError {
  return new ServiceError(
    'The objective changed since you read it. Reload it and try again.',
    'objective_conflict',
    409,
    {
      revision: row.revision,
      assignedAgent: row.assigned_agent ?? null,
      model: row.model ?? null,
      reasoningEffort: row.reasoning_effort ?? null
    }
  );
}

async function updateObjectiveTx(
  idRef: string,
  body: UpdateObjectiveBody,
  options: UpdateObjectiveOptions = {}
): Promise<ObjectiveUpdateResult> {
  // Validate the authored summary before any write (ADR 0057 mutation
  // table: omitted = unchanged, null/blank = Remove, text = authored).
  const summaryInput = normalizeObjectiveSummaryInput(body.summary);
  const expectedSummaryRevision = readExpectedSummaryRevision(body.expectedSummaryRevision);
  return requireDatabaseClient().transaction(async tx => {
    const {
      workspaceId,
      workspaceUserId,
      objectiveId: id
    } = await requireObjectivePermission({
      objectiveId: idRef,
      permission: PERMISSIONS.OBJECTIVE_UPDATE,
      db: tx
    });
    const readExisting = async (lock: boolean) =>
      (await tx.get(
        `SELECT o.*, m.display_id AS mission_display_id,
               ${OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION}
           FROM objectives o
           JOIN missions m ON m.id = o.mission_id
          WHERE o.id = ? AND o.workspace_id = ? AND o.deleted_at IS NULL${lock ? ' FOR UPDATE OF o' : ''}`,
        [id, workspaceId]
      )) as ObjectiveRow | undefined;
    let existing = await readExisting(false);
    if (!existing) throw new ApiError(404, 'Objective not found');
    // Brief columns (ADR 0057) are planned from this snapshot and written as
    // absolute values, so on Postgres the row is locked before it is read
    // (SQLite serializes write transactions). A reopen also takes the mission
    // queue lock; take it first, in the same mission → objective order as
    // reorder and launch, so the two locks cannot deadlock.
    if (tx.dialect === 'postgres') {
      if (body.state === 'draft' || body.autoAdvance !== undefined) {
        await lockMissionObjectiveQueue(tx, existing.mission_id);
      }
      existing = await readExisting(true);
      if (!existing) throw new ApiError(404, 'Objective not found');
    }
    // Optional whole-write precondition (ADR 0132): a caller that read revision N writes only
    // while the objective is still at N. The UPDATE below repeats the check in its WHERE.
    const expectedRevision = readExpectedObjectiveRevision(body.expectedRevision);
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw objectiveRevisionConflict(existing);
    }

    const fields: string[] = [];
    const setParams: unknown[] = [];
    const changed: string[] = [];

    if (body.instructionText !== undefined) {
      const instruction = body.instructionText.trim();
      const resultingState = body.state ?? existing.state;
      if (!instruction && resultingState !== 'draft') {
        throw new ApiError(400, 'Objective instruction is required');
      }
      if (isObjectiveStateIn(existing.state, EXECUTION_BEGUN_OBJECTIVE_STATES)) {
        throw new ApiError(400, 'Objective instruction cannot be edited once execution has begun');
      }
      fields.push('instruction_text = ?');
      setParams.push(instruction);
      changed.push('instruction_text');
    }
    if (body.title !== undefined) {
      fields.push('title = ?');
      setParams.push(body.title?.trim() || null);
      changed.push('title');
    }
    if (body.state !== undefined) {
      if (!OBJECTIVE_STATES.includes(body.state as ObjectiveState)) {
        throw new ApiError(400, 'Invalid objective state');
      }
      fields.push('state = ?');
      setParams.push(body.state);
      changed.push('state');
      // Stamp the lifecycle moment the mission objective list orders by. See
      // OBJECTIVE_*_AT_ASSIGNMENT: launch/start are first-wins, completion is not.
      if (body.state === 'launching') {
        fields.push(OBJECTIVE_LAUNCHED_AT_ASSIGNMENT);
        setParams.push(nowIso());
        changed.push('launched_at');
      }
      if (body.state === 'executing') {
        fields.push(OBJECTIVE_LAUNCHED_AT_ASSIGNMENT, OBJECTIVE_STARTED_AT_ASSIGNMENT);
        const startedAt = nowIso();
        setParams.push(startedAt, startedAt);
        changed.push('launched_at', 'started_at');
      }
      if (body.state === 'complete') {
        fields.push(OBJECTIVE_COMPLETED_AT_ASSIGNMENT);
        setParams.push(nowIso());
        changed.push('completed_at');
      }
      // Setting an objective that already ran back to draft opens a new run:
      // stamp the boundary the panel groups evidence by (coo:879). Last-wins,
      // so the stamp always marks where the latest run begins.
      if (body.state === 'draft' && OBJECTIVE_REOPENABLE_STATES.includes(existing.state)) {
        fields.push(OBJECTIVE_REOPENED_AT_ASSIGNMENT);
        setParams.push(nowIso());
        changed.push('reopened_at');
      }
    }
    if (body.autoAdvance !== undefined) {
      changed.push('auto_advance');
    }
    if (body.position !== undefined) {
      if (!Number.isInteger(body.position) || body.position < 0) {
        throw new ApiError(400, 'Invalid position');
      }
      // Positions move only through the queue-aware paths (reorder, reopen,
      // Run Queue), which keep launching/active rows fixed and the Run Queue in
      // sync. An unchanged position stays a no-op for older callers.
      if (body.position !== existing.position) {
        throw new ApiError(
          400,
          'Objective position is changed only through PATCH /api/missions/{id}/objectives/reorder'
        );
      }
    }
    if (body.assignedAgent !== undefined) {
      fields.push('assigned_agent = ?');
      setParams.push(body.assignedAgent?.trim() || null);
      changed.push('assigned_agent');
    }
    if (body.model !== undefined) {
      fields.push('model = ?');
      setParams.push(body.model?.trim() || null);
      changed.push('model');
    }
    if (body.reasoningEffort !== undefined) {
      fields.push('reasoning_effort = ?');
      setParams.push(body.reasoningEffort?.trim() || null);
      changed.push('reasoning_effort');
    }
    if (body.resourceKey !== undefined) {
      // Check the locked row so a launch cannot advance the state between
      // validation and this write. A submitted objective can also have a
      // request that has already captured its checkout.
      if (options.origin?.kind === 'agent') {
        if (!isObjectiveStateIn(existing.state, QUEUED_OBJECTIVE_STATES)) {
          throw new ApiError(
            409,
            `An agent can change the resource only on draft or submitted objectives. This objective is "${existing.state}".`,
            undefined,
            'objective_resource_not_editable'
          );
        }
        const inFlightStatuses = [...ACTIVE_EXECUTION_REQUEST_STATUSES, 'launched'];
        const request = await tx.get(
          `SELECT id FROM execution_requests er
            WHERE objective_id = ? AND deleted_at IS NULL AND ${launchRequestSql('er')}
              AND status IN (${inFlightStatuses.map(() => '?').join(', ')})
            LIMIT 1`,
          [id, ...inFlightStatuses]
        );
        if (request) {
          throw new ApiError(
            409,
            'This objective already has an execution request. Cancel or disconnect the run before changing its resource.',
            undefined,
            'objective_resource_not_editable'
          );
        }
      }
      const nextResourceKey = await assertObjectiveResourceKeyOnProject(
        tx,
        existing.project_id,
        body.resourceKey
      );
      fields.push('resource_key = ?');
      setParams.push(nextResourceKey);
      changed.push('resource_key');
    }
    const nextLaunchConfigJson = applyLaunchConfigOverride(existing.launch_config_json, body);
    if (nextLaunchConfigJson !== undefined) {
      fields.push('launch_config_json = ?');
      setParams.push(nextLaunchConfigJson);
      changed.push('launch_config_json');
    }
    if (fields.length === 0 && body.autoAdvance === undefined && summaryInput.kind === 'omit') {
      return { objective: toObjectiveDto(existing), warnings: [] };
    }

    // Presentation ownership and current-instruction authorship move with the
    // instruction/title write in the same statement (ADR 0057). Lifecycle,
    // position and configuration edits leave every brief column untouched.
    const briefRow = (await loadObjectiveBriefRow(tx, id))!;
    if (
      summaryInput.kind !== 'omit' &&
      expectedSummaryRevision !== undefined &&
      briefRow.summary_revision !== expectedSummaryRevision
    ) {
      throw new ServiceError(
        'The summary changed after you started editing it. Reload it and try again.',
        'summary_conflict',
        409,
        { summaryRevision: briefRow.summary_revision, summary: briefRow.summary }
      );
    }
    const briefPlan = planObjectiveBriefForUpdate({
      state: briefRow,
      currentInstruction: existing.instruction_text,
      instructionText: body.instructionText,
      title: body.title,
      summary: summaryInput,
      actor: objectiveBriefActorFromOrigin(
        options.origin ?? { kind: 'human' },
        workspaceUserId ?? null
      ),
      now: nowIso()
    });

    // A summary-only edit is presentation metadata: it never touches
    // instructions, lifecycle, Run Queue membership, evidence or `updated_at`
    // (which orders the activity feed), in any objective state (ADR 0057).
    if (fields.length === 0 && body.autoAdvance === undefined) {
      const briefOnly = objectiveBriefPatchAssignments(tx, briefPlan.patch);
      if (briefOnly.assignments.length > 0) {
        const briefRevision = existing.revision + 1;
        const written = await tx.run(
          `UPDATE objectives SET ${briefOnly.assignments.join(', ')}, revision = ?
             WHERE id = ? AND workspace_id = ? AND revision = ? AND deleted_at IS NULL`,
          [...briefOnly.params, briefRevision, id, workspaceId, existing.revision]
        );
        if (written.changes === 0) {
          throw new ServiceError(
            'The objective changed while this request ran. Reload it and try again.',
            'objective_conflict',
            409
          );
        }
        await recordChange(
          {
            entityType: 'objective',
            entityId: id,
            operation: 'update',
            entityRevision: briefRevision,
            projectId: existing.project_id,
            missionId: existing.mission_id,
            objectiveId: id,
            changedFields: objectiveBriefChangedFields(briefPlan.patch),
            workspaceId
          },
          tx
        );
      }
      const briefOnlyRow = (await tx.get(
        `SELECT o.*, m.display_id AS mission_display_id,
               ${OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION}
           FROM objectives o
           JOIN missions m ON m.id = o.mission_id
          WHERE o.id = ?`,
        [id]
      )) as ObjectiveRow;
      return { objective: toObjectiveDto(briefOnlyRow), warnings: briefPlan.warnings };
    }
    const briefAssignments = objectiveBriefPatchAssignments(tx, briefPlan.patch);
    fields.push(...briefAssignments.assignments);
    setParams.push(...briefAssignments.params);
    changed.push(
      ...objectiveBriefChangedFields(briefPlan.patch).filter(field => !changed.includes(field))
    );
    // A system-owned title for short instructions is written locally, in the
    // same statement; longer instructions leave a model title pending.
    if (briefPlan.titleDerived !== null) {
      const titleIndex = fields.indexOf('title = ?');
      if (titleIndex >= 0) {
        setParams[titleIndex] = briefPlan.titleDerived;
      } else {
        fields.push('title = ?');
        setParams.push(briefPlan.titleDerived);
        changed.push('title');
      }
    }

    const now = nowIso();
    const revision = existing.revision + 1;
    const reopening =
      body.state === 'draft' &&
      body.state !== existing.state &&
      OBJECTIVE_REOPENABLE_STATES.includes(existing.state);
    if (reopening) await lockMissionObjectiveQueue(tx, existing.mission_id);

    const written = await tx.run(
      `UPDATE objectives SET ${[...fields, 'updated_at = ?', 'revision = ?'].join(', ')}
         WHERE id = ? AND workspace_id = ?${expectedRevision !== undefined ? ' AND revision = ?' : ''}`,
      [
        ...setParams,
        now,
        revision,
        id,
        workspaceId,
        ...(expectedRevision !== undefined ? [expectedRevision] : [])
      ]
    );
    if (expectedRevision !== undefined && written.changes === 0) {
      const current = await readExisting(false);
      throw objectiveRevisionConflict(current ?? existing);
    }
    // Brief intent and its job commit together (ADR 0058).
    if (briefPlan.titleRequested || briefPlan.summaryRequested) {
      await enqueueObjectiveBriefComposeJob({ db: tx, workspaceId, objectiveId: id });
    }

    await recordChange(
      {
        entityType: 'objective',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        projectId: existing.project_id,
        missionId: existing.mission_id,
        objectiveId: id,
        changedFields: changed,
        workspaceId
      },
      tx
    );

    // A new run boundary changes which deliveries the mission summary may use:
    // every open item of the objective's earlier deliveries is superseded.
    if (changed.includes('reopened_at')) {
      await applyMissionItemSupersedeRules(tx, {
        objectiveId: id,
        attribution: await restChangeAttribution(workspaceId, tx, workspaceUserId),
        now
      });
      // A reopen starts a new narrative basis: earlier publication
      // opportunities are superseded and current prose becomes outdated.
      await advanceMissionNarrativeEvidence(tx, {
        mission: { id: existing.mission_id },
        reason: 'reopened',
        attribution: await restChangeAttribution(workspaceId, tx, workspaceUserId),
        now
      });
    }

    if (
      body.state !== undefined &&
      body.state !== existing.state &&
      (body.state === 'executing' || body.state === 'complete' || existing.state === 'executing')
    ) {
      // Entering execution may also need to *start* the activity; every other
      // transition only refreshes one that is already on screen.
      if (body.state === 'executing') {
        await enqueueLiveActivityStartForMission({
          db: tx,
          workspaceId,
          missionId: existing.mission_id,
          now
        });
        await emitNotification({
          db: tx,
          workspaceId,
          missionId: existing.mission_id,
          objectiveId: id,
          type: 'agent_started',
          now
        });
      } else {
        await enqueueLiveActivityRefreshForMission({
          db: tx,
          workspaceId,
          missionId: existing.mission_id,
          now
        });
      }
    }

    const disconnectingToQueue =
      (body.state === 'draft' || body.state === 'submitted') &&
      body.state !== existing.state &&
      // Active pipeline states a user can disconnect back to the next-up queue.
      isObjectiveStateIn(existing.state, PARALLEL_BLOCKING_OBJECTIVE_STATES);

    // When a user manually moves an objective out of the launch pipeline
    // (completing it, or disconnecting it back to draft/submitted),
    // the runner must stop seeing it: clear queued work and end open sessions.
    if (
      body.state !== undefined &&
      body.state !== existing.state &&
      (disconnectingToQueue || !LAUNCHABLE_OBJECTIVE_STATES.includes(body.state))
    ) {
      await dequeueObjective({
        objectiveId: id,
        projectId: existing.project_id,
        missionId: existing.mission_id,
        workspaceId,
        workspaceUserId,
        reason: body.state === 'complete' ? 'completed' : 'disconnected',
        newState: body.state,
        now,
        tx
      });
    }

    // A reopened objective returns to the head of the draft queue (coo:1274).
    // This runs after the dequeue above, which may have moved it to the end of
    // the mission while removing its Run Queue entry. Only the reopened row and
    // the queued rows trade their existing slots; launching, active and
    // complete rows keep their positions.
    if (reopening) {
      const missionRows = (await tx.all(
        `SELECT * FROM objectives
           WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [existing.mission_id, workspaceId]
      )) as ObjectiveRow[];
      const positionById = planReopenToQueueHead(missionRows, id);
      if (positionById.size > 0) {
        await applyObjectivePositionUpdates(tx, {
          workspaceId,
          missionId: existing.mission_id,
          projectId: existing.project_id,
          rows: missionRows,
          positionById,
          now
        });
        await syncRunQueueOrderFromMissionPositions(tx, existing.mission_id);
      }
    }

    // Translate the legacy REST and Protocol flag into a queue mutation.
    if (body.autoAdvance !== undefined) {
      if (body.autoAdvance) {
        await enqueueObjectiveAfterLastQueuedSibling(tx, existing.project_id, id, workspaceUserId);
      } else {
        await removeRunQueueEntryForObjective(tx, existing.project_id, id);
      }
    }

    // Fixing what a hold was waiting on — assigning an agent, writing the
    // instructions, moving the objective back into a launchable state, pointing
    // it at a connected resource — has to ask for a tick. Without this the
    // dispatcher only noticed on the next 60 s sweep, so the queue looked stuck
    // for a minute after the user had already done the thing it asked for.
    if (RUN_QUEUE_DISPATCH_FIELDS.some(field => changed.includes(field))) {
      const liveEntry = await tx.get<{ id: string }>(
        'SELECT id FROM run_queue_entries WHERE project_id = ? AND objective_id = ? AND deleted_at IS NULL',
        [existing.project_id, id]
      );
      if (liveEntry) await enqueueRunQueueDispatch(tx, existing.project_id, workspaceId);
    }

    const row = (await tx.get(
      `SELECT o.*, m.display_id AS mission_display_id,
               ${OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION}
         FROM objectives o
         JOIN missions m ON m.id = o.mission_id
        WHERE o.id = ?`,
      [id]
    )) as ObjectiveRow;
    return { objective: toObjectiveDto(row), warnings: briefPlan.warnings };
  });
}

export async function updateObjective(
  id: string,
  body: UpdateObjectiveBody,
  options: UpdateObjectiveOptions = {}
): Promise<ObjectiveDto> {
  // A generated title or summary, when the write asks for one, is a durable
  // brief job enqueued inside the transaction (ADR 0058).
  return (await updateObjectiveTx(id, body, options)).objective;
}

/**
 * `updateObjective` plus the brief warnings of the write (for example an agent
 * summary refused because a person removed the summary). Protocol and
 * hosted MCP surface these; REST callers are people and never receive one.
 */
export async function updateObjectiveWithWarnings(
  id: string,
  body: UpdateObjectiveBody,
  options: UpdateObjectiveOptions = {}
): Promise<ObjectiveUpdateResult> {
  return updateObjectiveTx(id, body, options);
}

/**
 * Summarize / Regenerate / Retry (ADR 0057, 0059). Durable intent plus a brief
 * job in one transaction; the worker writes the summary later. Allowed in every
 * objective state. A person's Summarize or Regenerate is the only operation
 * that clears removal suppression; an agent request while suppressed is
 * refused (409 `summary_suppressed`).
 */
export async function requestObjectiveSummary(
  idRef: string,
  body: { mode?: unknown },
  options: UpdateObjectiveOptions = {}
): Promise<ObjectiveDto> {
  const mode = body?.mode;
  if (mode !== 'summarize' && mode !== 'regenerate' && mode !== 'retry') {
    throw new ApiError(
      400,
      'mode must be summarize, regenerate or retry',
      undefined,
      'validation_error'
    );
  }
  return requireDatabaseClient().transaction(async tx => {
    const { workspaceId, workspaceUserId, objectiveId } = await requireObjectivePermission({
      objectiveId: idRef,
      permission: PERMISSIONS.OBJECTIVE_UPDATE,
      db: tx
    });
    const ctx = await buildWebappServiceContextForWorkspace(workspaceId, tx, workspaceUserId);
    await requestObjectiveSummaryGeneration({
      ctx: { ...ctx, origin: options.origin ?? { kind: 'human' } },
      objectiveId,
      mode: mode as ObjectiveSummaryGenerationMode
    });
    const row = (await tx.get(
      `SELECT o.*, m.display_id AS mission_display_id,
               ${OBJECTIVE_QUEUE_MEMBERSHIP_PROJECTION}
         FROM objectives o
         JOIN missions m ON m.id = o.mission_id
        WHERE o.id = ?`,
      [objectiveId]
    )) as ObjectiveRow;
    return toObjectiveDto(row);
  });
}

export async function deleteObjective(idRef: string): Promise<void> {
  await deleteObjectives([idRef]);
}

// ---- Profile -------------------------------------------------------------
//
// This build runs as a single trusted local operator, so "the profile" is the
// operator's row in the `profiles` table. The avatar URL has no dedicated
// column in the core schema, so it lives in `profiles.metadata_json.avatarUrl`.

interface UserRow {
  id: string;
  kind: string;
  display_name: string;
  handle: string | null;
  email: string | null;
  metadata_json: string;
  created_at: string;
  revision: number;
}

/**
 * Resolve the caller's `profiles` row: the authenticated profile — or the one
 * behind the attributed workspace member. Only a caller with neither, and with
 * no authenticated request snapshot (the loopback local operator on a fresh
 * install, or a direct-service caller), falls back to the oldest active human
 * user. A resolved profile whose row is missing or deleted never falls back.
 */
async function loadOperatorUserRow(db: DatabaseClient = requireDatabaseClient()): Promise<UserRow> {
  // Session and USER_TOKEN requests authenticate a profile without attributing
  // an ambient workspace member, so the authenticated profile is the authority.
  // The oldest-profile fallback (inside the helper) exists only for the
  // loopback/local operator and direct-service callers, which never establish
  // a snapshot; letting it answer for an authenticated caller would hand them
  // another account.
  const profileId = await resolveCallerProfileIdOrLoopbackOperator(db);
  const row = (await db.get(
    `SELECT p.id, p.kind, p.display_name, p.handle, p.email,
              p.metadata_json, p.created_at, p.revision
         FROM profiles p
        WHERE p.id = ? AND p.deleted_at IS NULL`,
    [profileId]
  )) as UserRow | undefined;
  if (!row) throw new ApiError(404, 'Profile not found');
  return row;
}

async function toProfileDto(row: UserRow): Promise<ProfileDto> {
  const authorized = getAuthorizedWorkspacesContext();
  const roles = authorized
    ? [...new Set(authorized.workspaces.flatMap(workspace => workspace.roleKeys))].sort()
    : await loadActorRoles({
        workspaceId: getImplicitWorkspaceIdOrNull() ?? '',
        workspaceUserId: getActorWorkspaceUserId()
      });
  return {
    userId: row.id,
    displayName: row.display_name,
    handle: row.handle,
    email: row.email,
    avatarUrl: avatarUrlFromProfileMetadata(row.metadata_json),
    agentInstructions: agentInstructionsFromProfileMetadata(row.metadata_json),
    editorScheme: editorSchemeFromProfileMetadata(row.metadata_json),
    kind: row.kind,
    authProvider: 'better-auth',
    roles,
    createdAt: row.created_at
  };
}

export async function getProfile(): Promise<ProfileDto> {
  return toProfileDto(await loadOperatorUserRow());
}

const DEFAULT_PROJECT_PREFERENCE_NAMESPACE = 'overlord';
const DEFAULT_PROJECT_PREFERENCE_KEY = 'defaultProject';

type ProjectPreferenceRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  workspace_user_id: string;
  preferences_json: string;
  revision: number;
};

function hasDefaultProjectMarker(preferences: Record<string, unknown>): boolean {
  const namespace = preferences[DEFAULT_PROJECT_PREFERENCE_NAMESPACE];
  return (
    namespace !== null &&
    typeof namespace === 'object' &&
    !Array.isArray(namespace) &&
    (namespace as Record<string, unknown>)[DEFAULT_PROJECT_PREFERENCE_KEY] === true
  );
}

function withDefaultProjectMarker(
  preferences: Record<string, unknown>,
  isDefault: boolean
): Record<string, unknown> {
  const next = { ...preferences };
  const existingNamespace = next[DEFAULT_PROJECT_PREFERENCE_NAMESPACE];
  const namespace =
    existingNamespace !== null &&
    typeof existingNamespace === 'object' &&
    !Array.isArray(existingNamespace)
      ? { ...(existingNamespace as Record<string, unknown>) }
      : {};
  if (isDefault) namespace[DEFAULT_PROJECT_PREFERENCE_KEY] = true;
  else delete namespace[DEFAULT_PROJECT_PREFERENCE_KEY];
  if (Object.keys(namespace).length === 0) delete next[DEFAULT_PROJECT_PREFERENCE_NAMESPACE];
  else next[DEFAULT_PROJECT_PREFERENCE_NAMESPACE] = namespace;
  return next;
}

async function listProjectPreferenceRowsForProfile(
  profileId: string,
  db: DatabaseClient
): Promise<ProjectPreferenceRow[]> {
  return (await db.all(
    `SELECT pup.id, pup.workspace_id, pup.project_id, pup.workspace_user_id,
            pup.preferences_json, pup.revision
       FROM project_user_preferences pup
       JOIN workspace_users wu
         ON wu.id = pup.workspace_user_id
        AND wu.profile_id = ?
        AND wu.status = 'active'
        AND wu.deleted_at IS NULL
       JOIN workspaces w ON w.id = pup.workspace_id AND w.deleted_at IS NULL
      WHERE pup.deleted_at IS NULL`,
    [profileId]
  )) as ProjectPreferenceRow[];
}

/**
 * Read the account-wide default-project marker. A marker is navigation state,
 * not authority: an archived, deleted, or no-longer-readable project returns
 * `null` without mutating the stored preference.
 */
export async function getDefaultProjectPreference(): Promise<DefaultProjectPreferenceDto> {
  const db = requireDatabaseClient();
  const profileId = await resolveActiveProfileId(db);
  if (!profileId) return { projectId: null };
  const rows = await listProjectPreferenceRowsForProfile(profileId, db);
  for (const row of rows) {
    if (!hasDefaultProjectMarker(parseMetadataJson(row.preferences_json))) continue;
    const project = await db.get<{ id: string }>(
      `SELECT p.id
         FROM projects p
         JOIN workspace_users wu
           ON wu.id = ?
          AND wu.workspace_id = p.workspace_id
          AND wu.profile_id = ?
          AND wu.status = 'active'
          AND wu.deleted_at IS NULL
        WHERE p.id = ? AND p.workspace_id = ? AND p.status = 'active' AND p.deleted_at IS NULL`,
      [row.workspace_user_id, profileId, row.project_id, row.workspace_id]
    );
    if (project) return { projectId: project.id };
  }
  return { projectId: null };
}

async function updateDefaultProjectPreference(
  projectId: string
): Promise<DefaultProjectPreferenceDto> {
  return requireDatabaseClient().transaction(async tx => {
    const profileId = await resolveActiveProfileId(tx);
    if (!profileId) throw new ApiError(401, 'Authentication required');

    const selectedScope = await requireProjectPermission({
      projectId,
      permission: PERMISSIONS.PROJECT_READ,
      db: tx
    });
    const activeProject = await tx.get<{ id: string }>(
      `SELECT id FROM projects
        WHERE id = ? AND workspace_id = ? AND status = 'active' AND deleted_at IS NULL`,
      [projectId, selectedScope.workspaceId]
    );
    if (!activeProject) throw new ApiError(404, 'Project not found');

    const now = nowIso();
    const rows = await listProjectPreferenceRowsForProfile(profileId, tx);
    const selectedRow = rows.find(
      row => row.project_id === projectId && row.workspace_user_id === selectedScope.workspaceUserId
    );

    for (const row of rows) {
      const shouldBeDefault = row.id === selectedRow?.id;
      const preferences = parseMetadataJson(row.preferences_json);
      if (hasDefaultProjectMarker(preferences) === shouldBeDefault) continue;
      await tx.run(
        `UPDATE project_user_preferences
            SET preferences_json = ?, updated_at = ?, revision = revision + 1
          WHERE id = ? AND revision = ?`,
        [
          JSON.stringify(withDefaultProjectMarker(preferences, shouldBeDefault)),
          now,
          row.id,
          row.revision
        ]
      );
    }

    if (!selectedRow) {
      await tx.run(
        `INSERT INTO project_user_preferences
           (id, workspace_id, project_id, workspace_user_id, preferences_json,
            created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId(),
          selectedScope.workspaceId,
          projectId,
          selectedScope.workspaceUserId,
          JSON.stringify(withDefaultProjectMarker({}, true)),
          now,
          now,
          1
        ]
      );
    }

    return { projectId };
  });
}

export async function setDefaultProjectPreference(
  projectId: string
): Promise<DefaultProjectPreferenceDto> {
  const normalized = projectId.trim();
  if (!normalized) throw new ApiError(400, 'projectId is required');
  return updateDefaultProjectPreference(normalized);
}

export async function updateProfile(body: UpdateProfileBody): Promise<ProfileDto> {
  await requireDatabaseClient().transaction(async tx => {
    const existing = await loadOperatorUserRow(tx);

    const fields: string[] = [];
    const setParams: unknown[] = [];
    const changed: string[] = [];
    // `metadata_json` may be updated by several body fields; track its value and a
    // single placeholder so repeated edits compose instead of clobbering.
    let metadataJson: string | undefined;
    const setMetadata = (value: string): void => {
      metadataJson = value;
      if (!changed.includes('metadata_json')) changed.push('metadata_json');
    };

    if (body.displayName !== undefined) {
      const displayName = body.displayName.trim();
      if (!displayName) throw new ApiError(400, 'Display name cannot be empty');
      fields.push('display_name = ?');
      setParams.push(displayName);
      changed.push('display_name');
    }
    // `handle` is not directly editable: it mirrors the Better Auth account
    // name via the auth→profiles bridge trigger.
    // `email` is likewise not directly editable here: it is the primary
    // identifier and mirrors the Better Auth account email via the
    // auth→profiles bridge trigger. Email is changed through the Auth surface
    // (Account settings), not this profile patch.
    if (body.avatarUrl !== undefined) {
      const avatarUrl = body.avatarUrl?.trim() || null;
      // Accept absolute http(s) URLs or a server-relative path (e.g. an image
      // uploaded through the core upload service: `/api/storage/user-images/…`).
      if (avatarUrl && !/^(https?:\/\/|\/)/i.test(avatarUrl)) {
        throw new ApiError(400, 'Avatar URL must be an http(s) URL or an uploaded image path');
      }
      setMetadata(
        mergeProfileMetadataJson({
          metadataJson: existing.metadata_json,
          avatarUrl
        })
      );
    }
    if (body.agentInstructions !== undefined) {
      setMetadata(
        mergeProfileMetadataJson({
          metadataJson: metadataJson ?? existing.metadata_json,
          agentInstructions: body.agentInstructions
        })
      );
    }
    if (body.editorScheme !== undefined) {
      setMetadata(
        mergeProfileMetadataJson({
          metadataJson: metadataJson ?? existing.metadata_json,
          editorScheme: body.editorScheme
        })
      );
    }
    if (metadataJson !== undefined) {
      fields.push('metadata_json = ?');
      setParams.push(metadataJson);
    }
    if (fields.length === 0) return;

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE profiles SET ${fields.join(', ')}, updated_at = ?, revision = ?
       WHERE id = ?`,
      [...setParams, now, revision, existing.id]
    );

    const authorized = getAuthorizedWorkspacesContext();
    const implicitWorkspaceId = getImplicitWorkspaceIdOrNull();
    const changeScopes = authorized?.workspaces.length
      ? authorized.workspaces.map(workspace => ({
          workspaceId: workspace.workspaceId,
          workspaceUserId: workspace.workspaceUserId
        }))
      : implicitWorkspaceId
        ? [
            {
              workspaceId: implicitWorkspaceId,
              workspaceUserId: getActorWorkspaceUserId()
            }
          ]
        : [];
    for (const scope of changeScopes) {
      await recordChange(
        {
          entityType: 'profile',
          entityId: existing.id,
          operation: 'update',
          entityRevision: revision,
          changedFields: changed,
          workspaceId: scope.workspaceId,
          actorWorkspaceUserId: scope.workspaceUserId
        },
        tx
      );
    }
  });

  return getProfile();
}

// ---- User tokens ---------------------------------------------------------
//
// `USER_TOKEN`s are long-lived credentials an authenticated user can mint for
// CLI, agent, runner, and future API use (see
// auth/docs/07-user-token-authentication.md). A token authenticates the user
// profile across workspaces; authorization is resolved from the active workspace
// membership on each request. We store only a hash of the secret plus a
// non-secret display prefix; the raw secret is returned exactly once at creation
// and never persisted or shown again. Secret format, hashing, and scope-grant
// reads live in `@overlord/auth` (the Auth Layer owns token creation and hash
// storage per contract/authorization.md); this module owns persistence and lifecycle state.

const USER_TOKEN_COLUMNS =
  'id, label, scope, token_prefix, status, expires_at, last_used_at, revoked_at, created_at';

interface UserTokenRow {
  id: string;
  label: string;
  scope: TokenScope;
  token_prefix: string;
  status: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface UserTokenMutableRow {
  id: string;
  workspace_id: string | null;
  workspace_user_id: string | null;
  status: string;
  revision: number;
}

interface OperatorIdentity {
  userId: string;
  workspaceUserId: string | null;
}

async function toUserTokenDto(db: DatabaseClient, row: UserTokenRow): Promise<UserTokenDto> {
  const scopeGrants = await listActiveTokenScopeGrants(db, row.id);
  const projects = await db.all<{ id: string; name: string }>(
    `SELECT p.id, p.name FROM user_token_projects utp
     JOIN projects p ON p.id = utp.project_id AND p.deleted_at IS NULL
     WHERE utp.token_id = ? ORDER BY p.name`,
    [row.id]
  );
  return {
    id: row.id,
    label: row.label,
    tokenPrefix: row.token_prefix,
    status: row.status as UserTokenDto['status'],
    scope: row.scope,
    scopeGrants,
    projects,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at
  };
}

/**
 * Resolve the global user id that owns tokens plus the caller's active
 * workspace membership for audit attribution. Session and USER_TOKEN requests
 * carry no ambient workspace member, so the authenticated profile is the
 * authority; the operator-row fallback only serves the loopback/local and
 * direct-service callers that never establish one.
 */
async function loadOperatorIdentity(db: DatabaseClient): Promise<OperatorIdentity> {
  const user = await loadOperatorUserRow(db);
  return { userId: user.id, workspaceUserId: getActorWorkspaceUserId() };
}

interface TokenIssuanceConsent {
  /** Null only for a bootstrap/loopback caller; resolved from the issuance workspace. */
  organizationId: string | null;
  allWorkspaces: boolean;
  workspaceIds: string[];
  issuanceWorkspaceId: string;
  issuanceWorkspaceUserId: string;
}

/**
 * Consent for a token the signed-in user mints for themselves — `ovld login`
 * and the settings page. There is no third party to narrow access for, so the
 * token consents to every current and future workspace in the caller's
 * organization: `USER_TOKEN`s authenticate the account, and every request still
 * intersects that consent with live membership and per-workspace RBAC, so
 * joining or leaving a workspace takes effect immediately without reissuing the
 * token. Third-party OAuth clients pass explicit `consent` instead and are
 * narrowed to whatever the approval screen selected.
 *
 * The issuance workspace is audit attribution only — never an authorization
 * input — so a deterministic pick from the authorized snapshot is enough; the
 * route's `requireAnyWorkspacePermission` is the gate.
 */
function selfIssuedTokenConsent(): TokenIssuanceConsent {
  const authorized = getAuthorizedWorkspacesContext();
  if (authorized) {
    const issuance = [...authorized.workspaces].sort((a, b) =>
      a.workspaceId.localeCompare(b.workspaceId)
    )[0];
    if (!issuance) {
      throw new ApiError(409, 'No workspace membership is available for token issuance');
    }
    return {
      organizationId: authorized.organizationId,
      allWorkspaces: true,
      workspaceIds: [],
      issuanceWorkspaceId: issuance.workspaceId,
      issuanceWorkspaceUserId: issuance.workspaceUserId
    };
  }
  const workspaceId = getImplicitWorkspaceIdOrNull();
  const workspaceUserId = getActorWorkspaceUserId();
  if (!workspaceId || !workspaceUserId) {
    throw new ApiError(409, 'No workspace membership is available for token issuance');
  }
  return {
    organizationId: null,
    allWorkspaces: true,
    workspaceIds: [],
    issuanceWorkspaceId: workspaceId,
    issuanceWorkspaceUserId: workspaceUserId
  };
}

async function loadUserTokenForUpdate(
  db: DatabaseClient,
  id: string
): Promise<UserTokenMutableRow> {
  const { userId } = await loadOperatorIdentity(db);
  const row = (await db.get(
    `SELECT id, workspace_id, workspace_user_id, status, revision FROM user_tokens
         WHERE id = ? AND profile_id = ? AND deleted_at IS NULL`,
    [id, userId]
  )) as UserTokenMutableRow | undefined;
  if (!row) throw new ApiError(404, 'Token not found');
  return row;
}

async function reloadUserToken(db: DatabaseClient, id: string): Promise<UserTokenRow> {
  return (await db.get(`SELECT ${USER_TOKEN_COLUMNS} FROM user_tokens WHERE id = ?`, [
    id
  ])) as UserTokenRow;
}

export async function listUserTokens(): Promise<UserTokenDto[]> {
  const client = requireDatabaseClient();
  const { userId } = await loadOperatorIdentity(client);
  const rows = (await client.all(
    `SELECT ${USER_TOKEN_COLUMNS} FROM user_tokens
         WHERE profile_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC`,
    [userId]
  )) as UserTokenRow[];
  return Promise.all(rows.map(row => toUserTokenDto(client, row)));
}

export async function createUserToken(
  body: CreateUserTokenBody,
  consent?: {
    organizationId: string;
    allWorkspaces: boolean;
    workspaceIds: string[];
    issuanceWorkspaceId: string;
    issuanceWorkspaceUserId: string;
  }
): Promise<CreateUserTokenResultDto> {
  return requireDatabaseClient().transaction(async tx => {
    const label = body.label?.trim();
    if (!label) throw new ApiError(400, 'Token label cannot be empty');

    // Expiry resolution: an explicit value is validated and used; an explicit
    // `null` opts out (non-expiring); omitting the field defaults to 90 days so a
    // forgotten leaked token stops working on its own (security audit 2026-06-18).
    let expiresAt: string | null = null;
    if (body.expiresAt === undefined) {
      expiresAt = new Date(
        Date.now() + DEFAULT_USER_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000
      ).toISOString();
    } else if (body.expiresAt !== null && String(body.expiresAt).trim()) {
      const parsed = new Date(body.expiresAt);
      if (Number.isNaN(parsed.getTime())) throw new ApiError(400, 'Expiry must be a valid date');
      if (parsed.getTime() <= Date.now()) throw new ApiError(400, 'Expiry must be in the future');
      expiresAt = parsed.toISOString();
    }

    const scope: TokenScope = body.scope ?? 'full';
    if (scope !== 'full' && scope !== 'mission_lifecycle' && scope !== 'project_automation') {
      throw new ApiError(400, `Unknown token scope: ${String(scope)}`);
    }
    const scopeGrants = scopeGrantsForPreset(scope);
    const suppliedProjectIds = body.projectIds;
    if (scope !== 'project_automation' && suppliedProjectIds !== undefined) {
      throw new ApiError(400, 'Project selection is only available for project automation tokens');
    }
    if (
      scope === 'project_automation' &&
      (!Array.isArray(suppliedProjectIds) ||
        suppliedProjectIds.length === 0 ||
        suppliedProjectIds.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) ||
        new Set(suppliedProjectIds).size !== suppliedProjectIds.length)
    ) {
      throw new ApiError(400, 'Select one or more unique project IDs');
    }

    // An OAuth client supplies the consent its approval screen collected; a
    // token the user mints for themselves consents to their whole organization.
    let issuance: TokenIssuanceConsent = consent ?? selfIssuedTokenConsent();
    if (scope === 'project_automation') {
      if (consent) throw new ApiError(400, 'OAuth consent cannot issue project automation tokens');
      const workspaceIds = new Set<string>();
      for (const projectId of suppliedProjectIds!) {
        const project = await tx.get<{ workspace_id: string }>(
          `SELECT workspace_id FROM projects WHERE id = ? AND deleted_at IS NULL`,
          [projectId]
        );
        if (!project) throw new ApiError(404, 'Project not found');
        await requireProjectPermission({ projectId, permission: PERMISSIONS.PROJECT_READ, db: tx });
        await requireProjectPermission({
          projectId,
          permission: PERMISSIONS.MISSION_CREATE,
          db: tx
        });
        workspaceIds.add(project.workspace_id);
      }
      issuance = { ...issuance, allWorkspaces: false, workspaceIds: [...workspaceIds] };
    }
    const { userId } = await loadOperatorIdentity(tx);
    if (!userId) throw new ApiError(401, 'Authentication required');
    const workspaceUserId = issuance.issuanceWorkspaceUserId;
    const workspaceId = issuance.issuanceWorkspaceId;
    const workspace = await tx.get<{ organization_id: string }>(
      `SELECT organization_id FROM workspaces WHERE id = ? AND deleted_at IS NULL`,
      [workspaceId]
    );
    if (!workspace) throw new ApiError(409, 'Active workspace no longer exists');
    const organizationId = issuance.organizationId ?? workspace.organization_id;
    if (workspace.organization_id !== organizationId) {
      throw new ApiError(400, 'Token consent organization does not match its issuance workspace');
    }
    if (!issuance.allWorkspaces && issuance.workspaceIds.length === 0) {
      throw new ApiError(400, 'Explicit token consent requires at least one workspace');
    }
    if (!issuance.allWorkspaces) {
      for (const consentedWorkspaceId of issuance.workspaceIds) {
        const consentedWorkspace = await tx.get<{ organization_id: string }>(
          `SELECT organization_id FROM workspaces WHERE id = ? AND deleted_at IS NULL`,
          [consentedWorkspaceId]
        );
        if (!consentedWorkspace || consentedWorkspace.organization_id !== organizationId) {
          throw new ApiError(400, 'Token consent workspaces must belong to its organization');
        }
      }
    }

    // Token prefixes are display/lookup metadata owned by the profile; retry on
    // the rare per-user clash.
    let generated: ReturnType<typeof generateUserTokenSecret> | null = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateUserTokenSecret();
      const clash = await tx.get(
        'SELECT 1 FROM user_tokens WHERE profile_id = ? AND token_prefix = ?',
        [userId, candidate.prefix]
      );
      if (!clash) {
        generated = candidate;
        break;
      }
    }
    if (!generated) throw new ApiError(409, 'Could not allocate a unique token prefix; try again');

    const id = newId();
    const now = nowIso();
    await tx.run(
      `INSERT INTO user_tokens (
         id, workspace_id, organization_id, all_workspaces, profile_id, workspace_user_id, label, scope,
         token_prefix, token_hash, hash_algorithm, status, expires_at,
         last_used_context_json, metadata_json, created_at, updated_at, revision
       ) VALUES (?, ?, ?, false, ?, ?, ?, ?, ?, ?, ?, 'active', ?, '{}', '{}', ?, ?, 1)`,
      [
        id,
        workspaceId,
        organizationId,
        userId,
        workspaceUserId,
        label,
        scope,
        generated.prefix,
        generated.hash,
        USER_TOKEN_HASH_ALGORITHM,
        expiresAt,
        now,
        now
      ]
    );

    if (issuance.allWorkspaces) {
      await tx.run(`UPDATE user_tokens SET all_workspaces = true WHERE id = ?`, [id]);
    } else {
      for (const consentedWorkspaceId of issuance.workspaceIds) {
        await tx.run(
          `INSERT INTO user_token_workspaces (token_id, workspace_id, created_at)
           VALUES (?, ?, ?)`,
          [id, consentedWorkspaceId, now]
        );
      }
    }

    if (scope === 'project_automation') {
      for (const projectId of suppliedProjectIds!) {
        await tx.run(
          `INSERT INTO user_token_projects (token_id, project_id, created_at) VALUES (?, ?, ?)`,
          [id, projectId, now]
        );
      }
    }

    // A `full` token carries no scope rows (no token-level restriction). A scoped
    // token persists one grant pattern per row; auth-time enforcement intersects
    // these with the creating user's role grants.
    for (const permission of scopeGrants) {
      await tx.run(
        `INSERT INTO user_token_scopes (
         id, workspace_id, token_id, permission, resource_type, resource_id,
         created_at, updated_at, revision
       ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 1)`,
        [newId(), workspaceId, id, permission, now, now]
      );
    }

    await recordChange(
      {
        entityType: 'user_token',
        entityId: id,
        operation: 'insert',
        entityRevision: 1,
        workspaceId,
        actorWorkspaceUserId: workspaceUserId
      },
      tx
    );

    return {
      token: await toUserTokenDto(tx, await reloadUserToken(tx, id)),
      secret: generated.secret
    };
  });
}

export async function renameUserToken(
  id: string,
  body: UpdateUserTokenBody
): Promise<UserTokenDto> {
  return requireDatabaseClient().transaction(async tx => {
    const existing = await loadUserTokenForUpdate(tx, id);
    if (!existing.workspace_id) throw new ApiError(409, 'Token has no issuance workspace');
    const label = body.label?.trim();
    if (!label) throw new ApiError(400, 'Token label cannot be empty');

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE user_tokens SET label = ?, updated_at = ?, revision = ?
         WHERE id = ? AND profile_id = ?`,
      [label, now, revision, id, (await loadOperatorIdentity(tx)).userId]
    );

    await recordChange(
      {
        entityType: 'user_token',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        changedFields: ['label'],
        workspaceId: existing.workspace_id
      },
      tx
    );

    return toUserTokenDto(tx, await reloadUserToken(tx, id));
  });
}

export async function revokeUserToken(id: string): Promise<UserTokenDto> {
  return requireDatabaseClient().transaction(async tx => {
    const existing = await loadUserTokenForUpdate(tx, id);
    if (!existing.workspace_id) throw new ApiError(409, 'Token has no issuance workspace');
    // Revocation is idempotent: revoking an already-revoked token is a no-op.
    if (existing.status === 'revoked') return toUserTokenDto(tx, await reloadUserToken(tx, id));

    const { userId } = await loadOperatorIdentity(tx);
    const workspaceUserId = await findActiveMembershipId(existing.workspace_id, userId, tx);
    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE user_tokens
        SET status = 'revoked', revoked_at = ?,
            revoked_by_workspace_user_id = ?,
            updated_at = ?, revision = ?
      WHERE id = ? AND profile_id = ?`,
      [now, workspaceUserId, now, revision, id, userId]
    );

    await recordChange(
      {
        entityType: 'user_token',
        entityId: id,
        operation: 'update',
        entityRevision: revision,
        changedFields: ['status', 'revoked_at'],
        workspaceId: existing.workspace_id,
        actorWorkspaceUserId: workspaceUserId
      },
      tx
    );

    return toUserTokenDto(tx, await reloadUserToken(tx, id));
  });
}

/**
 * Remove a token only after it has been revoked. The row remains a soft-delete
 * tombstone for audit and sync, while listUserTokens filters it from settings.
 */
export async function deleteRevokedUserToken(id: string): Promise<void> {
  await requireDatabaseClient().transaction(async tx => {
    const existing = await loadUserTokenForUpdate(tx, id);
    if (!existing.workspace_id) throw new ApiError(409, 'Token has no issuance workspace');
    if (existing.status !== 'revoked') {
      throw new ApiError(409, 'Only revoked tokens can be deleted');
    }

    const { userId } = await loadOperatorIdentity(tx);
    const now = nowIso();
    const revision = existing.revision + 1;
    const result = await tx.run(
      `UPDATE user_tokens
          SET deleted_at = ?, updated_at = ?, revision = ?
        WHERE id = ? AND profile_id = ? AND deleted_at IS NULL AND revision = ?`,
      [now, now, revision, id, userId, existing.revision]
    );
    if (result.changes !== 1) throw new ApiError(409, 'Token changed; refresh and try again');

    await recordChange(
      {
        entityType: 'user_token',
        entityId: id,
        operation: 'delete',
        entityRevision: revision,
        changedFields: ['deleted_at'],
        workspaceId: existing.workspace_id
      },
      tx
    );
  });
}

export async function revokeUserTokenSecret(rawToken: string): Promise<boolean> {
  if (!rawToken.startsWith(USER_TOKEN_PREFIX)) return false;
  const tokenHash = hashUserTokenSecret(rawToken);

  return requireDatabaseClient().transaction(async tx => {
    const existing = (await tx.get(
      `SELECT id, workspace_id, workspace_user_id, status, revision
         FROM user_tokens
        WHERE token_hash = ? AND deleted_at IS NULL
        LIMIT 1`,
      [tokenHash]
    )) as
      | {
          id: string;
          workspace_id: string;
          workspace_user_id: string | null;
          status: string;
          revision: number;
        }
      | undefined;

    if (!existing || existing.status === 'revoked') return false;

    const now = nowIso();
    const revision = existing.revision + 1;
    await tx.run(
      `UPDATE user_tokens
        SET status = 'revoked', revoked_at = ?,
            revoked_by_workspace_user_id = COALESCE(?, revoked_by_workspace_user_id),
            updated_at = ?, revision = ?
      WHERE id = ? AND revision = ?`,
      [now, existing.workspace_user_id, now, revision, existing.id, existing.revision]
    );

    await recordChange(
      {
        entityType: 'user_token',
        entityId: existing.id,
        operation: 'update',
        entityRevision: revision,
        changedFields: ['status', 'revoked_at'],
        workspaceId: existing.workspace_id,
        actorWorkspaceUserId: existing.workspace_user_id
      },
      tx
    );

    return true;
  });
}

/** The name of a live (not deleted) project, or null when it is gone. Reads the one row by id. */
export async function readLiveProjectName(
  db: DatabaseClient,
  projectId: string
): Promise<string | null> {
  const row = await db.get<{ name: string }>(
    'SELECT name FROM projects WHERE id = ? AND deleted_at IS NULL',
    [projectId]
  );
  return row?.name ?? null;
}

/** The display id and title of a mission, for labelling a scope; null when the row is gone. */
export async function readMissionLabel(
  db: DatabaseClient,
  missionId: string
): Promise<{ displayId: string; title: string } | null> {
  const row = await db.get<{ display_id: string; title: string }>(
    'SELECT display_id, title FROM missions WHERE id = ?',
    [missionId]
  );
  return row ? { displayId: row.display_id, title: row.title } : null;
}
