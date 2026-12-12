import { redactSecrets } from './redact-secrets.js';

export class CliError extends Error {
  readonly exitCode: number;
  /** The backend's JSON error body, when the error came from a backend response. */
  readonly payload: unknown;
  /** HTTP status of the backend response, when the error came from one. */
  readonly status: number | undefined;

  constructor({
    message,
    exitCode = 1,
    payload,
    status
  }: {
    message: string;
    exitCode?: number;
    payload?: unknown;
    status?: number;
  }) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.payload = payload;
    this.status = status;
  }
}

export const MISSION_SUMMARY_CONFLICT_CODE = 'mission_summary_conflict';

/**
 * The fresh mission summary baseline carried by a 409 `mission_summary_conflict`
 * from `publish-delivery-summary` (ADR 0076; a delivery is never rejected for
 * stale prose), printed to stdout so the agent can reconcile and retry once.
 */
export function missionSummaryConflictOutput(error: unknown): Record<string, unknown> | null {
  if (!(error instanceof CliError) || !error.payload || typeof error.payload !== 'object') {
    return null;
  }
  const record = error.payload as Record<string, unknown>;
  if (record.code !== MISSION_SUMMARY_CONFLICT_CODE) return null;
  const details =
    record.details && typeof record.details === 'object'
      ? (record.details as Record<string, unknown>)
      : {};
  return {
    error: record.error ?? null,
    code: MISSION_SUMMARY_CONFLICT_CODE,
    missionSummary: details.missionSummary ?? null,
    ...(details.publication ? { publication: details.publication } : {}),
    ...(details.instruction ? { instruction: details.instruction } : {})
  };
}

const REPORT_DRAFT_ERROR_CODES: ReadonlySet<string> = new Set([
  'report_draft_conflict',
  'report_draft_operation_conflict',
  'report_draft_sealed',
  'report_draft_limit_exceeded',
  'report_draft_not_found',
  'report_draft_forbidden'
]);

const FINALIZATION_ERROR_CODES: ReadonlySet<string> = new Set([
  'delivery_already_accepted',
  'delivery_operation_conflict',
  'delivery_receipt_not_found',
  'mission_summary_publication_superseded',
  'mission_summary_already_published',
  'mission_summary_publication_not_found'
]);

/** Decides, from a refusal's `{ error, code, details }` payload, whether it is one to print. */
export type RefusalPredicate = (record: { code: string; details: unknown }) => boolean;

const codeIn =
  (codes: ReadonlySet<string>): RefusalPredicate =>
  ({ code }) =>
    codes.has(code);

/**
 * Which refusals each family of subcommands prints to stdout (ADR 0138):
 *  - `reportDraft` (ADR 0078): a draft conflict carries the current revision and fresh draft, so
 *    the agent can rebase its batch or delivery.
 *  - `finalization` (ADR 0075): the already accepted delivery id, so the agent does not deliver
 *    again.
 *  - `announcement`: any announcement board refusal that carries details, such as who holds a
 *    claimed number or the current revision, so the agent (and the local MCP shim) can act.
 */
export const REFUSAL_PREDICATES = {
  reportDraft: codeIn(REPORT_DRAFT_ERROR_CODES),
  finalization: codeIn(FINALIZATION_ERROR_CODES),
  announcement: ({ details }) => details !== undefined
} satisfies Record<string, RefusalPredicate>;

/**
 * A refusal that should be printed to stdout beside the thrown error: `{ error, code }` plus its
 * `details` when it carries any. Null when `error` is not a coded `CliError` payload or the
 * `predicate` declines it.
 */
export function refusalOutput(
  error: unknown,
  predicate: RefusalPredicate
): Record<string, unknown> | null {
  if (!(error instanceof CliError) || !error.payload || typeof error.payload !== 'object') {
    return null;
  }
  const record = error.payload as Record<string, unknown>;
  if (typeof record.code !== 'string') return null;
  if (!predicate({ code: record.code, details: record.details })) return null;
  return {
    error: record.error ?? null,
    code: record.code,
    ...(record.details !== undefined ? { details: record.details } : {})
  };
}

/**
 * Attach recovered an execution-request id from the launch script, but the
 * request is no longer linkable (cleared/failed/expired). The agent process is
 * already running — attach should still create an objective/session binding so
 * the capture hook can append exact ledger evidence.
 */
export function isUnlinkableExecutionRequestError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('invalid_execution_request_transition');
}

export const EXECUTION_REQUEST_ALREADY_LINKED_CODE = 'execution_request_already_linked';

function trimmedStringField({
  record,
  key
}: {
  record: Record<string, unknown>;
  key: string;
}): string {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

function looksLikeAlreadyLinkedExecutionRequest({ text }: { text: string }): boolean {
  return (
    text.includes(EXECUTION_REQUEST_ALREADY_LINKED_CODE) ||
    /already linked to another(?: mission)? session/i.test(text)
  );
}

/**
 * True when a backend error payload reports that an execution request is
 * already bound to a different mission session.
 */
export function isExecutionRequestAlreadyLinkedPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as Record<string, unknown>;
  if (trimmedStringField({ record, key: 'code' }) === EXECUTION_REQUEST_ALREADY_LINKED_CODE) {
    return true;
  }
  const text = [
    trimmedStringField({ record, key: 'error' }),
    trimmedStringField({ record, key: 'message' }),
    trimmedStringField({ record, key: 'detail' })
  ].join(' ');
  return looksLikeAlreadyLinkedExecutionRequest({ text });
}

export function isExecutionRequestAlreadyLinkedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return looksLikeAlreadyLinkedExecutionRequest({ text: message });
}

/**
 * Attach was rejected because the launch execution request is already bound to
 * another session. Agents otherwise treat the word "session" as an auth/session
 * failure and run `ovld auth repair`. This diagnostic must stay distinct from
 * credential rejection and must tell the caller how to continue.
 */
export function formatExecutionRequestAlreadyLinkedDiagnostic(): string {
  return [
    'Attach was rejected because this execution request is already linked to another mission session (`execution_request_already_linked`).',
    'Use the existing key if that protocol session is still active. For a completed objective, wait for an explicit follow-up request, then run `ovld protocol resume-follow-up --mission-id <mission-id> --objective-id <objective-id>`.'
  ].join('\n');
}

export function formatCliError(error: unknown): string {
  if (error instanceof CliError) {
    return redactSecrets(error.message);
  }

  if (isExecutionRequestAlreadyLinkedError(error)) {
    return redactSecrets(formatExecutionRequestAlreadyLinkedDiagnostic());
  }

  if (error instanceof Error) {
    return redactSecrets(error.message);
  }

  return redactSecrets(String(error));
}
