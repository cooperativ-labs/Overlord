import type { HumanAgentRequestDto } from '@overlord/contract';

import { errorMessage } from '@/lib/error-message.ts';

import { ApiRequestError } from '../../lib/api.ts';

const READ_ONLY_REASON_TEXT: Record<
  NonNullable<HumanAgentRequestDto['delivery']['reason']>,
  string
> = {
  no_latch_session: "This session isn't running in Latch — answer in the agent's terminal.",
  latch_session_exited:
    'The Latch session has ended, so this question can no longer be answered here.',
  target_offline:
    'The computer running this session is offline. Bring its runner back online to answer here.',
  request_closed: 'This question has already been closed.',
  channel_ended: 'This session has ended, so it can no longer be answered here.',
  not_session_owner:
    'Only the person who launched this session can approve its commands and file changes.'
};

export function questionReadOnlyReason(request: HumanAgentRequestDto): string {
  const reason = request.delivery.reason;
  return reason
    ? READ_ONLY_REASON_TEXT[reason]
    : "This session isn't running in Latch — answer in the agent's terminal.";
}

/**
 * `latch`: the answer is typed into the agent's Latch session. `control_plane`: the session's
 * supervisor (Codex app-server mode) applies it (ADR 0094). Anything else is read-only.
 */
export function isQuestionDeliveryAnswerable(request: HumanAgentRequestDto): boolean {
  return (
    (request.delivery.mode === 'latch' || request.delivery.mode === 'control_plane') &&
    request.status === 'open'
  );
}

export function questionAllowsFreeText(request: HumanAgentRequestDto): boolean {
  return request.allowsFreeText || request.options.length === 0;
}

/**
 * Where a recorded answer stands (ADR 0065), in the four facts the server reports separately:
 * recorded, waiting for the runner, sent with a receipt, or not. `pending` never claims
 * delivery; `confirmed` is the only success.
 */
export type AnswerOutcomeTone = 'pending' | 'confirmed' | 'unconfirmed' | 'failed';

export type AnswerOutcome = {
  tone: AnswerOutcomeTone;
  /** One short sentence for the card. */
  text: string;
  /** The server's message for a failed or unconfirmed delivery, when it sent one. */
  detail: string | null;
  /** `POST /redeliver` may start another attempt now. */
  canRedeliver: boolean;
  /** A redelivery must carry `confirmUnconfirmed: true` after the person checked the session. */
  confirmationRequired: boolean;
  /** The attempt the outcome describes; the redelivery compare-and-set token. */
  attempt: number | null;
};

const PENDING_STAGE_TEXT: Record<string, string> = {
  recorded: 'Answer saved. Sending it to the agent…',
  queued: 'Answer saved. Waiting for the execution machine to pick it up…',
  dispatched: 'Answer sent to the execution machine. Waiting for the agent to confirm…'
};

/**
 * The outcome of a resolved question, choice or approval, or null when the request holds no
 * answer (open, expired, cancelled) or is another kind. An approval only ever has an outcome on
 * a control-plane session, the only place one can be answered here.
 *
 * An unrecognised stage is shown as pending, never as delivered.
 */
export function answerOutcome(request: HumanAgentRequestDto): AnswerOutcome | null {
  if (request.status !== 'resolved') return null;
  if (request.kind !== 'question' && request.kind !== 'choice' && request.kind !== 'permission') {
    return null;
  }
  const delivery = request.delivery;
  const stage = delivery.stage;
  if (!stage) return null;
  const detail = delivery.failureMessage?.trim() || null;
  const base = {
    detail: null as string | null,
    canRedeliver: delivery.canRedeliver === true,
    confirmationRequired: delivery.confirmationRequired === true,
    attempt: delivery.attempt ?? null
  };
  switch (stage) {
    case 'confirmed':
      return { ...base, tone: 'confirmed', text: 'Delivered to the agent.' };
    case 'unconfirmed':
      return {
        ...base,
        tone: 'unconfirmed',
        detail,
        text: 'Sent, but the agent did not confirm it. It may have arrived — check the session before sending it again.'
      };
    case 'failed':
      return {
        ...base,
        tone: 'failed',
        detail,
        text: 'Your answer is saved but did not reach the agent.'
      };
    default:
      return {
        ...base,
        tone: 'pending',
        canRedeliver: false,
        confirmationRequired: false,
        text: PENDING_STAGE_TEXT[stage] ?? 'Answer saved. Sending it to the agent…'
      };
  }
}

/**
 * The more recent of two copies of one request: this device's copy from a resolve/redeliver
 * response and the server read. Higher revision wins, then higher delivery attempt, then a
 * settled outcome over a pending one (a read that started before the outcome landed). On a tie
 * the server copy wins.
 */
export function newerAnswerSnapshot(
  local: HumanAgentRequestDto | null | undefined,
  server: HumanAgentRequestDto
): HumanAgentRequestDto {
  if (!local) return server;
  if (!answerOutcome(server)) return answerOutcome(local) ? local : server;
  if (server.revision !== local.revision) return server.revision > local.revision ? server : local;
  const serverAttempt = server.delivery.attempt ?? 0;
  const localAttempt = local.delivery.attempt ?? 0;
  if (serverAttempt !== localAttempt) return serverAttempt > localAttempt ? server : local;
  const serverPending = answerOutcome(server)?.tone === 'pending';
  const localPending = answerOutcome(local)?.tone === 'pending';
  return serverPending && !localPending ? local : server;
}

/**
 * A resolved question/choice whose answer still needs a person's attention or is still on its
 * way: anything except a confirmed delivery.
 */
export function answerNeedsFollowUp(request: HumanAgentRequestDto): boolean {
  const outcome = answerOutcome(request);
  return outcome !== null && outcome.tone !== 'confirmed';
}

/**
 * How a refused resolve or redeliver call should be shown.
 *
 * - `lost_race`: someone else answered first, or the card was stale. Nothing was recorded.
 * - `not_deliverable`: the session ended or the machine is offline. Nothing was recorded (for
 *   resolve), so the draft is kept and the server's message is actionable.
 * - `delivery_conflict`: another redelivery started, or delivery already succeeded.
 * - `confirmation_required`: an unconfirmed delivery needs an explicit confirmation.
 * - `error`: anything else; the server's message is shown.
 */
export type AnswerErrorKind =
  | 'lost_race'
  | 'not_deliverable'
  | 'delivery_conflict'
  | 'confirmation_required'
  | 'error';

export function classifyAnswerError(error: unknown): AnswerErrorKind {
  if (!(error instanceof ApiRequestError)) return 'error';
  switch (error.code) {
    case 'agent_request_conflict':
      return 'lost_race';
    case 'request_not_deliverable':
      return 'not_deliverable';
    case 'agent_request_delivery_conflict':
      return 'delivery_conflict';
    case 'delivery_confirmation_required':
      return 'confirmation_required';
    default:
      return 'error';
  }
}

export function answerErrorText(error: unknown): string {
  switch (classifyAnswerError(error)) {
    case 'lost_race':
      return 'Someone answered this first. Your response was not recorded.';
    case 'delivery_conflict':
      return 'This answer is already being sent, or was delivered. Refreshing its status…';
    case 'confirmation_required':
      return 'The earlier attempt may have reached the agent. Check the session, then confirm to send again.';
    default:
      return errorMessage(error, 'The answer could not be sent.');
  }
}
