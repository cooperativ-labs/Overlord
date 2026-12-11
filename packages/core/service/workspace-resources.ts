import type { DatabaseClient } from '@overlord/database';

import { ServiceError } from './errors.js';
import { newId, nowIso } from './util.js';

/**
 * Workspace resource identity (coo:1478, contract/data/README.md
 * "workspace_resources").
 *
 * A workspace resource is the workspace-wide identity of one repository or
 * other resource. Every live project resource links to exactly one of them,
 * keeping its own project-scoped key, label, access mode and sources. Several
 * projects share an identity only through an explicit link or a verified
 * provider repository ID; labels, keys and paths are never used to merge.
 *
 * These helpers take a bare `DatabaseClient` so the REST layer can call them
 * inside its own transaction, and they never authorize: callers check project
 * permissions first.
 */

export type WorkspaceResourceSummary = {
  id: string;
  workspaceId: string;
  label: string | null;
  provider: string | null;
  providerRepositoryId: string | null;
};

export type VerifiedProviderRepository = {
  /** Provider namespace, e.g. `github`. */
  provider: string;
  /** The provider's immutable repository ID, as returned by its API. */
  repositoryId: string;
};

export type WorkspaceResourceProjectLink = {
  projectId: string;
  projectResourceId: string;
  resourceKey: string;
};

type WorkspaceResourceRow = {
  id: string;
  workspace_id: string;
  label: string | null;
  provider: string | null;
  provider_repository_id: string | null;
};

type ProjectResourceIdentityRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  resource_key: string;
  label: string | null;
  workspace_resource_id: string | null;
};

function toSummary(row: WorkspaceResourceRow): WorkspaceResourceSummary {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    label: row.label,
    provider: row.provider,
    providerRepositoryId: row.provider_repository_id
  };
}

function workspaceResourceNotFound(): ServiceError {
  // One answer for unknown, deleted and foreign-workspace IDs, so a caller
  // cannot probe another workspace's identities.
  return new ServiceError('Workspace resource not found', 'workspace_resource_not_found', 404);
}

async function readWorkspaceResource(
  db: DatabaseClient,
  { workspaceId, workspaceResourceId }: { workspaceId: string; workspaceResourceId: string }
): Promise<WorkspaceResourceRow | undefined> {
  return (await db.get(
    `SELECT id, workspace_id, label, provider, provider_repository_id
       FROM workspace_resources
      WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [workspaceResourceId, workspaceId]
  )) as WorkspaceResourceRow | undefined;
}

async function readProjectResourceIdentity(
  db: DatabaseClient,
  { workspaceId, projectResourceId }: { workspaceId: string; projectResourceId: string }
): Promise<ProjectResourceIdentityRow> {
  const row = (await db.get(
    `SELECT id, workspace_id, project_id, resource_key, label, workspace_resource_id
       FROM project_resources
      WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [projectResourceId, workspaceId]
  )) as ProjectResourceIdentityRow | undefined;
  if (!row) {
    throw new ServiceError('Project resource not found', 'project_resource_not_found', 404);
  }
  return row;
}

export async function getWorkspaceResource(
  db: DatabaseClient,
  { workspaceId, workspaceResourceId }: { workspaceId: string; workspaceResourceId: string }
): Promise<WorkspaceResourceSummary> {
  const row = await readWorkspaceResource(db, { workspaceId, workspaceResourceId });
  if (!row) throw workspaceResourceNotFound();
  return toSummary(row);
}

/** Insert a fresh workspace resource and return its ID. */
export async function createWorkspaceResource(
  db: DatabaseClient,
  {
    workspaceId,
    label,
    verifiedRepository = null,
    now = nowIso()
  }: {
    workspaceId: string;
    label: string | null;
    verifiedRepository?: VerifiedProviderRepository | null;
    now?: string;
  }
): Promise<string> {
  const id = newId();
  await db.run(
    `INSERT INTO workspace_resources
       (id, workspace_id, label, provider, provider_repository_id, metadata_json,
        created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 1)`,
    [
      id,
      workspaceId,
      label?.trim() || null,
      verifiedRepository?.provider ?? null,
      verifiedRepository?.repositoryId ?? null,
      now,
      now
    ]
  );
  return id;
}

/**
 * The workspace resource a project resource links to, assigning a new,
 * distinct one when the row has none yet (rows written before the identity
 * existed, or by a writer that does not assign one). The assignment is
 * identity bookkeeping: the project resource's revision is unchanged.
 */
export async function ensureProjectResourceWorkspaceResource(
  db: DatabaseClient,
  { workspaceId, projectResourceId }: { workspaceId: string; projectResourceId: string }
): Promise<string> {
  const row = await readProjectResourceIdentity(db, { workspaceId, projectResourceId });
  if (row.workspace_resource_id) return row.workspace_resource_id;

  const workspaceResourceId = await createWorkspaceResource(db, {
    workspaceId,
    label: row.label?.trim() || row.resource_key
  });
  await db.run(
    `UPDATE project_resources SET workspace_resource_id = ?
      WHERE id = ? AND workspace_resource_id IS NULL`,
    [workspaceResourceId, projectResourceId]
  );
  const linked = (await db.get(`SELECT workspace_resource_id FROM project_resources WHERE id = ?`, [
    projectResourceId
  ])) as { workspace_resource_id: string | null } | undefined;
  if (linked?.workspace_resource_id && linked.workspace_resource_id !== workspaceResourceId) {
    // A concurrent writer assigned one first; drop the unused identity.
    await retireWorkspaceResourceIfUnlinked(db, {
      workspaceId,
      workspaceResourceId,
      now: nowIso()
    });
  }
  return linked?.workspace_resource_id ?? workspaceResourceId;
}

/** Live project resources linked to a workspace resource, oldest first. */
export async function listWorkspaceResourceProjectLinks(
  db: DatabaseClient,
  { workspaceId, workspaceResourceId }: { workspaceId: string; workspaceResourceId: string }
): Promise<WorkspaceResourceProjectLink[]> {
  const rows = (await db.all(
    `SELECT pr.id, pr.project_id, pr.resource_key
       FROM project_resources pr
       JOIN projects p ON p.id = pr.project_id AND p.deleted_at IS NULL
      WHERE pr.workspace_id = ? AND pr.workspace_resource_id = ? AND pr.deleted_at IS NULL
      ORDER BY pr.created_at ASC, pr.id ASC`,
    [workspaceId, workspaceResourceId]
  )) as Array<{ id: string; project_id: string; resource_key: string }>;
  return rows.map(row => ({
    projectId: row.project_id,
    projectResourceId: row.id,
    resourceKey: row.resource_key
  }));
}

async function retireWorkspaceResourceIfUnlinked(
  db: DatabaseClient,
  {
    workspaceId,
    workspaceResourceId,
    now
  }: { workspaceId: string; workspaceResourceId: string; now: string }
): Promise<boolean> {
  const stillLinked = (await db.get(
    `SELECT 1 AS ok FROM project_resources
      WHERE workspace_resource_id = ? AND deleted_at IS NULL
      LIMIT 1`,
    [workspaceResourceId]
  )) as { ok: number } | undefined;
  if (stillLinked) return false;
  await db.run(
    `UPDATE workspace_resources
        SET deleted_at = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [now, now, workspaceResourceId, workspaceId]
  );
  return true;
}

function sameRepository(
  a: Pick<WorkspaceResourceRow, 'provider' | 'provider_repository_id'>,
  b: Pick<WorkspaceResourceRow, 'provider' | 'provider_repository_id'>
): boolean {
  return a.provider === b.provider && a.provider_repository_id === b.provider_repository_id;
}

export type WorkspaceResourceLinkResult = {
  workspaceResourceId: string;
  previousWorkspaceResourceId: string | null;
  changed: boolean;
};

/**
 * Point a project resource at an existing workspace resource of the same
 * workspace. The project resource keeps its key, label, access mode, primary
 * flag and sources; only its shared identity changes. Refused when:
 *
 * - the workspace resource is unknown, deleted or in another workspace (404);
 * - another live resource of the same project already links to it (409
 *   `workspace_resource_already_linked`): a project links one resource per
 *   identity; or
 * - both identities carry different verified provider repositories (409
 *   `workspace_resource_repository_mismatch`).
 *
 * The identity the resource leaves is retired once nothing links to it; a
 * verified repository it carried moves to the identity it joined.
 */
export async function linkProjectResourceToWorkspaceResource(
  db: DatabaseClient,
  {
    workspaceId,
    projectResourceId,
    workspaceResourceId,
    now = nowIso(),
    countsAsEdit = true
  }: {
    workspaceId: string;
    projectResourceId: string;
    workspaceResourceId: string;
    now?: string;
    /** False when the resource was inserted in this same write: its first
     * identity is part of the insert, not a later edit of the row. */
    countsAsEdit?: boolean;
  }
): Promise<WorkspaceResourceLinkResult> {
  const resource = await readProjectResourceIdentity(db, { workspaceId, projectResourceId });
  const target = await readWorkspaceResource(db, { workspaceId, workspaceResourceId });
  if (!target) throw workspaceResourceNotFound();

  const previousId = resource.workspace_resource_id;
  if (previousId === target.id) {
    return {
      workspaceResourceId: target.id,
      previousWorkspaceResourceId: previousId,
      changed: false
    };
  }

  const sibling = (await db.get(
    `SELECT id, resource_key FROM project_resources
      WHERE project_id = ? AND workspace_resource_id = ? AND deleted_at IS NULL AND id <> ?
      LIMIT 1`,
    [resource.project_id, target.id, resource.id]
  )) as { id: string; resource_key: string } | undefined;
  if (sibling) {
    throw new ServiceError(
      `Project resource "${sibling.resource_key}" in this project already links to that workspace resource`,
      'workspace_resource_already_linked',
      409,
      { projectResourceId: sibling.id, resourceKey: sibling.resource_key }
    );
  }

  const previous = previousId
    ? ((await db.get(
        `SELECT id, workspace_id, label, provider, provider_repository_id
           FROM workspace_resources WHERE id = ? AND workspace_id = ?`,
        [previousId, workspaceId]
      )) as WorkspaceResourceRow | undefined)
    : undefined;
  const previousVerified = previous?.provider ? previous : null;
  if (previousVerified && target.provider && !sameRepository(previousVerified, target)) {
    throw new ServiceError(
      'The resource and the workspace resource are verified as different repositories',
      'workspace_resource_repository_mismatch',
      409
    );
  }

  await db.run(
    countsAsEdit
      ? `UPDATE project_resources
            SET workspace_resource_id = ?, updated_at = ?, revision = revision + 1
          WHERE id = ?`
      : `UPDATE project_resources SET workspace_resource_id = ? WHERE id = ?`,
    countsAsEdit ? [target.id, now, resource.id] : [target.id, resource.id]
  );

  if (previousId) {
    const retired = await retireWorkspaceResourceIfUnlinked(db, {
      workspaceId,
      workspaceResourceId: previousId,
      now
    });
    if (retired && previousVerified && !target.provider) {
      // The retired identity's verified repository belongs to the resource,
      // which now lives under `target`. Retire first so the active
      // provider-repository uniqueness never sees two holders.
      await db.run(
        `UPDATE workspace_resources
            SET provider = ?, provider_repository_id = ?, updated_at = ?, revision = revision + 1
          WHERE id = ?`,
        [previousVerified.provider, previousVerified.provider_repository_id, now, target.id]
      );
    }
  }

  return { workspaceResourceId: target.id, previousWorkspaceResourceId: previousId, changed: true };
}

export type VerifiedRepositoryBindingResult = {
  workspaceResourceId: string;
  /** `recorded` stored the repository on the resource's own identity; `linked`
   * joined the identity that already holds it; `unchanged` changed nothing. */
  outcome: 'recorded' | 'linked' | 'unchanged';
};

/**
 * Record that a project resource is a provider repository whose ID the caller
 * verified with the provider (for example GitHub's API returned it for the
 * repository this resource's source was created from). When another identity
 * of the workspace already holds that repository, the resource joins it;
 * otherwise its own identity records the repository. Never throws for a
 * conflict: a resource whose identity is verified as another repository, or a
 * project that already links a different resource to the matching identity,
 * is left unchanged.
 */
export async function bindVerifiedProviderRepository(
  db: DatabaseClient,
  {
    workspaceId,
    projectResourceId,
    repository,
    now = nowIso()
  }: {
    workspaceId: string;
    projectResourceId: string;
    repository: VerifiedProviderRepository;
    now?: string;
  }
): Promise<VerifiedRepositoryBindingResult> {
  const provider = repository.provider.trim();
  const repositoryId = repository.repositoryId.trim();
  if (!provider || !repositoryId) {
    throw new ServiceError('A verified repository needs a provider and an ID', 'validation_error');
  }
  const currentId = await ensureProjectResourceWorkspaceResource(db, {
    workspaceId,
    projectResourceId
  });
  const holder = (await db.get(
    `SELECT id, workspace_id, label, provider, provider_repository_id
       FROM workspace_resources
      WHERE workspace_id = ? AND provider = ? AND provider_repository_id = ? AND deleted_at IS NULL`,
    [workspaceId, provider, repositoryId]
  )) as WorkspaceResourceRow | undefined;

  if (holder?.id === currentId) return { workspaceResourceId: currentId, outcome: 'unchanged' };

  if (holder) {
    try {
      const linked = await linkProjectResourceToWorkspaceResource(db, {
        workspaceId,
        projectResourceId,
        workspaceResourceId: holder.id,
        now
      });
      return { workspaceResourceId: linked.workspaceResourceId, outcome: 'linked' };
    } catch (error) {
      if (error instanceof ServiceError && error.status === 409) {
        return { workspaceResourceId: currentId, outcome: 'unchanged' };
      }
      throw error;
    }
  }

  const current = (await db.get(`SELECT provider FROM workspace_resources WHERE id = ?`, [
    currentId
  ])) as { provider: string | null } | undefined;
  if (current?.provider) return { workspaceResourceId: currentId, outcome: 'unchanged' };

  await db.run(
    `UPDATE workspace_resources
        SET provider = ?, provider_repository_id = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND provider IS NULL`,
    [provider, repositoryId, now, currentId]
  );
  return { workspaceResourceId: currentId, outcome: 'recorded' };
}

/**
 * Give a newly inserted project resource its identity: the explicitly
 * requested workspace resource when one is named, else a fresh one.
 */
export async function assignNewProjectResourceIdentity(
  db: DatabaseClient,
  {
    workspaceId,
    projectResourceId,
    workspaceResourceId = null,
    now = nowIso()
  }: {
    workspaceId: string;
    projectResourceId: string;
    workspaceResourceId?: string | null;
    now?: string;
  }
): Promise<string> {
  if (workspaceResourceId) {
    const result = await linkProjectResourceToWorkspaceResource(db, {
      workspaceId,
      projectResourceId,
      workspaceResourceId,
      now,
      countsAsEdit: false
    });
    return result.workspaceResourceId;
  }
  return await ensureProjectResourceWorkspaceResource(db, { workspaceId, projectResourceId });
}

/**
 * The GitHub repository `owner/name` a Git URL names, lower-cased, or null for
 * any other host or shape. Used only to tie an API-verified repository to the
 * resource whose source is that repository's URL.
 */
export function githubRepositoryFullNameFromUrl(url: string): string | null {
  const trimmed = url.trim();
  const match =
    /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed) ??
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (!match) return null;
  return `${match[1]}/${match[2]}`.toLowerCase();
}
