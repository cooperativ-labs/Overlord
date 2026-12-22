import type { ProjectResourceAccessMode } from '@overlord/contract';
import { bindBool, type DatabaseClient, DEFAULT_STATUSES } from '@overlord/database';
import { existsSync } from 'node:fs';
import path from 'node:path';

import {
  deriveResourceStatus,
  isCoLocatedBackend,
  readProjectJsonLinks,
  resolveBackendResourceProvider,
  selectPrimaryProjectLink
} from './local-target/index.ts';
import { recordChange } from './change-feed.js';
import type { ServiceContext } from './context.js';
import { resolveProjectId } from './context.js';
import { ServiceError } from './errors.js';
import {
  declareActingDeviceTarget,
  findActingDeviceExecutionTargetId
} from './execution-targets.js';
import { deriveProjectResourceKey } from './project-resource-key.js';
import { isTruthyFlag, jsonTextFieldSql, newId, nowIso, slugify } from './util.js';
import { createWorkspaceResource } from './workspace-resources.js';

// REST DTOs generated from contract/api/openapi.yaml (ADR 0006).
export { deriveProjectResourceKey } from './project-resource-key.js';
export type { ProjectResourceAccessMode } from '@overlord/contract';

export const PROJECT_ATTACH_INSTRUCTIONS_SETTINGS_KEY = 'overlord.attachInstructions';

export function readProjectAttachInstructions(settingsJson: string): string | null {
  try {
    const settings = JSON.parse(settingsJson) as Record<string, unknown> | null;
    const value = settings?.[PROJECT_ATTACH_INSTRUCTIONS_SETTINGS_KEY];
    return typeof value === 'string' ? value.trim() || null : null;
  } catch {
    return null;
  }
}

export type ProjectSummary = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Insert the default board statuses for a new project. Takes a bare client so
 * the REST project-create paths can call it inside their own transaction.
 */
export async function seedDefaultProjectStatuses(
  db: DatabaseClient,
  { workspaceId, projectId, now }: { workspaceId: string; projectId: string; now: string }
): Promise<void> {
  for (const status of DEFAULT_STATUSES) {
    await db.run(
      `INSERT INTO project_statuses
         (id, workspace_id, project_id, key, name, type, position, is_default, is_terminal,
          created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        newId(),
        workspaceId,
        projectId,
        status.key,
        status.name,
        status.type,
        status.position,
        bindBool(db.dialect, status.isDefault),
        bindBool(db.dialect, status.isTerminal),
        now,
        now
      ]
    );
  }
}

export type ProjectResourceSummary = {
  id: string;
  projectId: string;
  resourceKey: string;
  type: string;
  label: string | null;
  path: string;
  isPrimary: boolean;
  accessMode: ProjectResourceAccessMode;
  status: string;
  executionTargetId?: string | null;
};

/**
 * Resolve the effective access mode for a resource write. Primary resources are
 * always `read_write`; a non-primary resource defaults to `read` when unspecified
 * (coo:368).
 */
export function resolveResourceAccessMode(
  isPrimary: boolean,
  requested?: ProjectResourceAccessMode | null
): ProjectResourceAccessMode {
  if (isPrimary) return 'read_write';
  return requested === 'read_write' ? 'read_write' : 'read';
}

/**
 * A resource's sources are heterogeneous: a project-global `git` URL and any
 * number of machine-scoped `local_checkout` directories can coexist on the same
 * logical resource. Only a local checkout resolves to a path an agent can run
 * in, so every single-row source lookup must sort local sources ahead of the
 * rest instead of letting creation order hand back the repository URL.
 */
const LOCAL_SOURCE_FIRST_ORDER = "CASE WHEN prs.source_kind = 'local_checkout' THEN 0 ELSE 1 END";

export const PRIMARY_RESOURCE_REPAIR_HINT =
  'Run `ovld add-cwd` from your project checkout or link a directory in project settings.';

export function objectiveResourceRepairHint(resourceKey: string): string {
  return `Run \`ovld add-cwd --key ${resourceKey}\` from the intended checkout on this device.`;
}

export type PrimaryResourceConnection = {
  resource: ProjectResourceSummary;
  workingDirectory: string;
};

/**
 * Resolve the provider that observes resource availability for the backend:
 * in-process when the backend is co-located with the checkout (Local SQLite),
 * otherwise an unavailable provider so status falls back to recorded lifecycle.
 */
function backendResourceProvider(ctx: ServiceContext, executionTargetId: string | null) {
  return resolveBackendResourceProvider(isCoLocatedBackend(ctx.db), {
    executionTargetId,
    deviceLabel: null,
    transport: 'in_process'
  });
}

export type LinkedProjectDiscovery = {
  projectId: string;
  projectName: string;
  resourceId: string | null;
  resourceKey: string | null;
  isPrimary: boolean;
};

export type ProjectDiscovery = {
  projectId: string;
  projectName: string;
  resourceId: string | null;
  resourcePath: string | null;
  isPrimary: boolean;
  linkedProjects: LinkedProjectDiscovery[];
};

async function preferredExecutionTargetIdForDiscovery({
  ctx
}: {
  ctx: ServiceContext;
}): Promise<string | null> {
  // Discovery is a read: it resolves the machine's already-declared target and
  // returns null when there is none (contract v38). It never declares one.
  try {
    return await findActingDeviceExecutionTargetId({ ctx });
  } catch {
    return null;
  }
}

export type NewProjectInput = {
  name: string;
  description?: string | null;
  slug?: string | null;
  /** Initial `settings_json` object (e.g. the REST colour); defaults to `{}`. */
  settings?: Record<string, unknown>;
};

/**
 * The single project-creation write shared by every surface (protocol/MCP via
 * {@link createProject}, REST create and project initialization): appends the
 * project at the end of its workspace's order, seeds the default board statuses
 * and records the `project` insert change. It does not open a transaction —
 * callers run it inside one, with `ctx.db` bound to that transaction, and
 * layer their own extras (primary resource, initial mission) in the same one.
 * Returns the new project id.
 */
export async function insertProject({
  ctx,
  name,
  description,
  slug: slugInput,
  settings,
  now = nowIso()
}: NewProjectInput & { ctx: ServiceContext; now?: string }): Promise<string> {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new ServiceError('Project name is required', 'validation_error');
  }
  const id = newId();
  const slug = slugInput?.trim() ? slugify(slugInput) : slugify(trimmedName);
  const maxPosition = (await ctx.db.get(
    `SELECT COALESCE(MAX(position), 0) AS max_position FROM projects
        WHERE workspace_id = ? AND deleted_at IS NULL`,
    [ctx.workspace.id]
  )) as { max_position: number };
  await ctx.db.run(
    `INSERT INTO projects
         (id, workspace_id, slug, name, description, status, settings_json,
          created_by_workspace_user_id, created_at, updated_at, revision, position)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, ?)`,
    [
      id,
      ctx.workspace.id,
      slug,
      trimmedName,
      description?.trim() || null,
      JSON.stringify(settings ?? {}),
      ctx.actorWorkspaceUserId,
      now,
      now,
      maxPosition.max_position + 1
    ]
  );

  await seedDefaultProjectStatuses(ctx.db, { workspaceId: ctx.workspace.id, projectId: id, now });

  await recordChange({
    ctx,
    entityType: 'project',
    entityId: id,
    operation: 'insert',
    entityRevision: 1,
    projectId: id
  });
  return id;
}

export async function createProject({
  ctx,
  ...input
}: NewProjectInput & { ctx: ServiceContext }): Promise<ProjectSummary> {
  if (!input.name.trim()) {
    throw new ServiceError('Project name is required', 'validation_error');
  }
  const id = await ctx.db.transaction(tx => insertProject({ ...input, ctx: { ...ctx, db: tx } }));
  return await getProject({ ctx, projectId: id });
}

export async function getProject({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<ProjectSummary> {
  const id = await resolveProjectId(ctx, projectId);
  const row = (await ctx.db.get(
    `SELECT id, slug, name, description, status, created_at, updated_at
       FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [id, ctx.workspace.id]
  )) as
    | {
        id: string;
        slug: string;
        name: string;
        description: string | null;
        status: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;

  if (!row) {
    throw new ServiceError('Project not found', 'project_not_found', 404);
  }

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function tryGetProject({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<ProjectSummary | null> {
  try {
    return await getProject({ ctx, projectId });
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'project_not_found') return null;
    throw error;
  }
}

export type ProjectStatusSummary = {
  id: string;
  projectId: string;
  key: string;
  name: string;
  type: string;
  position: number;
  isDefault: boolean;
  isTerminal: boolean;
};

/**
 * The ordered status set a project's board columns are drawn from.
 *
 * Statuses are project-scoped (coo:752), so this is the only way for an agent
 * or a scripted operator to discover the columns of a specific board: two
 * projects in the same workspace may name and order their statuses differently.
 * The stable `type` vocabulary does not vary — filters and side effects are
 * expressed in types, never in these names.
 */
export async function listProjectStatuses({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<ProjectStatusSummary[]> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  const rows = (await ctx.db.all(
    `SELECT id, project_id, key, name, type, position, is_default, is_terminal
       FROM project_statuses
      WHERE project_id = ? AND deleted_at IS NULL
      ORDER BY position ASC`,
    [resolvedProjectId]
  )) as Array<{
    id: string;
    project_id: string;
    key: string;
    name: string;
    type: string;
    position: number;
    is_default: unknown;
    is_terminal: unknown;
  }>;

  return rows.map(row => ({
    id: row.id,
    projectId: row.project_id,
    key: row.key,
    name: row.name,
    type: row.type,
    position: row.position,
    isDefault: row.is_default === true || row.is_default === 1,
    isTerminal: row.is_terminal === true || row.is_terminal === 1
  }));
}

export async function addProjectResource({
  ctx,
  projectId,
  directoryPath,
  resourceKey,
  label,
  isPrimary = false,
  accessMode
}: {
  ctx: ServiceContext;
  projectId: string;
  directoryPath: string;
  resourceKey?: string | null;
  label?: string | null;
  isPrimary?: boolean;
  accessMode?: ProjectResourceAccessMode | null;
}): Promise<ProjectResourceSummary> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  const resolvedPath = path.resolve(directoryPath);
  const resolvedResourceKey = deriveProjectResourceKey({ resourceKey, label, directoryPath });
  const resolvedAccessMode = resolveResourceAccessMode(isPrimary, accessMode);
  // Declaration path (contract v39): linking a checkout is the caller saying "this
  // machine holds this code", and the local source has to be scoped to a target.
  // A caller with no machine-local identity is refused rather than given one.
  const executionTargetId = (
    await declareActingDeviceTarget({ ctx, declaration: 'local_checkout_link' })
  ).executionTargetId;
  const now = nowIso();
  const id = newId();

  const resourceLabel = label?.trim() || path.basename(resolvedPath);

  await ctx.db.transaction(async tx => {
    const workspaceResourceId = await createWorkspaceResource(tx, {
      workspaceId: ctx.workspace.id,
      label: resourceLabel || resolvedResourceKey,
      now
    });
    if (isPrimary) {
      await tx.run(
        `UPDATE project_resources SET is_primary = ?, updated_at = ?, revision = revision + 1
           WHERE project_id = ? AND deleted_at IS NULL AND is_primary = ?`,
        [bindBool(tx.dialect, false), now, resolvedProjectId, bindBool(tx.dialect, true)]
      );
    }

    await tx.run(
      `INSERT INTO project_resources
           (id, workspace_id, project_id, resource_key, label, is_primary, access_mode, status,
            metadata_json, created_at, updated_at, revision, workspace_resource_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '{}', ?, ?, 1, ?)`,
      [
        id,
        ctx.workspace.id,
        resolvedProjectId,
        resolvedResourceKey,
        resourceLabel,
        bindBool(tx.dialect, isPrimary),
        resolvedAccessMode,
        now,
        now,
        workspaceResourceId
      ]
    );
    await tx.run(
      `INSERT INTO project_resource_sources
         (id, workspace_id, project_id, resource_id, execution_target_id, source_kind, descriptor_json,
          created_at, updated_at, revision)
       VALUES (?, ?, ?, ?, ?, 'local_checkout', ?, ?, ?, 1)`,
      [
        newId(),
        ctx.workspace.id,
        resolvedProjectId,
        id,
        executionTargetId,
        JSON.stringify({ path: resolvedPath }),
        now,
        now
      ]
    );
  });

  // WS-D 2: write .overlord/project.json through the capability. A co-located
  // backend resolves an in-process provider and writes; a hosted backend resolves
  // an unavailable provider and writes nothing (the CLI/Desktop client owns the
  // write on its own machine).
  //
  // coo:368: `read` (reference) resources are intentionally NOT linked into
  // `.overlord/project.json` — they are navigable/readable context, not the
  // project's working checkout, so a reader walking up from a directory never
  // resolves this project from a read-only resource.
  const project = await getProject({ ctx, projectId: resolvedProjectId });
  if (resolvedAccessMode === 'read_write') {
    await backendResourceProvider(ctx, executionTargetId).writeProjectMetadata({
      directoryPath: resolvedPath,
      projectId: resolvedProjectId,
      projectName: project.name,
      resourceId: id,
      resourceKey: resolvedResourceKey,
      executionTargetId,
      isPrimary
    });
  }

  await recordChange({
    ctx,
    entityType: 'project_resource',
    entityId: id,
    operation: 'insert',
    entityRevision: 1,
    projectId: resolvedProjectId
  });

  return {
    id,
    projectId: resolvedProjectId,
    executionTargetId,
    resourceKey: resolvedResourceKey,
    type: 'local_directory',
    label: resourceLabel,
    path: resolvedPath,
    isPrimary,
    accessMode: resolvedAccessMode,
    status: 'active'
  };
}

export async function listProjectResources({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<ProjectResourceSummary[]> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  const rows = (await ctx.db.all(
    `SELECT pr.id, pr.project_id, prs.execution_target_id, pr.resource_key, prs.source_kind,
            prs.descriptor_json, pr.label, pr.is_primary, pr.access_mode, pr.status
       FROM project_resources pr
       LEFT JOIN project_resource_sources prs ON prs.resource_id = pr.id AND prs.deleted_at IS NULL
       WHERE pr.project_id = ? AND pr.deleted_at IS NULL
       ORDER BY pr.is_primary DESC, pr.created_at ASC, ${LOCAL_SOURCE_FIRST_ORDER}`,
    [resolvedProjectId]
  )) as ProjectResourceRow[];

  // The join fans a multi-source resource into one row per source. Callers want
  // one summary per logical resource, and the ORDER BY above puts the local
  // checkout first within each resource, so keep the first row for each id.
  const firstRowPerResource = new Map<string, ProjectResourceRow>();
  for (const row of rows) {
    if (!firstRowPerResource.has(row.id)) firstRowPerResource.set(row.id, row);
  }

  return await Promise.all(
    [...firstRowPerResource.values()].map(row => rowToProjectResourceSummary(ctx, row))
  );
}

/**
 * Single-row lookup shared by the primary/key resource finders. A resource can
 * carry several sources at once (a project-global `git` URL plus one
 * `local_checkout` per machine), and only a local checkout names a directory an
 * agent can actually run in — so a local source always wins, whatever the URL
 * source's creation order. Among local sources a row scoped to
 * `executionTargetId` wins over a global (NULL-target) row, then creation order
 * breaks ties — the same precedence launch resolution uses.
 */
async function findProjectResourceRow({
  ctx,
  projectId,
  resourceKey = null,
  primaryOnly = false,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  resourceKey?: string | null;
  primaryOnly?: boolean;
  executionTargetId?: string | null;
}): Promise<ProjectResourceRow | undefined> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  const conditions = ['pr.project_id = ?', 'pr.deleted_at IS NULL'];
  const params: unknown[] = [resolvedProjectId];
  if (primaryOnly) {
    conditions.push('pr.is_primary = ?');
    params.push(bindBool(ctx.db.dialect, true));
  }
  if (resourceKey !== null) {
    conditions.push('pr.resource_key = ?');
    params.push(resourceKey);
  }
  const orderBy: string[] = [LOCAL_SOURCE_FIRST_ORDER];
  if (executionTargetId !== null) {
    conditions.push('(prs.execution_target_id = ? OR prs.execution_target_id IS NULL)');
    params.push(executionTargetId);
    orderBy.push('CASE WHEN prs.execution_target_id = ? THEN 0 ELSE 1 END');
    params.push(executionTargetId);
  }
  orderBy.push('pr.created_at ASC');

  return (await ctx.db.get(
    `SELECT pr.id, pr.project_id, prs.execution_target_id, pr.resource_key, prs.source_kind,
            prs.descriptor_json, pr.label, pr.is_primary, pr.access_mode, pr.status
       FROM project_resources pr
       LEFT JOIN project_resource_sources prs ON prs.resource_id = pr.id AND prs.deleted_at IS NULL
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderBy.join(', ')}
      LIMIT 1`,
    params
  )) as ProjectResourceRow | undefined;
}

export async function findPrimaryProjectResource({
  ctx,
  projectId,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  executionTargetId?: string | null;
}): Promise<ProjectResourceSummary | null> {
  const row = await findProjectResourceRow({
    ctx,
    projectId,
    primaryOnly: true,
    executionTargetId
  });
  return row ? await rowToProjectResourceSummary(ctx, row) : null;
}

export async function assertPrimaryResourceConnected({
  ctx,
  projectId,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  executionTargetId?: string | null;
}): Promise<PrimaryResourceConnection> {
  const primary = await findPrimaryProjectResource({ ctx, projectId, executionTargetId });
  if (!primary) {
    throw new ServiceError(
      `No primary resource is linked for this project. ${PRIMARY_RESOURCE_REPAIR_HINT}`,
      'primary_resource_not_connected',
      409
    );
  }
  if (primary.status === 'missing') {
    throw new ServiceError(
      `Primary working directory is missing (${primary.path}). ${PRIMARY_RESOURCE_REPAIR_HINT}`,
      'primary_resource_not_connected',
      409
    );
  }
  if (primary.type !== 'local_directory') {
    throw new ServiceError(
      `Primary resource type "${primary.type}" is not supported for local agent runs yet.`,
      'primary_resource_not_connected',
      409
    );
  }

  return {
    resource: primary,
    workingDirectory: path.resolve(primary.path)
  };
}

type ProjectResourceRow = {
  id: string;
  project_id: string;
  execution_target_id: string | null;
  resource_key: string;
  source_kind: string | null;
  descriptor_json: string | null;
  label: string | null;
  is_primary: boolean | number;
  access_mode: string | null;
  status: string;
};

function normalizeAccessMode(value: string | null | undefined): ProjectResourceAccessMode {
  return value === 'read' ? 'read' : 'read_write';
}

function rowToProjectResourceSummary(
  ctx: ServiceContext,
  row: ProjectResourceRow
): Promise<ProjectResourceSummary> {
  const descriptor = row.descriptor_json
    ? (JSON.parse(row.descriptor_json) as { path?: string })
    : {};
  const resourcePath = descriptor.path ?? '';
  return deriveResourceStatus(backendResourceProvider(ctx, row.execution_target_id), {
    resourceId: row.id,
    status: row.status,
    path: resourcePath
  }).then(status => ({
    id: row.id,
    projectId: row.project_id,
    executionTargetId: row.execution_target_id,
    resourceKey: row.resource_key,
    type:
      row.source_kind === 'local_checkout'
        ? 'local_directory'
        : (row.source_kind ?? 'remote_directory'),
    label: row.label,
    path: resourcePath,
    isPrimary: isTruthyFlag(row.is_primary),
    accessMode: normalizeAccessMode(row.access_mode),
    status
  }));
}

export async function projectHasResourceKey({
  ctx,
  projectId,
  resourceKey
}: {
  ctx: ServiceContext;
  projectId: string;
  resourceKey: string;
}): Promise<boolean> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  const normalizedKey = resourceKey.trim();
  if (!normalizedKey) return false;
  const row = (await ctx.db.get(
    `SELECT 1 AS ok FROM project_resources
        WHERE project_id = ? AND resource_key = ? AND deleted_at IS NULL
        LIMIT 1`,
    [resolvedProjectId, normalizedKey]
  )) as { ok: number } | undefined;
  return Boolean(row);
}

export async function assertProjectResourceKeyExists({
  ctx,
  projectId,
  resourceKey
}: {
  ctx: ServiceContext;
  projectId: string;
  resourceKey: string;
}): Promise<void> {
  const normalizedKey = resourceKey.trim();
  if (!normalizedKey) return;
  const exists = await projectHasResourceKey({ ctx, projectId, resourceKey: normalizedKey });
  if (!exists) {
    throw new ServiceError(
      `Project resource key "${normalizedKey}" is not linked to this project.`,
      'project_resource_key_not_found',
      409
    );
  }
}

export async function findProjectResourceByKey({
  ctx,
  projectId,
  resourceKey,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  resourceKey: string;
  executionTargetId?: string | null;
}): Promise<ProjectResourceSummary | null> {
  const normalizedKey = resourceKey.trim();
  if (!normalizedKey) return null;

  const row = await findProjectResourceRow({
    ctx,
    projectId,
    resourceKey: normalizedKey,
    executionTargetId
  });
  return row ? await rowToProjectResourceSummary(ctx, row) : null;
}

export async function assertObjectiveResourceConnected({
  ctx,
  projectId,
  resourceKey,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  resourceKey: string;
  executionTargetId?: string | null;
}): Promise<PrimaryResourceConnection> {
  const normalizedKey = resourceKey.trim();
  const resource = await findProjectResourceByKey({
    ctx,
    projectId,
    resourceKey: normalizedKey,
    executionTargetId
  });
  if (!resource) {
    throw new ServiceError(
      `Objective resource "${normalizedKey}" is not linked on this execution target. ${objectiveResourceRepairHint(normalizedKey)}`,
      'objective_resource_not_connected',
      409
    );
  }
  if (resource.status === 'missing') {
    throw new ServiceError(
      `Objective resource "${normalizedKey}" working directory is missing (${resource.path}). ${objectiveResourceRepairHint(normalizedKey)}`,
      'objective_resource_not_connected',
      409
    );
  }
  if (resource.type !== 'local_directory') {
    throw new ServiceError(
      `Objective resource "${normalizedKey}" type "${resource.type}" is not supported for local agent runs yet.`,
      'objective_resource_not_connected',
      409
    );
  }

  return {
    resource,
    workingDirectory: path.resolve(resource.path)
  };
}

export async function resolveCwdProjectResource({
  ctx,
  projectId,
  executionTargetId = null,
  workingDirectory = process.cwd()
}: {
  ctx: ServiceContext;
  projectId: string;
  executionTargetId?: string | null;
  workingDirectory?: string;
}): Promise<PrimaryResourceConnection | null> {
  const resolvedProjectId = await resolveProjectId(ctx, projectId);
  // Prefer the caller's launch target when picking among multi-target
  // project.json links; fall back to the acting device.
  const preferredExecutionTargetId =
    executionTargetId ?? (await preferredExecutionTargetIdForDiscovery({ ctx }));
  let current = path.resolve(workingDirectory);

  while (true) {
    const projectJsonPath = path.join(current, '.overlord', 'project.json');
    try {
      const links = readProjectJsonLinks(projectJsonPath, { preferredExecutionTargetId });
      const raw = links.find(link => link.projectId === resolvedProjectId);
      if (raw) {
        const row = (await ctx.db.get(
          `SELECT pr.id, pr.project_id, prs.execution_target_id, pr.resource_key, prs.source_kind,
                  prs.descriptor_json, pr.label, pr.is_primary, pr.access_mode, pr.status
             FROM project_resources pr
             LEFT JOIN project_resource_sources prs ON prs.resource_id = pr.id AND prs.deleted_at IS NULL
            WHERE pr.id = ? AND pr.project_id = ? AND pr.deleted_at IS NULL
            ORDER BY ${LOCAL_SOURCE_FIRST_ORDER},
                     CASE WHEN prs.execution_target_id = ? THEN 0 WHEN prs.execution_target_id IS NULL THEN 1 ELSE 2 END
            LIMIT 1`,
          [raw.resourceId, resolvedProjectId, preferredExecutionTargetId]
        )) as ProjectResourceRow | undefined;
        if (!row || row.source_kind !== 'local_checkout') return null;
        const resource = await rowToProjectResourceSummary(ctx, row);
        if (resource.status === 'missing') return null;
        return {
          resource,
          workingDirectory: path.resolve(resource.path)
        };
      }
    } catch {
      // continue walking up
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

export async function resolveObjectiveWorkingDirectory({
  ctx,
  projectId,
  objectiveResourceKey = null,
  explicitWorkingDirectory,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  objectiveResourceKey?: string | null;
  explicitWorkingDirectory?: string | null;
  executionTargetId?: string | null;
}): Promise<{ workingDirectory: string; resourceId: string | null }> {
  if (explicitWorkingDirectory?.trim()) {
    const resolved = path.resolve(explicitWorkingDirectory);
    if (ctx.db.dialect === 'sqlite' && !existsSync(resolved)) {
      throw new ServiceError(
        `Working directory does not exist: ${resolved}`,
        'working_directory_missing'
      );
    }
    return { workingDirectory: resolved, resourceId: null };
  }

  const boundKey = objectiveResourceKey?.trim();
  if (boundKey) {
    const connected = await assertObjectiveResourceConnected({
      ctx,
      projectId,
      resourceKey: boundKey,
      executionTargetId
    });
    return {
      workingDirectory: connected.workingDirectory,
      resourceId: connected.resource.id
    };
  }

  try {
    const connected = await assertPrimaryResourceConnected({ ctx, projectId, executionTargetId });
    return {
      workingDirectory: connected.workingDirectory,
      resourceId: connected.resource.id
    };
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== 'primary_resource_not_connected') {
      throw error;
    }
    const cwdResource = await resolveCwdProjectResource({
      ctx,
      projectId,
      executionTargetId
    });
    if (cwdResource) {
      return {
        workingDirectory: cwdResource.workingDirectory,
        resourceId: cwdResource.resource.id
      };
    }
    throw error;
  }
}

export async function assertLaunchResourceConnected({
  ctx,
  projectId,
  objectiveResourceKey = null,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  objectiveResourceKey?: string | null;
  executionTargetId?: string | null;
}): Promise<PrimaryResourceConnection> {
  const boundKey = objectiveResourceKey?.trim();
  if (boundKey) {
    return assertObjectiveResourceConnected({
      ctx,
      projectId,
      resourceKey: boundKey,
      executionTargetId
    });
  }
  return assertPrimaryResourceConnected({ ctx, projectId, executionTargetId });
}

export async function discoverProject({
  ctx,
  workingDirectory,
  projectId
}: {
  ctx: ServiceContext;
  workingDirectory?: string | null;
  projectId?: string | null;
}): Promise<ProjectDiscovery> {
  if (projectId) {
    const resolvedProjectId = await resolveProjectId(ctx, projectId);
    const project = await getProject({ ctx, projectId: resolvedProjectId });
    const resources = await listProjectResources({ ctx, projectId: resolvedProjectId });
    const primary = resources.find(r => r.isPrimary) ?? resources[0];
    return {
      projectId: project.id,
      projectName: project.name,
      resourceId: primary?.id ?? null,
      resourcePath: primary?.path ?? null,
      isPrimary: primary?.isPrimary ?? false,
      linkedProjects: [
        {
          projectId: project.id,
          projectName: project.name,
          resourceId: primary?.id ?? null,
          resourceKey: primary?.resourceKey ?? null,
          isPrimary: primary?.isPrimary ?? false
        }
      ]
    };
  }

  const cwd = path.resolve(workingDirectory ?? process.cwd());
  let current = cwd;
  const preferredExecutionTargetId = await preferredExecutionTargetIdForDiscovery({ ctx });

  while (true) {
    const projectJsonPath = path.join(current, '.overlord', 'project.json');
    try {
      const links = readProjectJsonLinks(projectJsonPath, { preferredExecutionTargetId });
      if (links.length > 0) {
        const selectedLink = selectPrimaryProjectLink(links);
        const orderedLinks = [
          ...(selectedLink ? [selectedLink] : []),
          ...links.filter(link => link.projectId !== selectedLink?.projectId)
        ];

        let chosenProject: ProjectSummary | null = null;
        let chosenLink = selectedLink;
        for (const link of orderedLinks) {
          const project = await tryGetProject({ ctx, projectId: link.projectId });
          if (project) {
            chosenProject = project;
            chosenLink = link;
            break;
          }
        }

        if (chosenProject && chosenLink) {
          const resource = (await ctx.db.get(
            `SELECT pr.id, ${jsonTextFieldSql('prs.descriptor_json', 'path', ctx.db.dialect)} AS path, pr.is_primary, pr.resource_key
             FROM project_resources pr
             LEFT JOIN project_resource_sources prs
               ON prs.resource_id = pr.id AND prs.deleted_at IS NULL AND prs.source_kind = 'local_checkout'
             WHERE pr.id = ? AND pr.project_id = ? AND pr.deleted_at IS NULL
             ORDER BY CASE WHEN prs.execution_target_id = ? THEN 0 WHEN prs.execution_target_id IS NULL THEN 1 ELSE 2 END
             LIMIT 1`,
            [chosenLink.resourceId, chosenLink.projectId, preferredExecutionTargetId]
          )) as
            | { id: string; path: string; is_primary: boolean | number; resource_key: string }
            | undefined;

          const linkedProjects: LinkedProjectDiscovery[] = [];
          for (const link of links) {
            const project =
              link.projectId === chosenProject.id
                ? chosenProject
                : await tryGetProject({ ctx, projectId: link.projectId });
            linkedProjects.push({
              projectId: project?.id ?? link.projectId,
              projectName: project?.name ?? link.projectName ?? link.projectId,
              resourceId: link.resourceId,
              resourceKey: link.resourceKey,
              isPrimary: link.isPrimary
            });
          }

          return {
            projectId: chosenProject.id,
            projectName: chosenProject.name,
            resourceId: resource?.id ?? chosenLink.resourceId,
            resourcePath: resource?.path ?? current,
            isPrimary: resource ? isTruthyFlag(resource.is_primary) : chosenLink.isPrimary,
            linkedProjects
          };
        }
      }
    } catch {
      // continue walking up
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  throw new ServiceError(
    `No linked Overlord project found for ${cwd}. Run \`ovld add-cwd\` or \`ovld create-project\`.`,
    'project_not_found',
    404
  );
}
