import type { ServiceContext } from './context.js';
import { isUniqueViolation } from './db-errors.js';
import { mailboxTransaction, noticeInterruption } from './mailbox.js';
import { getMissionSummary, listObjectives } from './missions.js';
import { findSessionByKey } from './session-lookup.js';
import { newId, nowIso } from './util.js';

/**
 * Claude Code's `Interrupt` hook (2.1.335+) as an Overlord session-interrupted signal (ADR 0192).
 *
 * The native payload names who stopped the turn in `source` (`user`, `session`, `system`),
 * why in `reason` (`stop`, `permission_denied`, `rewind`, `other`) and, for a person, where in
 * `via` (`terminal`, ...). Overlord keeps those raw values and adds one classification, `by`.
 * Unknown or missing values classify as `unknown`; nothing is inferred. A plugin stop reports
 * `system`, and so does every stop made through Latch (Latch replaces it with the real requester
 * in its own state, which this hook cannot read).
 */

export const INTERRUPTION_BY = ['person', 'session', 'system', 'unknown'] as const;
export type InterruptionBy = (typeof INTERRUPTION_BY)[number];

export type Interruption = {
  by: InterruptionBy;
  source: string | null;
  reason: string | null;
  via: string | null;
  promptId: string | null;
};

const BY_SOURCE: Readonly<Record<string, InterruptionBy>> = Object.freeze({
  user: 'person',
  session: 'session',
  system: 'system'
});

const BY_LABEL: Readonly<Record<InterruptionBy, string>> = Object.freeze({
  person: 'a person',
  session: 'another session',
  system: 'the system',
  unknown: 'an unknown requester'
});

/** A raw native value kept only when it is a short token; free text is never stored. */
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function token(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && TOKEN.test(trimmed) ? trimmed : null;
}

export function classifyInterruption(input: {
  source?: string | null;
  reason?: string | null;
  via?: string | null;
  promptId?: string | null;
}): Interruption {
  const source = token(input.source);
  return {
    by: (source && BY_SOURCE[source]) || 'unknown',
    source,
    reason: token(input.reason),
    via: token(input.via),
    promptId: token(input.promptId)
  };
}

/** One readable line for the activity feed: who, and where or why when known. */
export function interruptionSummary(interruption: Interruption): string {
  const detail = [
    interruption.via ? `via ${interruption.via}` : null,
    interruption.reason && interruption.reason !== 'stop' ? `reason ${interruption.reason}` : null
  ].filter(Boolean);
  return (
    `Turn interrupted by ${BY_LABEL[interruption.by]}` +
    (detail.length ? ` (${detail.join(', ')})` : '') +
    '. Not delivered; the worker may continue.'
  );
}

export function interruptionByLabel(by: InterruptionBy): string {
  return BY_LABEL[by];
}

/** Reads the interruption back from a stored `alert` event payload, if it is one. */
export function readInterruption(payloadJson: string | null | undefined): Interruption | null {
  if (!payloadJson) return null;
  try {
    const payload = JSON.parse(payloadJson) as { hookType?: unknown; interruption?: unknown };
    if (payload.hookType !== 'Interrupt' || typeof payload.interruption !== 'object') return null;
    const raw = (payload.interruption ?? {}) as Record<string, unknown>;
    const str = (value: unknown) => (typeof value === 'string' ? value : null);
    const parsed = classifyInterruption({
      source: str(raw.source),
      reason: str(raw.reason),
      via: str(raw.via),
      promptId: str(raw.promptId)
    });
    return parsed;
  } catch {
    return null;
  }
}

export type InterruptHookResult = {
  eventId: string | null;
  objectiveId: string | null;
  sessionId: string | null;
  interruption?: Interruption;
  coordinatorNotified?: boolean;
};

/**
 * `Interrupt` hook: record one `alert` mission event for the open session located by its
 * protocol session key, and tell its coordinator once. Idempotent on session and native
 * prompt id, so a duplicated hook delivery records nothing new. A native session id, a working
 * directory or an ended session never selects a session: without a live key nothing is written.
 * An interrupt changes no objective, session or delivery state.
 */
export async function recordInterruptHook({
  ctx,
  missionId,
  sessionKey,
  source,
  reason,
  via,
  promptId
}: {
  ctx: ServiceContext;
  missionId: string;
  sessionKey: string | null;
  source?: string | null;
  reason?: string | null;
  via?: string | null;
  promptId?: string | null;
}): Promise<InterruptHookResult> {
  const none: InterruptHookResult = { eventId: null, objectiveId: null, sessionId: null };
  const session = sessionKey ? await findSessionByKey(ctx, sessionKey) : undefined;
  if (!session) return none;
  const mission = await getMissionSummary({ ctx, missionId });
  if (session.mission_id !== mission.id) return none;
  const objective = (await listObjectives({ ctx, missionId: mission.id })).find(
    candidate => candidate.id === session.objective_id
  );
  const interruption = classifyInterruption({ source, reason, via, promptId });
  const idempotencyKey = [
    'Interrupt',
    mission.id,
    session.id,
    interruption.promptId ?? 'unknown-prompt'
  ].join(':');
  const identity = { objectiveId: session.objective_id, sessionId: session.id, interruption };

  const findExisting = () =>
    ctx.db.get<{ id: string }>(
      `SELECT id FROM mission_events
         WHERE workspace_id = ? AND source = ? AND idempotency_key = ? LIMIT 1`,
      [ctx.workspace.id, ctx.source, idempotencyKey]
    );
  const existing = await findExisting();
  if (existing) return { ...identity, eventId: existing.id, coordinatorNotified: false };

  const eventId = newId();
  const now = nowIso();
  try {
    const notice = await mailboxTransaction(ctx, async tx => {
      await tx.db.run(
        `INSERT INTO mission_events
             (id, workspace_id, project_id, mission_id, objective_id, session_id,
              type, phase, summary, payload_json, source, actor_workspace_user_id,
              idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'alert', 'execute', ?, ?, ?, ?, ?, ?)`,
        [
          eventId,
          ctx.workspace.id,
          mission.projectId,
          mission.id,
          session.objective_id,
          session.id,
          interruptionSummary(interruption),
          JSON.stringify({ hookType: 'Interrupt', interruption }),
          ctx.source,
          ctx.actorWorkspaceUserId,
          idempotencyKey,
          now
        ]
      );
      if (!session.objective_id || session.delivery_state === 'delivered') return undefined;
      return noticeInterruption(tx, {
        eventId,
        missionId: mission.id,
        objectiveId: session.objective_id,
        sessionId: session.id,
        objectiveDisplayId: objective?.displayId ?? session.objective_id,
        byLabel: BY_LABEL[interruption.by],
        now
      });
    });
    return { ...identity, eventId, coordinatorNotified: Boolean(notice) };
  } catch (error) {
    // A concurrent duplicate hook won the insert; it also wrote the notice.
    if (!isUniqueViolation(error)) throw error;
    const winner = await findExisting();
    if (!winner) throw error;
    return { ...identity, eventId: winner.id, coordinatorNotified: false };
  }
}
