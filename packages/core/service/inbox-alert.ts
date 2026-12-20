/**
 * Overlord inbox alerts: the fixed prompts Overlord submits to an idle coordinator
 * conversation (Claude cloud through `claude -p --cloud`, Latch-hosted Claude and
 * Codex through the Latch queue) to say that its inbox has mail (ADRs 0180, 0181,
 * 0189).
 *
 * The harness reports an alert to `UserPromptSubmit` like any prompt, so the hook
 * must tell it from a person's words without a field to go on. This module is the
 * single definition of the marker (ADR 0191): every alert text is built here, and
 * `isOverlordInboxAlert` matches only a whole text that one of these builders could
 * have produced. A person's message that merely starts like an alert, or quotes one
 * inside other text, is not matched.
 *
 * Alert text is fixed: worker or message content never enters it (ADR 0180).
 */

/** The fixed opening shared by every alert variant. */
export const INBOX_ALERT_PREFIX = 'Overlord inbox alert';

const DELIVERED =
  'A worker delivered. Check your Overlord inbox and decide whether to act or wait.';
const GENERIC = 'Check your Overlord inbox.';

/** Identifiers that may appear inside an alert: wake, orchestration and mission ids. */
const ID_PATTERN = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';

/** Claude alert. `wakeId` is present for Claude cloud sends and absent for Latch sends. */
export function inboxAlert(delivered: unknown, wakeId?: string): string {
  const prefix = wakeId ? `${INBOX_ALERT_PREFIX} (${wakeId}).` : `${INBOX_ALERT_PREFIX}.`;
  return `${prefix} ${delivered === true ? DELIVERED : GENERIC}`;
}

/** Codex alert sent through Latch to a verified Codex coordinator thread (ADR 0189). */
export function codexInboxAlert({
  orchestrationId,
  missionId
}: {
  orchestrationId: string;
  missionId: string;
}): string {
  return `${INBOX_ALERT_PREFIX}. A worker delivered. Read the inbox for orchestration ${orchestrationId} in mission ${missionId} using your existing coordinator credentials, then decide whether to act or wait.`;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Builds the detector from the builders themselves, so the two cannot drift: each
 * variant is rendered with placeholder ids, escaped, and the placeholders become
 * id patterns.
 */
function variantPattern(text: string, placeholders: readonly string[]): string {
  let pattern = escape(text);
  for (const placeholder of placeholders) pattern = pattern.split(placeholder).join(ID_PATTERN);
  return pattern;
}

const WAKE = '\u0000wake\u0000';
const ORCH = '\u0000orchestration\u0000';
const MISSION = '\u0000mission\u0000';

const ALERT_PATTERN = new RegExp(
  `^(?:${[
    variantPattern(inboxAlert(true), []),
    variantPattern(inboxAlert(false), []),
    variantPattern(inboxAlert(true, WAKE), [WAKE]),
    variantPattern(inboxAlert(false, WAKE), [WAKE]),
    variantPattern(codexInboxAlert({ orchestrationId: ORCH, missionId: MISSION }), [ORCH, MISSION])
  ].join('|')})$`
);

/** True only for a whole prompt that is exactly one Overlord inbox alert (surrounding whitespace aside). */
export function isOverlordInboxAlert(prompt: string): boolean {
  return ALERT_PATTERN.test(prompt.trim());
}
