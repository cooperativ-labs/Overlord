import { PERMISSIONS } from '@overlord/auth';
import type {
  HumanActionResolutionOutcome,
  HumanActionResolutionStatus,
  MissionItemDto,
  ResolveMissionItemBody
} from '@overlord/contract';
import { MISSION_ITEM_STATUS_REASON_MAX_LENGTH } from '@overlord/database';

import {
  closeMissionItem,
  getMissionItem,
  type MissionItem,
  type MissionItemWriteResult,
  restoreMissionItem
} from '../packages/core/service/mission-items.ts';
import { lockMissionObjectiveQueue } from '../packages/core/service/objective-queue.ts';

import {
  findActiveMembershipId,
  nowIso,
  requireDatabaseClient,
  resolveActiveProfileId,
  restChangeAttribution
} from './db.ts';
import { RESOLUTION_STATUSES, toResolverDto } from './deferred-work.ts';
import { ApiError } from './errors.ts';
import { requireMissionPermission } from './rbac.ts';

/**
 * A person's decisions on `mission_items` (coo:1260, contract v173): close an
 * item as `done` or `dismissed`, or restore it. The deferred-work resolution
 * routes of a delivery card and the item resolution routes both write through
 * here, so a decision made on either surface is the same row.
 */

/** The actor a person's decision is recorded under: the caller's membership in the workspace. */
async function personActor(workspaceId: string, fallback: string): Promise<string> {
  const profileId = await resolveActiveProfileId();
  if (!profileId) return fallback;
  return (await findActiveMembershipId(workspaceId, profileId)) ?? fallback;
}

function writeFailure(
  result: Extract<MissionItemWriteResult, { ok: false }>,
  openOnly = false
): ApiError {
  if (openOnly && (result.problem === 'not_open' || result.problem === 'superseded')) {
    return new ApiError(
      409,
      `The item is ${result.item?.status ?? 'no longer open'}; only open items are closed here.`,
      undefined,
      result.problem === 'superseded' ? 'mission_item_superseded' : 'mission_item_not_open'
    );
  }
  switch (result.problem) {
    case 'not_found':
    case 'other_mission':
    case 'forbidden':
    case 'restored_by_person':
      return new ApiError(404, 'Mission item not found');
    case 'superseded':
      return new ApiError(
        409,
        'A superseded item cannot be restored',
        undefined,
        'mission_item_superseded'
      );
    case 'not_open':
      return new ApiError(409, 'The item changed while this request ran. Reload it and try again.');
  }
}

export interface PersonCloseInput {
  itemId: string;
  workspaceId: string;
  /** The authorized membership; the decision is attributed to the caller's own membership when found. */
  workspaceUserId: string;
  status: HumanActionResolutionStatus;
  reason?: string | null;
  outcome?: HumanActionResolutionOutcome | null;
  outcomeRef?: string | null;
  /** Refuse (409) unless the item is still `open`; see `closeMissionItem`. */
  openOnly?: boolean;
  /** The surface recorded on the entity change; the REST routes are `webapp`. */
  source?: 'webapp' | 'protocol';
}

/** Closes an item as a person's decision and requests a fresh mission summary in the same transaction. */
export async function closeMissionItemAsPerson(input: PersonCloseInput): Promise<MissionItem> {
  const actor = await personActor(input.workspaceId, input.workspaceUserId);
  const now = nowIso();
  return requireDatabaseClient().transaction(async tx => {
    const item = await getMissionItem(tx, input.itemId);
    if (!item) throw new ApiError(404, 'Mission item not found');
    // Delivery locks the mission before summary/items; use that order here too.
    await lockMissionObjectiveQueue(tx, item.missionId);
    const result = await closeMissionItem(tx, {
      itemId: input.itemId,
      status: input.status,
      reason: input.reason ?? null,
      resolver: { kind: 'person', workspaceUserId: actor },
      outcome: input.outcome ?? null,
      outcomeRef: input.outcomeRef ?? null,
      openOnly: input.openOnly ?? false,
      attribution: {
        ...(await restChangeAttribution(input.workspaceId, tx, actor)),
        source: input.source ?? 'webapp'
      },
      now
    });
    if (!result.ok) throw writeFailure(result, input.openOnly ?? false);
    return result.item;
  });
}

/**
 * Restores a closed item as a person. An open item is returned unchanged. A
 * superseded item answers 409 `mission_item_superseded`, or with
 * `supersededUnchanged` is returned unchanged (the delivery card's reopen,
 * which has always been a no-op on an unresolved item).
 */
export async function restoreMissionItemAsPerson({
  itemId,
  workspaceId,
  workspaceUserId,
  supersededUnchanged = false,
  source = 'webapp'
}: {
  itemId: string;
  workspaceId: string;
  workspaceUserId: string;
  supersededUnchanged?: boolean;
  /** The surface recorded on the entity change; the REST routes are `webapp`. */
  source?: 'webapp' | 'protocol';
}): Promise<MissionItem> {
  const actor = await personActor(workspaceId, workspaceUserId);
  const now = nowIso();
  return requireDatabaseClient().transaction(async tx => {
    const item = await getMissionItem(tx, itemId);
    if (!item) throw new ApiError(404, 'Mission item not found');
    await lockMissionObjectiveQueue(tx, item.missionId);
    const result = await restoreMissionItem(tx, {
      itemId,
      attribution: { ...(await restChangeAttribution(workspaceId, tx, actor)), source },
      now
    });
    if (!result.ok) {
      if (supersededUnchanged && result.problem === 'superseded' && result.item) {
        return result.item;
      }
      throw writeFailure(result);
    }
    return result.item;
  });
}

export function toMissionItemDto(item: MissionItem): MissionItemDto {
  return {
    id: item.id,
    missionId: item.missionId,
    objectiveId: item.objectiveId,
    deliveryId: item.deliveryId,
    kind: item.kind,
    text: item.text,
    status: item.status,
    reason: item.statusReason,
    resolvedBy: item.resolvedBy ? toResolverDto(item.resolvedBy, item.missionId) : null,
    resolvedAt: item.resolvedAt,
    outcome: item.outcome,
    outcomeRef: item.outcome === null ? null : item.outcomeRef,
    reportedAt: item.reportedAt,
    revision: item.revision
  };
}

/**
 * Loads an item a person may change: it exists, its delivery is live, and the
 * caller holds `mission:update` on its mission (a project token only within
 * its projects). Every refusal short of a permission denial answers 404.
 */
async function requireWritableItem(
  itemId: string
): Promise<{ item: MissionItem; workspaceId: string; workspaceUserId: string }> {
  const db = requireDatabaseClient();
  const item = typeof itemId === 'string' && itemId ? await getMissionItem(db, itemId) : null;
  const liveDelivery =
    item &&
    (await db.get(`SELECT 1 FROM deliveries WHERE id = ? AND deleted_at IS NULL`, [
      item.deliveryId
    ]));
  if (!item || !liveDelivery) throw new ApiError(404, 'Mission item not found');
  try {
    const scope = await requireMissionPermission({
      missionRef: item.missionId,
      permission: PERMISSIONS.MISSION_UPDATE,
      db
    });
    return { item, workspaceId: scope.workspaceId, workspaceUserId: scope.workspaceUserId };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      throw new ApiError(404, 'Mission item not found');
    }
    throw error;
  }
}

function parseItemResolution(body: unknown): {
  status: HumanActionResolutionStatus;
  reason: string | null;
} {
  const input = body && typeof body === 'object' ? (body as Partial<ResolveMissionItemBody>) : {};
  const { status, reason } = input;
  if (typeof status !== 'string' || !RESOLUTION_STATUSES.has(status)) {
    throw new ApiError(400, "status must be 'done' or 'dismissed'");
  }
  if (reason !== undefined && reason !== null && typeof reason !== 'string') {
    throw new ApiError(400, 'reason must be a string');
  }
  const trimmed = reason?.trim() ?? '';
  if (trimmed.length > MISSION_ITEM_STATUS_REASON_MAX_LENGTH) {
    throw new ApiError(
      400,
      `reason must be at most ${MISSION_ITEM_STATUS_REASON_MAX_LENGTH} characters`
    );
  }
  return { status: status as HumanActionResolutionStatus, reason: trimmed || null };
}

/** `PUT /api/mission-items/:id/resolution`: a person closes any item. */
export async function resolveMissionItem(itemId: string, body: unknown): Promise<MissionItemDto> {
  const { status, reason } = parseItemResolution(body);
  const { item, workspaceId, workspaceUserId } = await requireWritableItem(itemId);
  return toMissionItemDto(
    await closeMissionItemAsPerson({
      itemId: item.id,
      workspaceId,
      workspaceUserId,
      status,
      reason
    })
  );
}

/** `DELETE /api/mission-items/:id/resolution`: a person restores a closed item. */
export async function restoreMissionItemResolution(itemId: string): Promise<MissionItemDto> {
  const { item, workspaceId, workspaceUserId } = await requireWritableItem(itemId);
  return toMissionItemDto(
    await restoreMissionItemAsPerson({ itemId: item.id, workspaceId, workspaceUserId })
  );
}

// ---- Session-less batch decisions (protocol `resolve-items`) ---------------

/** At most this many entries per `resolve-items` call, as for `close-items`. */
export const RESOLVE_ITEMS_MAX_ENTRIES = 50;

export interface ResolveItemsEntry {
  id: string;
  status: HumanActionResolutionStatus;
  reason: string;
}

export type ResolveItemsSkipProblem =
  | 'not_found'
  | 'forbidden'
  | 'not_open'
  | 'superseded'
  | 'duplicate';

export interface ResolveItemsResult {
  responseShapeVersion: 1;
  closed: Array<{
    id: string;
    kind: MissionItem['kind'];
    status: HumanActionResolutionStatus;
    reason: string | null;
    missionId: string;
    missionDisplayId: string | null;
  }>;
  skipped: Array<{
    id: string;
    problem: ResolveItemsSkipProblem;
    currentStatus?: MissionItem['status'];
    message: string;
  }>;
}

/**
 * Validates `resolve-items` entries before any write: 1..50 objects of
 * `{ id, status: done|dismissed, reason }` with a non-empty reason of at most
 * 280 characters. An unattended caller always explains its decision.
 */
export function parseResolveItemsEntries(raw: unknown): ResolveItemsEntry[] {
  const invalid = (message: string) => new ApiError(400, message, undefined, 'invalid_input');
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > RESOLVE_ITEMS_MAX_ENTRIES) {
    throw invalid(`closeItems must contain 1..${RESOLVE_ITEMS_MAX_ENTRIES} entries`);
  }
  return raw.map((entry, index) => {
    const value = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
    const id = typeof value?.id === 'string' ? value.id.trim() : '';
    if (!id) throw invalid(`closeItems[${index}].id must be a non-empty string`);
    const status = value?.status;
    if (typeof status !== 'string' || !RESOLUTION_STATUSES.has(status)) {
      throw invalid(`closeItems[${index}].status must be 'done' or 'dismissed'`);
    }
    const reason = typeof value?.reason === 'string' ? value.reason.trim() : '';
    if (!reason || reason.length > MISSION_ITEM_STATUS_REASON_MAX_LENGTH) {
      throw invalid(
        `closeItems[${index}].reason is required, at most ${MISSION_ITEM_STATUS_REASON_MAX_LENGTH} characters`
      );
    }
    return { id, status: status as HumanActionResolutionStatus, reason };
  });
}

function skippedFor(
  id: string,
  item: MissionItem | null,
  problem: ResolveItemsSkipProblem
): ResolveItemsResult['skipped'][number] {
  const messages: Record<ResolveItemsSkipProblem, string> = {
    not_found: 'No live item with this id is visible to you. Re-read open items and retry.',
    forbidden: 'You lack mission:update on this item’s mission; ask a person to decide it.',
    not_open: 'The item was already decided. Leave it; re-read open items for current work.',
    superseded: 'A later delivery of its objective replaced this item; nothing to decide.',
    duplicate: 'This id appeared earlier in the same call and was handled there.'
  };
  return {
    id,
    problem,
    ...(item && problem !== 'not_found' && problem !== 'forbidden'
      ? { currentStatus: item.status }
      : {}),
    message: messages[problem]
  };
}

/**
 * `resolve-items`: close open items of any missions the caller may update, as
 * the caller's own (person) decision, without an attached session. Each entry
 * is authorized and written on its own (`mission:update` on the item's mission,
 * token project scope, live delivery), so one refusal never blocks the rest.
 * Only `open` items are closed: an earlier decision is never overwritten and a
 * superseded row is never decided. Every close records a `mission_item` change
 * with source `protocol`.
 */
export async function resolveMissionItemsAsPerson(
  entries: readonly ResolveItemsEntry[]
): Promise<ResolveItemsResult> {
  const result: ResolveItemsResult = { responseShapeVersion: 1, closed: [], skipped: [] };
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      result.skipped.push(skippedFor(entry.id, null, 'duplicate'));
      continue;
    }
    seen.add(entry.id);
    let target: Awaited<ReturnType<typeof requireWritableItem>>;
    try {
      target = await requireWritableItem(entry.id);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
        result.skipped.push(
          skippedFor(entry.id, null, error.status === 403 ? 'forbidden' : 'not_found')
        );
        continue;
      }
      throw error;
    }
    if (target.item.status !== 'open') {
      const problem = target.item.status === 'superseded' ? 'superseded' : 'not_open';
      result.skipped.push(skippedFor(entry.id, target.item, problem));
      continue;
    }
    let closed: MissionItem;
    try {
      closed = await closeMissionItemAsPerson({
        itemId: target.item.id,
        workspaceId: target.workspaceId,
        workspaceUserId: target.workspaceUserId,
        status: entry.status,
        reason: entry.reason,
        openOnly: true,
        source: 'protocol'
      });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        const current = await getMissionItem(requireDatabaseClient(), entry.id);
        const problem: ResolveItemsSkipProblem =
          error.status === 404 || !current
            ? 'not_found'
            : current.status === 'superseded'
              ? 'superseded'
              : 'not_open';
        result.skipped.push(skippedFor(entry.id, current, problem));
        continue;
      }
      throw error;
    }
    const mission = await requireDatabaseClient().get<{ display_id: string }>(
      `SELECT display_id FROM missions WHERE id = ?`,
      [closed.missionId]
    );
    result.closed.push({
      id: closed.id,
      kind: closed.kind,
      status: closed.status as HumanActionResolutionStatus,
      reason: closed.statusReason,
      missionId: closed.missionId,
      missionDisplayId: mission?.display_id ?? null
    });
  }
  return result;
}

// ---- Session-less restore (protocol `restore-items`, ADR 0131) -------------

export type RestoreItemsSkipProblem = 'not_found' | 'forbidden' | 'superseded' | 'duplicate';

export interface RestoreItemsResult {
  responseShapeVersion: 1;
  restored: Array<{
    id: string;
    kind: MissionItem['kind'];
    /** `open`, or `superseded` when a newer delivery replaced its objective's items meanwhile. */
    status: MissionItem['status'];
    /** False when the item was already open; nothing was written. */
    changed: boolean;
    missionId: string;
  }>;
  skipped: Array<{
    id: string;
    problem: RestoreItemsSkipProblem;
    currentStatus?: MissionItem['status'];
    message: string;
  }>;
}

/** Validates `restore-items` ids before any write: 1..50 non-empty strings. */
export function parseRestoreItemIds(raw: unknown): string[] {
  const invalid = (message: string) => new ApiError(400, message, undefined, 'invalid_input');
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > RESOLVE_ITEMS_MAX_ENTRIES) {
    throw invalid(`itemIds must contain 1..${RESOLVE_ITEMS_MAX_ENTRIES} ids`);
  }
  return raw.map((value, index) => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id) throw invalid(`itemIds[${index}] must be a non-empty string`);
    return id;
  });
}

const RESTORE_SKIP_MESSAGES: Record<RestoreItemsSkipProblem, string> = {
  not_found: 'No live item with this id is visible to you.',
  forbidden: 'You lack mission:update on this item’s mission.',
  superseded: 'A later delivery of its objective replaced this item, so it cannot be reopened.',
  duplicate: 'This id appeared earlier in the same call and was handled there.'
};

/**
 * `restore-items`: reopen closed items (the webapp's `DELETE
 * /api/mission-items/{id}/resolution`, per item) as the caller, without an attached
 * session. It is the Undo of `resolve-items`. Each id is authorized on its own mission
 * (`mission:update`, token project scope, live delivery); a refusal is reported for that id
 * and never blocks the rest. An open item is returned unchanged; a superseded one is skipped.
 */
export async function restoreMissionItemsAsPerson(
  ids: readonly string[]
): Promise<RestoreItemsResult> {
  const result: RestoreItemsResult = { responseShapeVersion: 1, restored: [], skipped: [] };
  const seen = new Set<string>();
  const skip = (id: string, problem: RestoreItemsSkipProblem, item: MissionItem | null) =>
    result.skipped.push({
      id,
      problem,
      ...(item && problem === 'superseded' ? { currentStatus: item.status } : {}),
      message: RESTORE_SKIP_MESSAGES[problem]
    });
  for (const id of ids) {
    if (seen.has(id)) {
      skip(id, 'duplicate', null);
      continue;
    }
    seen.add(id);
    let target: Awaited<ReturnType<typeof requireWritableItem>>;
    try {
      target = await requireWritableItem(id);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 403)) {
        skip(id, error.status === 403 ? 'forbidden' : 'not_found', null);
        continue;
      }
      throw error;
    }
    if (target.item.status === 'superseded') {
      skip(id, 'superseded', target.item);
      continue;
    }
    let restored: MissionItem;
    try {
      restored = await restoreMissionItemAsPerson({
        itemId: target.item.id,
        workspaceId: target.workspaceId,
        workspaceUserId: target.workspaceUserId,
        source: 'protocol'
      });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        const current = await getMissionItem(requireDatabaseClient(), id);
        skip(id, current?.status === 'superseded' ? 'superseded' : 'not_found', current);
        continue;
      }
      throw error;
    }
    result.restored.push({
      id: restored.id,
      kind: restored.kind,
      status: restored.status,
      changed: target.item.status !== 'open',
      missionId: restored.missionId
    });
  }
  return result;
}
