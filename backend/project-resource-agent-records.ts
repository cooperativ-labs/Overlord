/**
 * What Overlord's own records say about agent activity on a project resource
 * checkout (ADRs 0119–0120): the paths and worktrees active agent sessions
 * protect from writes, and the ledger rows and branches that may attribute a
 * checkout's changes to missions.
 */
import { formatObjectiveDisplayId } from '@overlord/contract';

import type { ServiceContext } from '../packages/core/service/context.ts';
import { isSafeRefName } from '../packages/core/service/local-target/project-history-git.ts';
import type { AgentWorktree } from '../packages/core/service/local-target/project-resource-branch-git.ts';
import type {
  AttributionCandidates,
  BranchAttributionCandidate,
  LedgerAttributionCandidate
} from '../packages/core/service/local-target/project-resource-conflict-git.ts';
import type { AgentEditedPath } from '../packages/core/service/local-target/project-resource-sync-git.ts';
import { asRecord, parseMetadataJson } from '../packages/core/service/records.ts';
import { sqlPlaceholders } from '../packages/core/service/util.ts';

/** Agent sessions shown to the runner for one change, at most. */
const AGENT_SESSION_LIMIT = 500;
/** Paths shown to the runner as edited by active agents, at most. */
const AGENT_PATH_LIMIT = 2_000;
/** An agent session with no heartbeat for this long no longer protects its paths. */
const AGENT_SESSION_ACTIVE_MS = 2 * 60 * 60 * 1000;
/** Ledger rows and prepared branches shown to the runner for one attribution read, at most. */
const ATTRIBUTION_LEDGER_LIMIT = 2_000;
const ATTRIBUTION_BRANCH_LIMIT = 200;

/**
 * The one active-session rule, for an `agent_sessions` row aliased `s`: it is
 * neither deleted nor ended, and was seen (heartbeat, else update) at or after
 * activeSince(), bound to its one `?`. The ledger queries put the first half in
 * their join to `s` and the second in their WHERE, so the rule is two fragments.
 */
const SESSION_OPEN = 's.deleted_at IS NULL AND s.ended_at IS NULL';
const SESSION_SEEN_SINCE = 'COALESCE(s.last_heartbeat_at, s.updated_at) >= ?';

/** The cut-off bound to SESSION_SEEN_SINCE. */
function activeSince() {
  return new Date(Date.now() - AGENT_SESSION_ACTIVE_MS).toISOString();
}

/** The objective display id (`coo:12.k7xm`) of a row's mission and objective. */
function ownerDisplayId(row: { display_id: string; display_key: string }) {
  return formatObjectiveDisplayId({
    missionDisplayId: row.display_id,
    displayKey: row.display_key
  });
}

/**
 * Paths that active agent sessions on this resource have edited (the objective
 * change ledger, `changed_files`). A pull stops before touching any of them.
 */
export async function agentEditedPaths(
  ctx: ServiceContext,
  projectId: string,
  resourceId: string
): Promise<AgentEditedPath[]> {
  const rows = (await ctx.db.all(
    `SELECT cf.file_path, m.display_id, o.display_key
       FROM changed_files cf
       JOIN agent_sessions s
         ON s.id = cf.session_id AND s.workspace_id = cf.workspace_id
        AND ${SESSION_OPEN}
       JOIN objectives o ON o.id = cf.objective_id AND o.deleted_at IS NULL
       JOIN missions m ON m.id = cf.mission_id
      WHERE cf.workspace_id = ? AND cf.project_id = ? AND cf.resource_id = ?
        AND cf.deleted_at IS NULL
        AND ${SESSION_SEEN_SINCE}
      ORDER BY cf.last_observed_at DESC
      LIMIT ${AGENT_PATH_LIMIT}`,
    [ctx.workspace.id, projectId, resourceId, activeSince()]
  )) as Array<{ file_path: string; display_id: string; display_key: string }>;
  const seen = new Map<string, AgentEditedPath>();
  for (const row of rows) {
    if (!seen.has(row.file_path)) {
      seen.set(row.file_path, {
        path: row.file_path,
        owner: ownerDisplayId(row)
      });
    }
  }
  return [...seen.values()];
}

/**
 * Where active agent sessions in this project work on the owning target (ADR
 * 0119): the working directory and branch Overlord prepared for each launched
 * session, and, for a session the change ledger ties to this resource without
 * a known directory, a null path that the runner counts against the resource's
 * own checkout. Branch and worktree changes refuse to disturb any of them.
 */
export async function agentWorktrees(
  ctx: ServiceContext,
  projectId: string,
  resourceId: string,
  executionTargetId: string
): Promise<AgentWorktree[]> {
  // One cut-off for both queries.
  const since = activeSince();
  const launched = (await ctx.db.all(
    `SELECT s.id AS session_id, er.resolved_working_directory, er.launch_flags_json,
            m.display_id, o.display_key
       FROM agent_sessions s
       JOIN execution_requests er
         ON er.launched_session_id = s.id AND er.workspace_id = s.workspace_id
        AND er.deleted_at IS NULL AND er.execution_target_id = ?
       JOIN objectives o ON o.id = s.objective_id
       JOIN missions m ON m.id = s.mission_id
      WHERE s.workspace_id = ? AND s.project_id = ?
        AND ${SESSION_OPEN} AND ${SESSION_SEEN_SINCE}
      LIMIT ${AGENT_SESSION_LIMIT}`,
    [executionTargetId, ctx.workspace.id, projectId, since]
  )) as Array<{
    session_id: string;
    resolved_working_directory: string | null;
    launch_flags_json: string | null;
    display_id: string;
    display_key: string;
  }>;
  const located = new Set<string>();
  const result: AgentWorktree[] = [];
  for (const row of launched) {
    const flags = parseMetadataJson(row.launch_flags_json ?? '{}');
    const automation = asRecord(flags.branchAutomation);
    const branch = typeof automation.branchName === 'string' ? automation.branchName : null;
    if (row.resolved_working_directory) located.add(row.session_id);
    result.push({
      path: row.resolved_working_directory,
      branch,
      owner: ownerDisplayId(row)
    });
  }
  const ledger = (await ctx.db.all(
    `SELECT DISTINCT s.id AS session_id, m.display_id, o.display_key
       FROM changed_files cf
       JOIN agent_sessions s
         ON s.id = cf.session_id AND s.workspace_id = cf.workspace_id
        AND ${SESSION_OPEN}
       JOIN objectives o ON o.id = cf.objective_id AND o.deleted_at IS NULL
       JOIN missions m ON m.id = cf.mission_id
      WHERE cf.workspace_id = ? AND cf.project_id = ? AND cf.resource_id = ?
        AND cf.deleted_at IS NULL
        AND ${SESSION_SEEN_SINCE}
      LIMIT ${AGENT_SESSION_LIMIT}`,
    [ctx.workspace.id, projectId, resourceId, since]
  )) as Array<{ session_id: string; display_id: string; display_key: string }>;
  for (const row of ledger) {
    if (located.has(row.session_id)) continue;
    result.push({ path: null, branch: null, owner: ownerDisplayId(row) });
  }
  return result;
}

/**
 * Overlord's own records that may attribute this checkout's changes to
 * missions (ADR 0120): change-ledger rows for the listed paths on this
 * resource, with the working directory of the session that made them when
 * Overlord launched it on this target, and the branches Overlord prepared for
 * objectives on this resource. The runner keeps only what it can verify.
 */
export async function attributionCandidates(
  ctx: ServiceContext,
  {
    projectId,
    resourceId,
    resourceKey,
    executionTargetId,
    paths
  }: {
    projectId: string;
    resourceId: string;
    resourceKey: string;
    executionTargetId: string;
    paths: readonly string[];
  }
): Promise<AttributionCandidates> {
  const ledger: LedgerAttributionCandidate[] = [];
  const unique = [...new Set(paths)];
  if (unique.length > 0) {
    const rows = (await ctx.db.all(
      `SELECT cf.file_path, cf.last_observed_at,
              m.id AS mission_id, m.display_id, m.title AS mission_title,
              o.id AS objective_id, o.display_key, o.title AS objective_title,
              (SELECT er.resolved_working_directory FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL
                  AND COALESCE(er.claimed_by_execution_target_id, er.execution_target_id) = ?
                ORDER BY er.updated_at DESC LIMIT 1) AS working_directory,
              (SELECT COUNT(*) FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL) AS launches,
              (SELECT COUNT(*) FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL
                  AND COALESCE(er.claimed_by_execution_target_id, er.execution_target_id) = ?) AS launches_here
         FROM changed_files cf
         JOIN objectives o ON o.id = cf.objective_id AND o.deleted_at IS NULL
         JOIN missions m ON m.id = cf.mission_id AND m.deleted_at IS NULL
        WHERE cf.workspace_id = ? AND cf.project_id = ? AND cf.resource_id = ?
          AND cf.deleted_at IS NULL
          AND cf.file_path IN (${sqlPlaceholders(unique.length)})
        ORDER BY cf.last_observed_at DESC
        LIMIT ${ATTRIBUTION_LEDGER_LIMIT}`,
      [executionTargetId, executionTargetId, ctx.workspace.id, projectId, resourceId, ...unique]
    )) as Array<{
      file_path: string;
      last_observed_at: string;
      mission_id: string;
      display_id: string;
      mission_title: string;
      objective_id: string;
      display_key: string;
      objective_title: string | null;
      working_directory: string | null;
      launches: number | string;
      launches_here: number | string;
    }>;
    for (const row of rows) {
      // A session Overlord launched only on other machines never worked in this checkout.
      if (Number(row.launches) > 0 && Number(row.launches_here) === 0) continue;
      ledger.push({
        path: row.file_path,
        workingDirectory: row.working_directory?.trim() || null,
        observedAt: row.last_observed_at,
        owner: {
          missionId: row.mission_id,
          missionDisplayId: row.display_id,
          missionTitle: row.mission_title,
          objectiveId: row.objective_id,
          objectiveDisplayId: ownerDisplayId(row),
          objectiveTitle: row.objective_title
        }
      });
    }
  }
  const branchRows = (await ctx.db.all(
    `SELECT o.branch, m.id AS mission_id, m.display_id, m.title AS mission_title,
            o.id AS objective_id, o.display_key, o.title AS objective_title,
            COALESCE((SELECT MIN(er.claimed_at) FROM execution_requests er
                       WHERE er.workspace_id = o.workspace_id AND er.objective_id = o.id
                         AND er.deleted_at IS NULL AND er.claimed_at IS NOT NULL), o.created_at) AS since
       FROM objectives o
       JOIN missions m ON m.id = o.mission_id AND m.deleted_at IS NULL
      WHERE o.workspace_id = ? AND o.project_id = ? AND o.deleted_at IS NULL
        AND o.branch IS NOT NULL AND o.branch <> ''
        AND (o.resource_key IS NULL OR o.resource_key = '' OR o.resource_key = ?)
      ORDER BY o.created_at DESC
      LIMIT ${ATTRIBUTION_BRANCH_LIMIT}`,
    [ctx.workspace.id, projectId, resourceKey]
  )) as Array<{
    branch: string;
    mission_id: string;
    display_id: string;
    mission_title: string;
    objective_id: string;
    display_key: string;
    objective_title: string | null;
    since: string;
  }>;
  const branches: BranchAttributionCandidate[] = branchRows
    .filter(row => isSafeRefName(row.branch))
    .map(row => ({
      branch: row.branch,
      since: row.since,
      owner: {
        missionId: row.mission_id,
        missionDisplayId: row.display_id,
        missionTitle: row.mission_title,
        objectiveId: row.objective_id,
        objectiveDisplayId: ownerDisplayId(row),
        objectiveTitle: row.objective_title
      }
    }));
  return { ledger, branches };
}
