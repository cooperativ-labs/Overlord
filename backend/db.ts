import type { ChangeOperation } from '@overlord/contract';
import {
  applyHostedS3StorageBackend,
  createSqliteClient,
  type DatabaseClient,
  fixupLocalStoragePaths,
  migrateDatabase,
  migratePostgres,
  openDatabase,
  openDatabaseClient,
  resolveAdapter,
  type SqlDialect
} from '@overlord/database';
import type Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

import {
  applyDatabaseEnv,
  loadConfig,
  resolveDatabasePath as resolveConfiguredDatabasePath
} from '../cli/src/config.ts';
import { loadEnvDefaults } from '../cli/src/env.ts';
import { insertEntityChange } from '../packages/core/service/change-feed.ts';
import type { ServiceContext } from '../packages/core/service/context.ts';
import type { ClientDeviceIdentity } from '../packages/core/service/device-identity.ts';
import {
  enqueueWebhookEvent,
  type WebhookEntityRefs,
  type WebhookEventType
} from '../packages/core/service/webhook-events.ts';

import { ENV_PROFILE, REPO_ROOT } from './env-profile.ts';
import { ApiError } from './errors.ts';

loadEnvDefaults(REPO_ROOT, ENV_PROFILE);

export function resolveDatabasePath(): string {
  const explicit = process.env.OVERLORD_SQLITE_PATH;
  if (explicit) {
    return path.isAbsolute(explicit) ? explicit : path.resolve(REPO_ROOT, explicit);
  }
  const config = loadConfig(path.join(REPO_ROOT, 'overlord.toml'), ENV_PROFILE);
  // Bridge any admin-configured cloud DB so auth and the shared adapter agree.
  applyDatabaseEnv(config);
  return resolveConfiguredDatabasePath(config, REPO_ROOT);
}

const databasePath = resolveDatabasePath();
const adapter = resolveAdapter({ databasePath });

// On Local (SQLite) the file is opened synchronously at module load so first-run
// migrations seed an empty database before any request lands. On Postgres this
// stays null — there is no synchronous handle.
let sqliteDb: Database.Database | null = null;

if (adapter.type === 'sqlite') {
  // Open the local Overlord database through the database package so SQLite
  // connection pragmas stay centralized with the adapter runtime.
  sqliteDb = openDatabase({ databasePath });

  // First-run bootstrap: create the schema and seed the first workspace if the
  // database is empty; a no-op once migrated.
  migrateDatabase(sqliteDb);
  fixupLocalStoragePaths(sqliteDb, databasePath);
}

/**
 * The raw synchronous better-sqlite3 handle. **No production code path reads this
 * anymore** — the realtime `data_version` probe and the auth domain queries both
 * go through the async `DatabaseClient` below, which owns the handle. It remains
 * exported solely for the SQLite integration-test harness, which seeds fixtures
 * and asserts rows synchronously; those tests always run on SQLite, where this is
 * the live handle. On Postgres it is null (the cast keeps the test-only call sites
 * untyped-non-null); production never dereferences it, so the previous throwing
 * Postgres shim is no longer needed.
 */
export const db = sqliteDb as Database.Database;
export const DATABASE_DIALECT: SqlDialect = adapter.type;
export let databaseClient: DatabaseClient | null =
  sqliteDb === null ? null : createSqliteClient(sqliteDb);

let databaseInitPromise: Promise<DatabaseClient> | null = null;

export async function initDatabase(): Promise<DatabaseClient> {
  if (databaseClient) {
    await refreshActiveWorkspaceFromClient(databaseClient);
    return databaseClient;
  }
  if (!databaseInitPromise) {
    databaseInitPromise = (async () => {
      const client = await openDatabaseClient(adapter);
      if (client.dialect === 'postgres') {
        await migratePostgres(client);
        // Hosted-only, idempotent: point the seeded storage buckets at the S3
        // backend when the S3_* env vars are present. Local/SQLite installs keep
        // local_fs (this branch never runs for them). Credentials stay in env;
        // only non-secret provider metadata is written to settings_json.
        await applyHostedS3StorageBackend(client);
      }
      databaseClient = client;
      await refreshActiveWorkspaceFromClient(client);
      return client;
    })();
  }
  return databaseInitPromise;
}

export const DATABASE_PATH = databasePath;

// One implementation for backend and core: toISOString() always yields
// `YYYY-MM-DDTHH:MM:SS.mmmZ`, matching the schema's timestamp CHECK constraint.
export { newId, nowIso } from '../packages/core/service/util.ts';

// ---- Workspace / actor resolution ---------------------------------------
//
// A single Overlord database can hold many workspaces, and any number of
// tenants/profiles can be members of one. Each authenticated web request
// tracks its own *active* workspace via `AsyncLocalStorage`
// (`requestContextStorage` below); every read/write below scopes to that
// request-local value through `WORKSPACE`/`getActiveWorkspaceId()`. Only code
// running with no request context (bootstrap, the loopback CLI surface,
// tests) reads/writes the process-wide `defaultWorkspace`/
// `ACTOR_WORKSPACE_USER_ID` fallback `let` bindings — no per-request switch
// (see `setActiveWorkspace`) may leak into them.

export interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  created_at: string;
}

async function oldestWorkspaceRowFromClient(
  client: DatabaseClient
): Promise<WorkspaceRow | undefined> {
  return client.get<WorkspaceRow>(
    `SELECT id, slug, name, kind, created_at FROM workspaces
       WHERE deleted_at IS NULL ORDER BY created_at ASC LIMIT 1`
  );
}

/**
 * The canonical "is this profile an active member of this workspace" lookup:
 * the profile's oldest active `workspace_users` row in `workspaceId`, or
 * `null`. Membership rows are not tombstoned when their workspace is
 * soft-deleted, so this joins live workspaces — a membership in a deleted
 * workspace is not a membership. Every membership/authorization check that
 * starts from a profile (auth resolution, workspace guards, actor
 * attribution) goes through this one query so the definition of "active
 * membership" cannot drift.
 */
export async function findActiveMembershipId(
  workspaceId: string,
  profileId: string,
  client: DatabaseClient = requireDatabaseClient()
): Promise<string | null> {
  const row = await client.get<{ id: string }>(
    `SELECT wu.id FROM workspace_users wu
       JOIN workspaces w ON w.id = wu.workspace_id AND w.deleted_at IS NULL
      WHERE wu.workspace_id = ? AND wu.profile_id = ?
        AND wu.status = 'active' AND wu.deleted_at IS NULL
      ORDER BY wu.created_at ASC LIMIT 1`,
    [workspaceId, profileId]
  );
  return row?.id ?? null;
}

/** Resolve the workspace user that changes in `workspaceId` are attributed to. */
export async function resolveActorForWorkspace(
  workspaceId: string,
  client: DatabaseClient = requireDatabaseClient()
): Promise<string | null> {
  const row = await client.get<{ id: string }>(
    `SELECT id FROM workspace_users
       WHERE workspace_id = ? AND status = 'active' AND deleted_at IS NULL
       ORDER BY created_at ASC LIMIT 1`,
    [workspaceId]
  );
  return row?.id ?? null;
}

/**
 * Resolve the workspace_user row the *current request's authenticated caller*
 * owns in `workspaceId` — their own membership, not the workspace's oldest
 * member. Returns `null` when there is no request-scoped caller to attribute to
 * (the process-default/loopback path) or when the caller has no active
 * membership in the target workspace. Used by `setActiveWorkspace` so a
 * request-scoped switch never clobbers the acting user's attribution with an
 * oldest-member heuristic (e.g. an invitee accepting into a workspace whose
 * oldest member is someone else).
 */
async function resolveRequestActorForWorkspace(
  workspaceId: string,
  client: DatabaseClient = requireDatabaseClient()
): Promise<string | null> {
  const context = requestContextStorage.getStore();
  if (!context) return null;

  // Prefer the profile the request authenticated as; fall back to the profile
  // behind the currently-attributed workspace_user (a different workspace's
  // membership row) so token/session auth that only set the actor still resolves.
  let profileId = context.activeProfileId;
  if (!profileId && context.actorWorkspaceUserId) {
    const actorRow = await client.get<{ profile_id: string }>(
      `SELECT profile_id FROM workspace_users WHERE id = ?`,
      [context.actorWorkspaceUserId]
    );
    profileId = actorRow?.profile_id ?? null;
  }
  if (!profileId) return null;

  return findActiveMembershipId(workspaceId, profileId, client);
}

export interface ActiveWorkspace {
  id: string;
  slug: string;
  name: string;
  kind: string;
}

/**
 * The caller's immutable authorization snapshot for one request. Auth resolves
 * this once from live membership, organization selection, token consent, and
 * role assignments. It is deliberately richer than an active workspace: an
 * aggregate read may fan out over all entries, while an entity operation checks
 * its own derived workspace against this snapshot (`assertWorkspaceInSnapshot`).
 */
export interface AuthorizedWorkspace {
  workspaceId: string;
  workspaceUserId: string;
  roleKeys: string[];
  workspace: ActiveWorkspace;
}

/**
 * The process-wide fallback workspace: the value used for code that runs
 * outside any per-request context (server boot logging, the CLI/loopback
 * surface, background scripts, tests that never call `withRequestContextAsync`).
 * Every *authenticated web request* overrides this with the caller's own
 * resolved workspace via `setActiveWorkspaceContext` — see
 * `requireAuthenticatedSession` (`backend/auth.ts`) — so this default is never
 * consulted for a browser session's tenant-scoped reads. Only
 * `refreshActiveWorkspaceFromClient`/`bindDatabaseClient` (bootstrap/test
 * harness) and `mutateRequestContext`'s no-request-context fallback write to
 * this binding; a request-scoped `setActiveWorkspace` call (from
 * `backend/workspaces.ts`) never does, so one tenant's workspace switch can
 * never leak into another request's or the loopback surface's default.
 *
 * `null` on a zero-workspace boot (no organization/workspace has been created
 * yet — see `organization-workspace-hierarchy.md` Q10): every reader must go
 * through `getActiveWorkspace()`/`getActiveWorkspaceId()` (which throw a clear
 * error for that state) or the `OrNull` variants, never assume this is set.
 */
let defaultWorkspace: ActiveWorkspace | null = null;

/** The workspace user changes are attributed to, once a local account exists. */
let ACTOR_WORKSPACE_USER_ID: string | null = null;

export interface RequestContext {
  activeProfileId: string | null;
  actorWorkspaceUserId: string | null;
  activeTokenId: string | null;
  activeTokenScopes: string[] | null;
  /** Null means unrestricted; an empty array denies every project. */
  activeTokenProjectIds: readonly string[] | null;
  clientDevice: ClientDeviceIdentity | null;
  /** `null` before authentication; otherwise the authoritative request snapshot. */
  authorizedWorkspaces: { organizationId: string | null; workspaces: AuthorizedWorkspace[] } | null;
  /**
   * The tenant this request is scoped to. `null` means the authenticated
   * caller has no active workspace membership — reads/writes that depend on
   * `getActiveWorkspaceId()` must not run in that state (see
   * `getActiveWorkspace()` below), so every permission-gated route rejects it
   * before ever reaching a handler.
   */
  activeWorkspace: ActiveWorkspace | null;
}

function defaultRequestContext(): RequestContext {
  return {
    activeProfileId: null,
    actorWorkspaceUserId: ACTOR_WORKSPACE_USER_ID,
    activeTokenId: ACTIVE_TOKEN_ID,
    activeTokenScopes: ACTIVE_TOKEN_SCOPES,
    activeTokenProjectIds: ACTIVE_TOKEN_PROJECT_IDS,
    clientDevice: null,
    authorizedWorkspaces: null,
    activeWorkspace: defaultWorkspace
  };
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export async function withRequestContextAsync<T>(fn: () => Promise<T>): Promise<T> {
  return requestContextStorage.run(defaultRequestContext(), fn);
}

function requestContext(): RequestContext {
  const store = requestContextStorage.getStore();
  if (store) return store;
  return defaultRequestContext();
}

function mutateRequestContext(next: RequestContext): void {
  const store = requestContextStorage.getStore();
  if (store) {
    store.actorWorkspaceUserId = next.actorWorkspaceUserId;
    store.activeProfileId = next.activeProfileId;
    store.activeTokenId = next.activeTokenId;
    store.activeTokenScopes = next.activeTokenScopes;
    store.activeTokenProjectIds = next.activeTokenProjectIds;
    store.clientDevice = next.clientDevice;
    store.authorizedWorkspaces = next.authorizedWorkspaces;
    store.activeWorkspace = next.activeWorkspace;
    return;
  }
  ACTOR_WORKSPACE_USER_ID = next.actorWorkspaceUserId;
  ACTIVE_TOKEN_ID = next.activeTokenId;
  ACTIVE_TOKEN_SCOPES = next.activeTokenScopes;
  ACTIVE_TOKEN_PROJECT_IDS = next.activeTokenProjectIds;
  // `activeWorkspace` has no legacy module-global fallback to write through to:
  // `defaultWorkspace` is maintained solely by `refreshActiveWorkspaceFromClient`/
  // `bindDatabaseClient`, and this branch only runs when a setter is invoked
  // outside `withRequestContextAsync` (test helpers), which never target it.
}

export function setAuthorizedWorkspacesContext(authorizedWorkspaces: {
  organizationId: string | null;
  workspaces: AuthorizedWorkspace[];
}): void {
  mutateRequestContext({ ...requestContext(), authorizedWorkspaces });
}

export function getAuthorizedWorkspacesContext(): {
  organizationId: string | null;
  workspaces: AuthorizedWorkspace[];
} | null {
  return requestContext().authorizedWorkspaces;
}

/**
 * Workspaces a resource-reference lookup may search.
 *
 * Authenticated requests are limited to their immutable authorization snapshot,
 * including an explicitly empty snapshot. Process-local Local calls have no
 * request snapshot, so they derive the same boundary from the active operator's
 * live memberships rather than losing display-id resolution or widening to
 * every workspace in the database.
 */
export async function getResourceLookupWorkspaceIds(
  client: DatabaseClient = requireDatabaseClient()
): Promise<string[]> {
  const authorized = getAuthorizedWorkspacesContext();
  if (authorized) {
    return authorized.workspaces.map(workspace => workspace.workspaceId);
  }
  const profileId = await resolveActiveProfileId(client);
  if (!profileId) return [];
  const rows = await client.all<{ workspace_id: string }>(
    `SELECT wu.workspace_id
       FROM workspace_users wu
       JOIN workspaces w ON w.id = wu.workspace_id AND w.deleted_at IS NULL
      WHERE wu.profile_id = ? AND wu.status = 'active' AND wu.deleted_at IS NULL
      ORDER BY wu.created_at ASC, wu.id ASC`,
    [profileId]
  );
  return rows.map(row => row.workspace_id);
}

export function getAuthorizedWorkspace(workspaceId: string): AuthorizedWorkspace | null {
  return (
    requestContext().authorizedWorkspaces?.workspaces.find(
      workspace => workspace.workspaceId === workspaceId
    ) ?? null
  );
}

/**
 * Asserts that an entity-derived workspace is in the request's authorization
 * snapshot. Throws when the snapshot is present and does not contain
 * `workspaceId`; `null` and requests without a snapshot pass.
 */
export function assertWorkspaceInSnapshot(workspaceId: string | null): void {
  if (workspaceId && getAuthorizedWorkspacesContext() && !getAuthorizedWorkspace(workspaceId)) {
    throw new Error('Resolved workspace is not authorized for this request');
  }
}

export function getActiveProfileId(): string | null {
  return requestContext().activeProfileId;
}

export function setActiveProfileId(profileId: string | null): void {
  mutateRequestContext({ ...requestContext(), activeProfileId: profileId });
}

export function getActorWorkspaceUserId(): string | null {
  return requestContext().actorWorkspaceUserId;
}

/**
 * Resolve the profile behind the current caller, robustly: the authenticated
 * session/token profile (`getActiveProfileId()`) when set, else the profile
 * behind the currently-attributed workspace_user. Unlike `activeWorkspace`,
 * `activeProfileId` has no process-wide fallback `let` binding — code that
 * runs outside `withRequestContextAsync` (bootstrap, the loopback/CLI
 * surface, tests that call service functions directly) always sees it as
 * `null`, even after `setActiveProfileId`. Every read-side function that needs
 * "the current caller's profile" outside a guaranteed request context should
 * go through this rather than `getActiveProfileId()` alone. Returns `null`
 * when neither resolves (callers needing a hard requirement, e.g. workspace
 * creation, add their own further fallback/throw).
 */
export async function resolveActiveProfileId(
  client: DatabaseClient = requireDatabaseClient()
): Promise<string | null> {
  const activeProfileId = getActiveProfileId();
  if (activeProfileId) return activeProfileId;
  const actorWorkspaceUserId = getActorWorkspaceUserId();
  if (actorWorkspaceUserId) {
    const row = await client.get<{ profile_id: string }>(
      `SELECT profile_id FROM workspace_users WHERE id = ?`,
      [actorWorkspaceUserId]
    );
    if (row) return row.profile_id;
  }
  return null;
}

/**
 * The profile behind the current caller, or ApiError 401 when none resolves.
 * Use for operations that must never run for an anonymous/loopback caller.
 */
export async function requireCallerProfileId(
  client: DatabaseClient = requireDatabaseClient(),
  message = 'Authentication required'
): Promise<string> {
  const profileId = await resolveActiveProfileId(client);
  if (!profileId) throw new ApiError(401, message);
  return profileId;
}

/** The workspace owning live (not soft-deleted) project `projectId`, or `null`. */
export async function findProjectWorkspaceId(
  projectId: string,
  client: DatabaseClient = requireDatabaseClient()
): Promise<string | null> {
  const row = await client.get<{ workspace_id: string }>(
    `SELECT workspace_id FROM projects WHERE id = ? AND deleted_at IS NULL`,
    [projectId]
  );
  return row?.workspace_id ?? null;
}

/**
 * The workspace owning live project `projectId`, or ApiError(`status`,
 * `message`) — 404 "Project not found" by default — when it does not exist.
 */
export async function requireProjectWorkspaceId(
  projectId: string,
  {
    db = requireDatabaseClient(),
    status = 404,
    message = 'Project not found'
  }: { db?: DatabaseClient; status?: number; message?: string } = {}
): Promise<string> {
  const workspaceId = await findProjectWorkspaceId(projectId, db);
  if (!workspaceId) throw new ApiError(status, message);
  return workspaceId;
}

/**
 * The profile behind the current caller, with the loopback local-operator
 * fallback. When nothing resolves: 401 if an authorization snapshot exists (an
 * authenticated request must never be answered with another account), else the
 * oldest active human profile (the single-operator bootstrap / direct-service
 * path), else 409 when no local profile exists.
 */
export async function resolveCallerProfileIdOrLoopbackOperator(
  client: DatabaseClient = requireDatabaseClient()
): Promise<string> {
  const profileId = await resolveActiveProfileId(client);
  if (profileId) return profileId;
  if (getAuthorizedWorkspacesContext()) throw new ApiError(401, 'Authentication required');
  const fallback = await client.get<{ id: string }>(
    `SELECT id FROM profiles
      WHERE kind = 'human' AND status = 'active' AND deleted_at IS NULL
      ORDER BY created_at ASC LIMIT 1`
  );
  if (!fallback) throw new ApiError(409, 'No local user profile exists');
  return fallback.id;
}

/**
 * The tenant scoping this request. Throws if the authenticated caller has no
 * active workspace membership — every query that scopes by workspace must not
 * silently run against some other tenant's data (or the bootstrap default) in
 * that state. `requirePermission`/`actorCan` already reject a null actor before
 * any handler runs, so this only throws for routes that (incorrectly) skip
 * that gate; failing loudly beats leaking cross-tenant.
 */
function getActiveWorkspace(): ActiveWorkspace {
  const workspace = requestContext().activeWorkspace;
  if (workspace === null) {
    throw new Error(
      'No active workspace for this request: the authenticated user has no active workspace membership.'
    );
  }
  return workspace;
}

function getActiveWorkspaceId(): string {
  return getActiveWorkspace().id;
}

/**
 * Non-throwing variant for call sites that must run *before* it's known
 * whether the request has a resolved workspace at all — namely `rbac.ts`'s
 * `workspaceId = getActiveWorkspaceIdOrNull()` defaults. Default parameter
 * expressions evaluate unconditionally when the argument is omitted, even
 * though `actorCan`/`loadActorRoles` short-circuit to "no roles" before ever
 * using `workspaceId` when the actor is null — so that default must not throw,
 * or a no-membership request would 500 instead of the intended clean 403.
 */
function getActiveWorkspaceIdOrNull(): string | null {
  return requestContext().activeWorkspace?.id ?? null;
}

/**
 * Process-local bootstrap workspace used only outside authenticated request
 * scoping (server startup, direct service tests, and loopback compatibility).
 * Request handlers must use authorized/resolved workspace context instead.
 *
 * This is the literal process default: it ignores a per-request override from
 * `setActiveWorkspace` / `setActiveWorkspaceContext`. Call sites that mean
 * "what workspace is this request scoped to" must use
 * `getImplicitWorkspaceIdOrNull()` instead.
 */
export function getBootstrapWorkspaceIdOrNull(): string | null {
  return defaultWorkspace?.id ?? null;
}

/**
 * Implicit workspace for loopback / direct-service callers that omitted an
 * explicit id: the per-request `activeWorkspace` when one is set (including an
 * override from `setActiveWorkspace` inside `withRequestContextAsync`),
 * otherwise the process-wide bootstrap default.
 *
 * Authenticated HTTP that established an authorization snapshot but no ambient
 * workspace returns `null` so those callers must pass an explicit id — Cloud
 * must not silently fall back to this process's bootstrap workspace.
 *
 * `defaultRequestContext()` seeds `activeWorkspace` from the same process
 * default, so this agrees with `getBootstrapWorkspaceIdOrNull()` except where
 * a request explicitly overrode the per-request value.
 *
 * Do **not** use this to ask "is this literally the process bootstrap
 * workspace" (server boot, loopback identity, process-level SQL Studio).
 *
 * Defined here so production call sites do not read `getActiveWorkspaceIdOrNull`
 * directly (`scripts/check-workspace-scoping.mjs` forbids those ambient reads
 * outside this file).
 */
export function getImplicitWorkspaceIdOrNull(): string | null {
  return (
    getActiveWorkspaceIdOrNull() ??
    (getAuthorizedWorkspacesContext() ? null : getBootstrapWorkspaceIdOrNull())
  );
}

/** Point the current request's tenant scoping at `workspace` (or `null` for no active membership). */
export function setActiveWorkspaceContext(workspace: ActiveWorkspace | null): void {
  mutateRequestContext({ ...requestContext(), activeWorkspace: workspace });
}

export function getActiveTokenId(): string | null {
  return requestContext().activeTokenId;
}

export function getActiveTokenScopes(): string[] | null {
  return requestContext().activeTokenScopes;
}

let ACTIVE_TOKEN_PROJECT_IDS: readonly string[] | null = null;

export function getActiveTokenProjectIds(): readonly string[] | null {
  return requestContext().activeTokenProjectIds;
}

export function projectInTokenScope(projectId: string): boolean {
  const ids = getActiveTokenProjectIds();
  return ids === null || ids.includes(projectId);
}

export function getClientDeviceIdentity(): ClientDeviceIdentity | null {
  return requestContext().clientDevice;
}

export function setClientDeviceIdentity(clientDevice: ClientDeviceIdentity | null): void {
  mutateRequestContext({ ...requestContext(), clientDevice });
}

export function buildWebappServiceContext(
  client: DatabaseClient = requireDatabaseClient()
): ServiceContext {
  const workspace = getActiveWorkspace();
  return {
    db: client,
    workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
    actorWorkspaceUserId: getActorWorkspaceUserId(),
    actorTokenId: getActiveTokenId(),
    actorTokenScopes: getActiveTokenScopes(),
    allowedProjectIds: getActiveTokenProjectIds(),
    source: 'webapp',
    clientDevice: getClientDeviceIdentity()
  };
}

/**
 * Like `buildWebappServiceContext`, but scoped to an explicitly-resolved
 * workspace instead of the request's active one (coo:135). For code paths
 * that already authorized access to a specific mission/project and now need a
 * `ServiceContext` for that resource's *own* workspace — e.g. execution-target
 * resolution for a mission in a secondary workspace — rather than silently
 * defaulting to whichever workspace the caller currently has active.
 */
export async function buildWebappServiceContextForWorkspace(
  workspaceId: string,
  client: DatabaseClient = requireDatabaseClient(),
  actorWorkspaceUserId: string | null = getActorWorkspaceUserId()
): Promise<ServiceContext> {
  const workspace = (await client.get(
    `SELECT id, slug, name FROM workspaces WHERE id = ? AND deleted_at IS NULL`,
    [workspaceId]
  )) as { id: string; slug: string; name: string } | undefined;
  if (!workspace) {
    throw new Error(`Workspace ${workspaceId} not found`);
  }
  return {
    db: client,
    workspace,
    actorWorkspaceUserId,
    actorTokenId: getActiveTokenId(),
    actorTokenScopes: getActiveTokenScopes(),
    allowedProjectIds: getActiveTokenProjectIds(),
    source: 'webapp',
    clientDevice: getClientDeviceIdentity()
  };
}

/**
 * Set the process-wide fallback workspace/actor pair directly. This — plus
 * `refreshActiveWorkspaceFromClient`/`bindDatabaseClient` at bootstrap — is the
 * *only* writer of `defaultWorkspace`/`ACTOR_WORKSPACE_USER_ID`. It is not
 * exported: the sole caller is `setActiveWorkspace`'s no-request-context
 * branch below (the single-operator/loopback/bootstrap/test path). No
 * request-scoped call site may reach this — an authenticated multi-user
 * request always has a request context, so it always takes the other branch.
 */
function setProcessDefaultWorkspace(
  workspace: ActiveWorkspace | null,
  actorWorkspaceUserId: string | null
): void {
  defaultWorkspace = workspace;
  ACTOR_WORKSPACE_USER_ID = actorWorkspaceUserId;
}

/**
 * Switch the active workspace scoped to the *caller's own context*.
 *
 * - **Request-scoped** (called from inside a request — every authenticated
 *   `/api/*` handler runs inside `withRequestContextAsync`, so this covers
 *   `createWorkspace`/`acceptWorkspaceInvitation`/`switchWorkspace`/etc. in
 *   `backend/workspaces.ts`): mutates *only* that request's own tenant scoping
 *   via `mutateRequestContext`, and attributes subsequent changes to the
 *   *acting caller's own* membership in the target workspace
 *   (`resolveRequestActorForWorkspace`), never the workspace's oldest member.
 *   This is what makes `acceptInvitation` attribute the join to the invitee,
 *   not to whoever created the workspace first. It never touches the
 *   process-wide globals, so one tenant's workspace switch can never leak
 *   into another concurrent request's default or the loopback CLI surface's
 *   default — each browser session resolves its own workspace from its own
 *   memberships in `requireAuthenticatedSession` regardless of this fallback.
 * - **No request context** (bootstrap/tests/loopback — no production request
 *   handler ever runs outside one): there is no authenticated caller to
 *   attribute to, so it falls back to the workspace's oldest active member
 *   (`resolveActorForWorkspace`) and writes the process-wide fallback via
 *   `setProcessDefaultWorkspace`.
 *
 * Returns the new workspace row, or `null` if `id` does not resolve to an
 * existing (non-deleted) workspace.
 */
export async function setActiveWorkspace(id: string): Promise<WorkspaceRow | null> {
  const row = await loadWorkspaceRowAsync(id);
  if (!row) return null;
  const workspace: ActiveWorkspace = { id: row.id, slug: row.slug, name: row.name, kind: row.kind };

  if (!requestContextStorage.getStore()) {
    const actorWorkspaceUserId = await resolveActorForWorkspace(row.id);
    setProcessDefaultWorkspace(workspace, actorWorkspaceUserId);
    return row;
  }

  const actorWorkspaceUserId =
    (await resolveRequestActorForWorkspace(row.id)) ?? (await resolveActorForWorkspace(row.id));
  mutateRequestContext({
    ...requestContext(),
    activeWorkspace: workspace,
    actorWorkspaceUserId
  });
  return row;
}

async function loadWorkspaceRowAsync(
  id: string,
  client: DatabaseClient = requireDatabaseClient()
): Promise<WorkspaceRow | undefined> {
  return client.get<WorkspaceRow>(
    `SELECT id, slug, name, kind, created_at FROM workspaces
       WHERE id = ? AND deleted_at IS NULL`,
    [id]
  );
}

/** Resolve a workspace row by id. Exported for auth's per-request/per-token resolution. */
export const loadWorkspaceRow = loadWorkspaceRowAsync;

/**
 * Refresh the process-wide fallback workspace from whatever the database
 * currently holds. A fresh, unonboarded instance has **zero** workspaces
 * (Q10) — that is not an error: the fallback becomes `null` and every reader
 * of `getActiveWorkspace()`/`WORKSPACE` throws its normal clear error until
 * onboarding creates the first organization + workspace.
 */
async function refreshActiveWorkspaceFromClient(client: DatabaseClient): Promise<void> {
  const row = await oldestWorkspaceRowFromClient(client);
  if (!row) {
    setProcessDefaultWorkspace(null, null);
    return;
  }
  setProcessDefaultWorkspace(
    { id: row.id, slug: row.slug, name: row.name, kind: row.kind },
    await resolveActorForWorkspace(row.id, client)
  );
}

/**
 * Per-request token auth context. `ACTIVE_TOKEN_SCOPES` is the set of scope grant
 * patterns carried by the authenticating `USER_TOKEN` (`null` = session/loopback
 * auth or a `full` token, i.e. no token-level restriction). `ACTIVE_TOKEN_ID`
 * attributes mutations to the token in the change feed. Both are live `let`
 * bindings reset at the start of every authenticated request; the server handles
 * requests sequentially with synchronous better-sqlite3 handlers, so a per-request
 * global is safe and mirrors the existing `ACTOR_WORKSPACE_USER_ID` pattern.
 */
let ACTIVE_TOKEN_SCOPES: string[] | null = null;
let ACTIVE_TOKEN_ID: string | null = null;

/**
 * Point request attribution at the workspace user resolved from an authenticated
 * web session (or the loopback-trusted local operator). This auth method carries
 * no token-level restriction, so token scope/id are cleared.
 */
export function setActiveWorkspaceUser(workspaceUserId: string | null): void {
  mutateRequestContext({
    ...requestContext(),
    actorWorkspaceUserId: workspaceUserId,
    activeTokenId: null,
    activeTokenScopes: null,
    activeTokenProjectIds: null
  });
}

/**
 * Point request attribution at the workspace user a `USER_TOKEN` authenticated as,
 * recording its scope grants (for the `requirePermission` gate) and id (for change
 * attribution). `scopeGrants === null` means a `full` token (no restriction).
 */
export function setActiveTokenAuth({
  workspaceUserId,
  tokenId,
  scopeGrants,
  projectIds = null
}: {
  workspaceUserId: string | null;
  tokenId: string | null;
  scopeGrants: string[] | null;
  projectIds?: string[] | null;
}): void {
  mutateRequestContext({
    ...requestContext(),
    actorWorkspaceUserId: workspaceUserId,
    activeTokenId: tokenId,
    activeTokenScopes:
      projectIds !== null
        ? (scopeGrants ?? [])
        : scopeGrants && scopeGrants.length > 0
          ? scopeGrants
          : null,
    activeTokenProjectIds: projectIds === null ? null : Object.freeze([...projectIds])
  });
}

/**
 * Re-read the active workspace row after it was mutated in place (e.g. a
 * rename) so `getActiveWorkspace()`/`WORKSPACE` — and everything derived from
 * them, like `/api/meta` — reflect the new values. Refreshes both the current
 * request's tenant scoping and the process-wide fallback when they pointed at
 * the same (just-renamed) workspace.
 */
export async function reloadActiveWorkspace(): Promise<void> {
  const id = getActiveWorkspaceId();
  const row = await loadWorkspaceRowAsync(id);
  if (!row) return;
  const refreshed: ActiveWorkspace = { id: row.id, slug: row.slug, name: row.name, kind: row.kind };
  if (id === defaultWorkspace?.id) defaultWorkspace = refreshed;
  if (requestContextStorage.getStore()) setActiveWorkspaceContext(refreshed);
}

export function requireDatabaseClient(): DatabaseClient {
  if (!databaseClient) {
    throw new Error(
      'Database has not been initialized. Call initDatabase() during server startup.'
    );
  }
  return databaseClient;
}

/**
 * Case-insensitive ascending ORDER BY term for a text column. The dialect is
 * read from the bound client, not the process default: the Postgres
 * conformance batteries bind a Postgres client into a SQLite process.
 */
export function orderByLabelAsc(
  column: string,
  client: DatabaseClient = requireDatabaseClient()
): string {
  return client.dialect === 'sqlite' ? `${column} COLLATE NOCASE ASC` : `LOWER(${column}) ASC`;
}

/** Test harness: point server modules at an already-migrated client. */
export async function bindDatabaseClient(client: DatabaseClient): Promise<void> {
  databaseClient = client;
  await refreshActiveWorkspaceFromClient(client);
}

/**
 * The handle the auth domain queries run against. The async `DatabaseClient`
 * speaks `?` placeholders on both SQLite and Postgres, so one handle serves both
 * editions — there is no longer a dialect branch or a raw synchronous handle here.
 */
export function authDomainDatabase(): DatabaseClient {
  return requireDatabaseClient();
}

export function serviceDatabaseClient(): DatabaseClient {
  // The service layer is async on both dialects: always hand back the resolved
  // async DatabaseClient (a SqliteClient wrapping the better-sqlite3 handle on
  // Local), never the raw synchronous better-sqlite3 handle.
  return requireDatabaseClient();
}

// ---- entity_changes writer ----------------------------------------------

export interface RecordChangeInput {
  entityType: string;
  entityId: string;
  operation: ChangeOperation;
  entityRevision?: number | null;
  projectId?: string | null;
  missionId?: string | null;
  objectiveId?: string | null;
  changedFields?: string[];
  /** Owning workspace resolved by the operation; never inferred from ambient state. */
  workspaceId: string;
  /** Optional explicit actor; when omitted, resolve this profile's membership in workspaceId. */
  actorWorkspaceUserId?: string | null;
}

export interface WorkspaceActorScope {
  workspaceId: string;
  workspaceUserId: string | null;
}

/**
 * Live check that the actor a change is attributed to still belongs to
 * `workspaceId`. The request's authorization snapshot can outlive a membership
 * removed after authentication, so REST writes that go through a core service
 * (whose change feed trusts its context) call this inside their transaction;
 * `recordChange` runs it itself.
 */
export async function assertLiveActorMembership(
  client: DatabaseClient,
  workspaceId: string,
  actorWorkspaceUserId: string
): Promise<void> {
  const matchingMembership = await client.get(
    `SELECT 1 FROM workspace_users
      WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [actorWorkspaceUserId, workspaceId]
  );
  if (!matchingMembership) {
    throw new Error('recordChange actor membership does not belong to the supplied workspace');
  }
}

/**
 * Append a row to the `entity_changes` feed. This must run inside the same
 * transaction as the domain mutation so the realtime feed never diverges from
 * the data. The realtime poller turns these rows into SSE deltas.
 */
export async function recordChange(
  input: RecordChangeInput,
  client: DatabaseClient = requireDatabaseClient()
): Promise<void> {
  let actorWorkspaceUserId = input.actorWorkspaceUserId;
  if (actorWorkspaceUserId === undefined) {
    const profileId = await resolveActiveProfileId(client);
    actorWorkspaceUserId = profileId
      ? await findActiveMembershipId(input.workspaceId, profileId, client)
      : null;
  } else if (actorWorkspaceUserId) {
    await assertLiveActorMembership(client, input.workspaceId, actorWorkspaceUserId);
  }
  await insertEntityChange(client, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    missionId: input.missionId,
    objectiveId: input.objectiveId,
    entityType: input.entityType,
    entityId: input.entityId,
    operation: input.operation,
    entityRevision: input.entityRevision,
    changedFields: input.changedFields,
    actorWorkspaceUserId,
    actorTokenId: getActiveTokenId(),
    source: 'webapp'
  });
}

/**
 * REST-layer change attribution for writes that go through a core service and
 * append their own `entity_changes` rows (such as the mission item service):
 * the explicit actor when given, else the caller's membership in `workspaceId`,
 * as `recordChange` resolves it.
 */
export async function restChangeAttribution(
  workspaceId: string,
  client: DatabaseClient = requireDatabaseClient(),
  actorWorkspaceUserId?: string | null
): Promise<{ actorWorkspaceUserId: string | null; actorTokenId: string | null; source: 'webapp' }> {
  let actor = actorWorkspaceUserId;
  if (actor === undefined) {
    const profileId = await resolveActiveProfileId(client);
    actor = profileId ? await findActiveMembershipId(workspaceId, profileId, client) : null;
  }
  return { actorWorkspaceUserId: actor, actorTokenId: getActiveTokenId(), source: 'webapp' };
}

// ---- webhook outbox enqueue ----------------------------------------------

export interface EnqueueWebhookEventInput {
  type: WebhookEventType;
  projectId: string | null;
  entity: WebhookEntityRefs;
  scope: WorkspaceActorScope;
}

/**
 * REST-layer counterpart to `recordChange`: matches active `webhook_subscriptions`
 * and appends `outbox_messages` rows in the same transaction as the domain
 * mutation. Must be called from every REST-originated status/delivery choke
 * point that the protocol/service core also covers (see
 * `packages/core/service/webhook-events.ts`), so no origin path silently skips
 * webhook delivery.
 */
export async function enqueueWebhookEventRest(
  input: EnqueueWebhookEventInput,
  client: DatabaseClient = requireDatabaseClient()
): Promise<void> {
  const ctx: ServiceContext = {
    db: client,
    workspace: { id: input.scope.workspaceId, slug: '', name: '' },
    actorWorkspaceUserId: input.scope.workspaceUserId,
    source: 'webapp'
  };
  await enqueueWebhookEvent(ctx, {
    type: input.type,
    projectId: input.projectId,
    entity: input.entity
  });
}

/** Hold PostgreSQL feed writers until the reader has observed all earlier
 * inserts. An identity sequence alone is not ordered by commit. Every feed
 * insert takes the feed gate in shared mode before allocating its identity and
 * holds it until commit or rollback (migration
 * `20261121180000_entity_change_feed_gate`, ADR 0103). The reader takes it in
 * exclusive mode, so it waits for in-flight writers and holds new ones off until
 * the read completes. The gate is an advisory lock and does not conflict with
 * autovacuum. A feed-writing transaction cannot read through this helper. */
export async function withCommittedFeed<T>(
  client: DatabaseClient,
  read: (client: DatabaseClient) => Promise<T>
): Promise<T> {
  return client.transaction(async tx => {
    if (tx.dialect === 'postgres') {
      await tx.exec("SET LOCAL lock_timeout = '2s'");
      await tx.get('SELECT entity_changes_feed_read_gate()');
    }
    return read(tx);
  });
}

/** Read both feed bounds inside the transaction supplied by withCommittedFeed. */
export async function readCommittedFeedBounds(
  tx: DatabaseClient
): Promise<{ highWaterMark: number; retainedThrough: number }> {
  const row = await tx.get<{ seq: number | null; retained_through: number }>(
    `SELECT (SELECT MAX(seq) FROM entity_changes) AS seq, retained_through FROM entity_change_retention WHERE id = 1`
  );
  if (!row) throw new Error('Change-feed retention boundary is missing');
  const retainedThrough = Number(row.retained_through);
  return { highWaterMark: Math.max(Number(row.seq ?? 0), retainedThrough), retainedThrough };
}

export async function currentMaxSeq(
  client: DatabaseClient = requireDatabaseClient()
): Promise<number> {
  return withCommittedFeed(client, async tx => (await readCommittedFeedBounds(tx)).highWaterMark);
}
