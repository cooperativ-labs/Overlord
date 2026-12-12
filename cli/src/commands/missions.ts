import { missionDisplayIdFromObjectiveRef } from '@overlord/contract';

import { flagValue } from '../args.js';
import { resolveProjectByIdOrName } from '../discover-project-local.js';
import { CliError } from '../errors.js';
import { printJson } from '../output.js';

import { asRecord, type ManagementCommand } from './shared.js';

/** Rows of a mission evidence response: a bare array or an `{ items, total, limit }` page. */
function missionEvidenceItems(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && 'items' in value) {
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) return items;
  }
  return null;
}

export async function listMissions({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const sub = parsed.positional[0];
  if (sub !== 'list') {
    throw new CliError({
      message:
        'Usage: ovld missions list [--status <csv>] [--project-id <id|slug|name>] ' +
        '[--workspace-id <id|slug|name>] [--json]'
    });
  }
  const params = new URLSearchParams();
  const query = flagValue(parsed.flags, '--query');
  // Search accepts a project the way the user says it. The REST filter is
  // UUID-only, so resolve here rather than making people look up an id.
  const projectRef = flagValue(parsed.flags, '--project-id');
  const projectId = projectRef
    ? (
        await resolveProjectByIdOrName({
          backend: runtime.backend,
          projectRef,
          workspaceRef: flagValue(parsed.flags, '--workspace-id')
        })
      ).id
    : undefined;
  const limit = flagValue(parsed.flags, '--limit');
  // `--status` filters status *types* (draft/execute/review/complete/
  // blocked/cancelled), never the project-defined status names shown on a
  // board. Names vary per project (coo:752); types do not.
  const statusTypes = (flagValue(parsed.flags, '--status') ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(value => value !== '');
  if (query) params.set('q', query);
  if (projectId) params.set('projectId', projectId);
  if (statusTypes.length > 0) params.set('statusTypes', statusTypes.join(','));
  if (limit) params.set('limit', limit);
  let missions: unknown[];
  const result = await runtime.backend.get<{ missions: unknown[] }>(
    `/api/missions/search?${params}`
  );
  missions = result.missions;
  if (json) printJson({ missions });
  else {
    for (const mission of missions) {
      const record = asRecord(mission);
      console.log(
        `${record.displayId ?? record.id}\t${record.statusType ?? ''}\t${record.title ?? ''}`
      );
    }
  }
}

export async function readMission({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const sub = parsed.positional[0];
  // Mission read commands take an objective display id too: it names the
  // mission, and it is the identifier an agent is most likely holding.
  const missionRef = parsed.positional[1];
  const missionId = missionRef
    ? (missionDisplayIdFromObjectiveRef(missionRef) ?? missionRef)
    : undefined;
  if (!missionId) {
    throw new CliError({
      message:
        'Usage: ovld mission context|events|deliveries|artifacts|file-changes <missionId> [--json]'
    });
  }
  const pathBySub: Record<string, string> = {
    context: `/api/missions/${encodeURIComponent(missionId)}`,
    events: `/api/missions/${encodeURIComponent(missionId)}/events`,
    artifacts: `/api/missions/${encodeURIComponent(missionId)}/artifacts`,
    'file-changes': `/api/missions/${encodeURIComponent(missionId)}/file-changes`,
    deliveries: `/api/missions/${encodeURIComponent(missionId)}/deliveries`
  };
  const path = sub ? pathBySub[sub] : undefined;
  if (!path) {
    throw new CliError({
      message:
        'Usage: ovld mission context|events|deliveries|artifacts|file-changes <missionId> [--json]'
    });
  }
  const result = await runtime.backend.get<unknown>(path);
  if (json || sub === 'context') printJson(result);
  else {
    const items = missionEvidenceItems(result);
    if (items) for (const row of items) console.log(JSON.stringify(row));
    else printJson(result);
  }
}

export async function showMissionChanges({
  runtime,
  parsed,
  json
}: ManagementCommand): Promise<void> {
  const sub = parsed.positional[0];
  const objectiveRef = flagValue(parsed.flags, '--objective-id');
  const missionId =
    flagValue(parsed.flags, '--mission-id') ?? missionDisplayIdFromObjectiveRef(objectiveRef);
  if (sub !== 'status' || !missionId) {
    throw new CliError({
      message:
        'Usage: ovld changes status --mission-id <id> [--objective-id <id>] [--json] (or --objective-id <mission-display-id>.<key>)'
    });
  }
  // With an objective, the server filters before count and the 200-row cap
  // (ObjectiveFileChangesDto); never partition a capped mission-wide page.
  const query = objectiveRef ? `?objectiveId=${encodeURIComponent(objectiveRef)}` : '';
  const result = await runtime.backend.get<unknown>(
    `/api/missions/${encodeURIComponent(missionId)}/file-changes${query}`
  );
  if (json) {
    printJson(result);
    return;
  }
  for (const row of missionEvidenceItems(result) ?? []) console.log(JSON.stringify(row));
  const record = asRecord(result);
  if (record.truncated === true) {
    console.log(
      `Showing ${String(record.limit)} of ${String(record.total)} changed paths (truncated).`
    );
  }
}
