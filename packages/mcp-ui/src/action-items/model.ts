import {
  type ActionItem,
  actionItemKindLabel,
  type ActionItemsView,
  compareActionItems,
  isActionItemQuestion
} from '@overlord/contract/mcp-render';

/**
 * Pure logic of the Human Action Items widget (board 3): what a selection shares with the
 * chat, what a write answered per row, and how rows the server no longer lists keep showing
 * their outcome. The view component only wires these to the host bridge.
 */

export const RENDER_ACTION_ITEMS_TOOL = 'overlord_render_human_action_items';
export const RESOLVE_ITEMS_TOOL = 'overlord_resolve_items';
export const RESTORE_ITEMS_TOOL = 'overlord_restore_items';
export const ANSWER_REQUEST_TOOL = 'overlord_answer_request';

/** The longest `ui/message` text; Claude accepts 8,000 characters. */
export const MESSAGE_LIMIT = 8000;

export type ResolveStatus = 'done' | 'dismissed';

/** The backend requires a reason; an empty confirmation still records who and where. */
export function resolutionReason(status: ResolveStatus, typed: string): string {
  const trimmed = typed.trim();
  if (trimmed) return trimmed;
  return status === 'done'
    ? 'Marked done by the person from the Overlord action items view.'
    : 'Dismissed by the person from the Overlord action items view.';
}

export type SkipProblem = 'not_found' | 'forbidden' | 'not_open' | 'superseded' | 'duplicate';

/** What the last write said about one row; shown on that row until the next write. */
export type RowOutcome =
  | { kind: 'closed'; status: ResolveStatus; reason: string | null }
  | { kind: 'skipped'; problem: SkipProblem; message: string }
  | { kind: 'restored' }
  | { kind: 'restore_skipped'; problem: string; message: string }
  | { kind: 'answered'; answer: string }
  | { kind: 'answer_lost'; message: string }
  | { kind: 'answer_refused'; code: string | null; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SKIP_TEXT: Record<SkipProblem, string> = {
  not_open: 'Already decided elsewhere, so nothing changed.',
  superseded:
    'A newer delivery of this objective replaced this item, so there is nothing left to do here.',
  forbidden: 'You cannot change items on this mission. Ask someone who can.',
  not_found: 'This item is no longer visible to you.',
  duplicate: 'This item was sent twice; the first one was handled.'
};

/** The per-row answer of `overlord_resolve_items` for `id`. */
export function resolveOutcome(result: unknown, id: string): RowOutcome {
  if (isRecord(result)) {
    const closed = Array.isArray(result.closed) ? result.closed.filter(isRecord) : [];
    const hit = closed.find(entry => entry.id === id);
    if (hit) {
      return {
        kind: 'closed',
        status: hit.status === 'dismissed' ? 'dismissed' : 'done',
        reason: typeof hit.reason === 'string' ? hit.reason : null
      };
    }
    const skipped = Array.isArray(result.skipped) ? result.skipped.filter(isRecord) : [];
    const skip = skipped.find(entry => entry.id === id);
    if (skip && typeof skip.problem === 'string' && skip.problem in SKIP_TEXT) {
      const problem = skip.problem as SkipProblem;
      return { kind: 'skipped', problem, message: SKIP_TEXT[problem] };
    }
  }
  return {
    kind: 'skipped',
    problem: 'not_found',
    message: 'Overlord did not report on this item. Refresh to see where it stands.'
  };
}

/** The per-row answer of `overlord_restore_items` for `id`. */
export function restoreOutcome(result: unknown, id: string): RowOutcome {
  if (isRecord(result)) {
    const restored = Array.isArray(result.restored) ? result.restored.filter(isRecord) : [];
    const hit = restored.find(entry => entry.id === id);
    if (hit) {
      return hit.status === 'superseded'
        ? {
            kind: 'restore_skipped',
            problem: 'superseded',
            message: 'Reopened, but a newer delivery has since replaced this item.'
          }
        : { kind: 'restored' };
    }
    const skipped = Array.isArray(result.skipped) ? result.skipped.filter(isRecord) : [];
    const skip = skipped.find(entry => entry.id === id);
    if (skip) {
      const problem = typeof skip.problem === 'string' ? skip.problem : 'not_found';
      return {
        kind: 'restore_skipped',
        problem,
        message:
          problem === 'superseded'
            ? 'A newer delivery replaced this item, so it cannot be reopened.'
            : typeof skip.message === 'string'
              ? skip.message
              : 'Could not reopen this item.'
      };
    }
  }
  return { kind: 'restore_skipped', problem: 'unknown', message: 'Could not reopen this item.' };
}

/** Words for an answer refusal, by the server's error code. */
export function answerRefusalText(code: string | null, message: string): string {
  switch (code) {
    case 'agent_request_conflict':
      return 'This question changed since it was loaded. Showing the current version; nothing was sent.';
    case 'request_not_deliverable':
      return 'The agent session that asked can no longer receive an answer. Nothing was sent.';
    case 'invalid_resolution':
      return message || 'That answer is not one this question accepts.';
    case 'request_not_found':
      return 'This question is no longer open to you.';
    default:
      return message || 'The answer could not be sent.';
  }
}

/**
 * The rows to draw: the server's open rows, plus rows the server no longer lists that this
 * view just acted on (closed, skipped as stale), so their outcome stays visible in place.
 * Both are kept in the view's one order.
 */
export function mergeWithOutcomes(
  serverItems: readonly ActionItem[],
  previous: readonly ActionItem[],
  outcomes: Readonly<Record<string, RowOutcome>>
): ActionItem[] {
  const listed = new Set(serverItems.map(item => item.id));
  const kept = previous.filter(item => !listed.has(item.id) && outcomes[item.id] !== undefined);
  return [...serverItems, ...kept].sort(compareActionItems);
}

/** One line identifying an item for the chat. */
function itemLine(item: ActionItem): string {
  const where = [item.project.name, item.mission.displayId, item.objective?.key]
    .filter(Boolean)
    .join(' · ');
  return `- ${actionItemKindLabel(item)} ${item.id}: ${item.text} (${where})`;
}

/** Fits lines under a character budget, saying how many were left out. */
function fitLines(head: string, lines: readonly string[], tail: string, limit: number): string {
  const kept: string[] = [];
  let length = head.length + tail.length + 2;
  for (const [index, line] of lines.entries()) {
    const rest = lines.length - index;
    const note = `- …and ${rest} more selected (ids in the shared context).`;
    if (length + line.length + 1 + note.length + 1 > limit) {
      kept.push(note);
      break;
    }
    kept.push(line);
    length += line.length + 1;
  }
  return [head, ...kept, tail].filter(Boolean).join('\n');
}

/**
 * The model context a selection shares (`ui/update-model-context`; each call replaces the
 * last). Ids and titles only: the agent reads detail with the data tools when it needs it.
 */
export function selectionContext(selected: readonly ActionItem[]): {
  text: string;
  structuredContent: Record<string, unknown>;
} {
  if (selected.length === 0) {
    return {
      text: 'The person has no Overlord action items selected.',
      structuredContent: { selectedActionItems: [] }
    };
  }
  const head = `The person selected ${selected.length} Overlord action item${
    selected.length === 1 ? '' : 's'
  } in the widget. Act on these ids when they refer to "these" or "the selected ones"; do not resolve or answer anything unless they ask.`;
  return {
    text: fitLines(head, selected.map(itemLine), '', MESSAGE_LIMIT),
    structuredContent: {
      selectedActionItems: selected.map(item => ({
        id: item.id,
        kind: item.kind,
        text: item.text.slice(0, 200),
        missionDisplayId: item.mission.displayId,
        objectiveDisplayId: item.objective?.displayId ?? null,
        ...(isActionItemQuestion(item) ? { revision: item.revision } : {})
      }))
    }
  };
}

/** The Ask agent about these message (`ui/message`, on a tap), under the host's limit. */
export function selectionMessage(selected: readonly ActionItem[]): string {
  const head = `About these ${selected.length} Overlord action item${selected.length === 1 ? '' : 's'}:`;
  const tail =
    'Look into them and tell me what each needs from me. Do not resolve or answer anything unless I say so.';
  return fitLines(head, selected.map(itemLine), tail, MESSAGE_LIMIT);
}

/** The Ask agent to investigate message for one row. */
export function investigateMessage(item: ActionItem): string {
  const parts = [
    `Investigate this Overlord ${actionItemKindLabel(item).toLowerCase()} item and tell me what it needs from me:`,
    itemLine(item)
  ];
  if (item.reason) parts.push(`Why: ${item.reason}`);
  if (item.command) parts.push(`Command: ${item.command}`);
  if (item.verify) parts.push(`Verify: ${item.verify}`);
  parts.push('Do not resolve it unless I say so.');
  const text = parts.join('\n');
  return text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT - 1)}…` : text;
}

/** The header's scope words ("all projects", a project or mission name). */
export function scopeText(view: Pick<ActionItemsView, 'scope'>): string {
  return view.scope.label || 'all projects';
}

/** The arguments that re-read the same scope and filter (ids, so never ambiguous). */
export function rereadArgs(
  view: Pick<ActionItemsView, 'scope' | 'filter'>,
  rows: number
): Record<string, unknown> {
  return {
    ...(view.scope.kind === 'project' ? { projectId: view.scope.projectId } : {}),
    ...(view.scope.kind === 'mission' ? { missionId: view.scope.missionId } : {}),
    filter: view.filter,
    limit: Math.min(100, Math.max(25, rows))
  };
}
