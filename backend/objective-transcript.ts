import { PERMISSIONS } from '@overlord/auth';

import {
  parseTranscriptRead,
  readObjectiveTranscript
} from '../packages/core/service/objective-transcript.ts';

import { getActiveTokenProjectIds, requireDatabaseClient } from './db.ts';
import { authorizedWorkspaceScopesInActiveOrganization } from './repository.ts';

export async function listObjectiveTranscript(query: Record<string, unknown> = {}) {
  const read = parseTranscriptRead(query);
  const db = requireDatabaseClient();
  const workspaceIds = (
    await authorizedWorkspaceScopesInActiveOrganization(
      [PERMISSIONS.MISSION_READ, PERMISSIONS.OBJECTIVE_READ],
      db
    )
  ).map(scope => scope.workspaceId);
  return readObjectiveTranscript({
    db,
    workspaceIds,
    allowedProjectIds: getActiveTokenProjectIds(),
    read
  });
}
