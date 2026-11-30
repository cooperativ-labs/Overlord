import { ServiceError } from '../packages/core/service/errors.ts';
import { asRecord } from '../packages/core/service/execution-requests.ts';

/** The only status filter a paged read accepts today. */
const PAGED_REQUEST_STATUSES = ['open'] as const;
export type PagedRequestStatus = (typeof PAGED_REQUEST_STATUSES)[number];
const DEFAULT_REQUEST_PAGE_LIMIT = 100;
const MAX_REQUEST_PAGE_LIMIT = 200;
const MAX_REQUEST_CURSOR_LENGTH = 512;
const ISO_CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/;

/**
 * A paged read of a mission's requests (`status`, `limit` or `cursor` supplied).
 *
 * Absent (`null`) means the legacy read: newest first, at most 200, no `page` member.
 */
export type AgentRequestPageQuery = {
  status: PagedRequestStatus | null;
  limit: number;
  cursor: string | null;
};

export type AgentRequestCursor = {
  v: 1;
  /** Resolved mission UUID the cursor was issued for. */
  m: string;
  /** Resolved objective UUID, or null for the whole mission. */
  o: string | null;
  s: PagedRequestStatus | null;
  /** `created_at` of the last row returned (ISO-8601, native database precision, UTC). */
  t: string;
  /** `id` of the last row returned, the tie-breaker for identical timestamps. */
  i: string;
};

function invalidPageInput(message: string): ServiceError {
  return new ServiceError(message, 'invalid_input', 400);
}

/** Parse the opt-in paging parameters. Returns null for the legacy unpaged read. */
export function parseAgentRequestPageQuery(input: {
  status: string | null;
  limit: string | null;
  cursor: string | null;
}): AgentRequestPageQuery | null {
  if (input.status === null && input.limit === null && input.cursor === null) return null;
  let status: PagedRequestStatus | null = null;
  if (input.status !== null) {
    if (!PAGED_REQUEST_STATUSES.includes(input.status as PagedRequestStatus)) {
      throw invalidPageInput('status must be "open"');
    }
    status = input.status as PagedRequestStatus;
  }
  let limit = DEFAULT_REQUEST_PAGE_LIMIT;
  if (input.limit !== null) {
    if (!/^[1-9]\d{0,2}$/.test(input.limit) || Number(input.limit) > MAX_REQUEST_PAGE_LIMIT) {
      throw invalidPageInput(`limit must be an integer from 1 to ${MAX_REQUEST_PAGE_LIMIT}`);
    }
    limit = Number(input.limit);
  }
  if (
    input.cursor !== null &&
    (input.cursor === '' || input.cursor.length > MAX_REQUEST_CURSOR_LENGTH)
  ) {
    throw invalidPageInput('cursor is not a valid agent-request cursor');
  }
  return { status, limit, cursor: input.cursor };
}

export function timestampIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  if (ISO_CURSOR_TIMESTAMP.test(text)) return text;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

export function encodeAgentRequestCursor(cursor: AgentRequestCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Decode a cursor and require it to name exactly the scope of the current read. */
export function decodeAgentRequestCursor(
  raw: string,
  scope: { missionId: string; objectiveId: string | null; status: PagedRequestStatus | null }
): AgentRequestCursor {
  const invalid = invalidPageInput('cursor is not a valid agent-request cursor');
  let parsed: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid;
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  const value = asRecord(parsed);
  if (
    value.v !== 1 ||
    typeof value.m !== 'string' ||
    !(value.o === null || typeof value.o === 'string') ||
    !(value.s === null || PAGED_REQUEST_STATUSES.includes(value.s as PagedRequestStatus)) ||
    typeof value.t !== 'string' ||
    !ISO_CURSOR_TIMESTAMP.test(value.t) ||
    typeof value.i !== 'string' ||
    value.i.length === 0
  ) {
    throw invalid;
  }
  if (value.m !== scope.missionId || value.o !== scope.objectiveId || value.s !== scope.status) {
    throw invalidPageInput('cursor was issued for a different mission, objective or status');
  }
  return value as AgentRequestCursor;
}
