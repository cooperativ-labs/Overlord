import type { DatabaseClient } from '@overlord/database';
import { createHash } from 'node:crypto';

import { ServiceError } from '../errors.js';

/** Replay of posts and replies retried with the same `clientRequestId`. */

export class RequestReplay extends Error {
  constructor(readonly announcementId: string) {
    super('replay');
  }
}

export function requestDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function replayOrConflict(
  db: DatabaseClient,
  {
    objectiveId,
    clientRequestId,
    digest
  }: { objectiveId: string; clientRequestId: string; digest: string }
): Promise<string | null> {
  const existing = await db.get<{ id: string; request_digest: string }>(
    `SELECT id, request_digest FROM announcements
      WHERE author_objective_id = ? AND client_request_id = ?`,
    [objectiveId, clientRequestId]
  );
  if (!existing) return null;
  if (existing.request_digest !== digest) {
    throw new ServiceError(
      'clientRequestId was already used for a different announcement by this objective',
      'announcement_request_conflict',
      409,
      { announcementId: existing.id }
    );
  }
  return existing.id;
}

/** The reply this objective already wrote under `clientRequestId`, if its body matches. */
export async function replayedReplyId(
  db: DatabaseClient,
  {
    objectiveId,
    clientRequestId,
    digest
  }: { objectiveId: string; clientRequestId: string; digest: string }
): Promise<string | null> {
  const existing = await db.get<{ id: string; announcement_id: string; request_digest: string }>(
    `SELECT id, announcement_id, request_digest FROM announcement_replies
      WHERE author_objective_id = ? AND client_request_id = ?`,
    [objectiveId, clientRequestId]
  );
  if (!existing) return null;
  if (existing.request_digest !== digest) {
    throw replyRequestConflict({
      announcementId: existing.announcement_id,
      replyId: existing.id
    });
  }
  return existing.id;
}

function replyRequestConflict(details?: { announcementId: string; replyId: string }): ServiceError {
  return new ServiceError(
    'clientRequestId was already used for a different reply by this objective',
    'announcement_request_conflict',
    409,
    details
  );
}
