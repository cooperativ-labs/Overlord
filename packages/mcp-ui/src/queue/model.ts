import {
  isQueueEntryLocked,
  type ObjectiveQueueView,
  QUEUE_MANUAL_AGENT,
  type QueueCatalog,
  queueCatalogAgent,
  queueCatalogModel,
  type QueueEntry,
  type QueueGroup,
  type QueueSettings,
  queueSettingsText,
  sameQueueSettings
} from '@overlord/contract/mcp-render';

import type { WidgetError } from '../bridge/result.ts';

/**
 * Pure logic of `ui://overlord/objective-queue.html` (board 4, ADR 0132): the three menus a
 * row offers from the workspace agent catalog, the arguments of each write, the reorder that
 * up and down send, and the sentences a row shows after a write, a refusal or a lost race.
 * Nothing here hardcodes an agent, a model id or an effort level.
 */

export const RENDER_QUEUE_TOOL = 'overlord_render_queue';
export const UPDATE_OBJECTIVE_TOOL = 'overlord_update_objective';
export const REORDER_RUN_QUEUE_TOOL = 'overlord_reorder_run_queue';
export const QUEUE_OBJECTIVE_TOOL = 'overlord_queue_objective';

/** How long a write may take before the row gives up, restores the server's value and offers Retry. */
export const WRITE_TIMEOUT_MS = 20_000;

export type MenuOption = { value: string; label: string };

/** The arguments that re-read the same scope after a write. */
export function rereadArgs(view: Pick<ObjectiveQueueView, 'scope'>): Record<string, unknown> {
  return view.scope.kind === 'project' ? { projectId: view.scope.projectId } : {};
}

export function catalogFor(view: ObjectiveQueueView, queue: QueueGroup): QueueCatalog | undefined {
  return view.catalogs[queue.project.workspaceId];
}

function capitalize(value: string): string {
  return value.length > 0 ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value;
}

/**
 * Agents offered: the catalog's available agents, then Manual, plus the row's current agent
 * when the catalog does not offer it (so the menu never shows a value it does not hold). A
 * row with no agent starts with a "Choose agent" placeholder.
 */
export function agentOptions(
  catalog: QueueCatalog | undefined,
  current: string | null
): MenuOption[] {
  const options: MenuOption[] = current ? [] : [{ value: '', label: 'Choose agent' }];
  for (const agent of catalog?.agents ?? []) {
    if (agent.availableByDefault || agent.key === current) {
      options.push({ value: agent.key, label: agent.label });
    }
  }
  if (!options.some(option => option.value === QUEUE_MANUAL_AGENT)) {
    options.push({ value: QUEUE_MANUAL_AGENT, label: 'Manual' });
  }
  if (current && !options.some(option => option.value === current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

/**
 * Models offered for the row's agent: enabled catalog models, plus the current model when it
 * is disabled or unknown. Empty when the agent has none (the menu is then disabled).
 */
export function modelOptions(
  catalog: QueueCatalog | undefined,
  settings: QueueSettings
): MenuOption[] {
  const agent = queueCatalogAgent(catalog, settings.agent);
  const options: MenuOption[] = (agent?.models ?? [])
    .filter(model => model.enabled || model.id === settings.model)
    .map(model => ({ value: model.id, label: model.displayName }));
  if (settings.model && !options.some(option => option.value === settings.model)) {
    options.push({ value: settings.model, label: settings.model });
  }
  if (options.length > 0 && !settings.model) options.unshift({ value: '', label: 'Default' });
  return options;
}

/**
 * Thinking levels offered: Default (none sent) and the model's reasoning options, in catalog
 * order. The model is the row's model, else the agent's default model. Empty when that model
 * has no levels (the menu is then disabled).
 */
export function effortOptions(
  catalog: QueueCatalog | undefined,
  settings: QueueSettings
): MenuOption[] {
  const agent = queueCatalogAgent(catalog, settings.agent);
  const model = queueCatalogModel(agent, settings.model ?? agent?.defaultModel ?? null);
  const levels = model?.reasoningOptions ?? [];
  if (levels.length === 0 && !settings.reasoningEffort) return [];
  const options: MenuOption[] = [{ value: '', label: 'Default' }];
  for (const level of levels) options.push({ value: level, label: capitalize(level) });
  if (settings.reasoningEffort && !levels.includes(settings.reasoningEffort)) {
    options.push({ value: settings.reasoningEffort, label: capitalize(settings.reasoningEffort) });
  }
  return options;
}

/** What the catalog calls the reasoning control for the row's agent. */
export function reasoningLabel(catalog: QueueCatalog | undefined, agent: string | null): string {
  return queueCatalogAgent(catalog, agent)?.reasoningLabel ?? 'Thinking';
}

/**
 * The `overlord_update_objective` arguments of a settings change: agent, model and effort
 * always together (the server clears the ones left out on an agent change), with the row's
 * revision as `expectedRevision` so a stale write is refused.
 */
export function updateArgs(entry: QueueEntry, settings: QueueSettings): Record<string, unknown> {
  if (!settings.agent) throw new Error('An agent is required.');
  return {
    objectiveId: entry.objective.id,
    agent: settings.agent,
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
    expectedRevision: entry.objective.revision
  };
}

/**
 * The whole order after moving one entry up (-1) or down (+1), as objective display ids, or
 * null when the move is not allowed: off either end, or across a dispatched or running entry
 * (the server never moves those).
 */
export function movedOrder(queue: QueueGroup, index: number, delta: -1 | 1): string[] | null {
  const target = index + delta;
  const entry = queue.entries[index];
  const neighbour = queue.entries[target];
  if (!entry || !neighbour) return null;
  if (isQueueEntryLocked(entry) || isQueueEntryLocked(neighbour)) return null;
  const order = queue.entries.map(item => item.objective.displayId);
  order[index] = neighbour.objective.displayId;
  order[target] = entry.objective.displayId;
  return order;
}

export function canMove(queue: QueueGroup, index: number, delta: -1 | 1): boolean {
  return movedOrder(queue, index, delta) !== null;
}

/** The `overlord_reorder_run_queue` arguments: the whole queue, by display id. */
export function reorderArgs(queue: QueueGroup, order: string[]): Record<string, unknown> {
  return { queue: queue.queueId, orderedObjectives: order, projectId: queue.project.id };
}

/** The `overlord_queue_objective` arguments that take one objective out of the queue. */
export function removeArgs(entry: QueueEntry): Record<string, unknown> {
  return { objectiveId: entry.objective.id, remove: true };
}

/** The in-place confirmation of Remove: the objective is kept and goes to the end of its mission. */
export function removeConfirmText(entry: QueueEntry): string {
  return `Remove from the queue? ${entry.objective.displayId} stays in ${entry.mission.displayId}, moved to the end of the mission.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Why a settings write was not saved, in the row's words. The row then shows the server's
 * value (re-read) and offers Retry.
 */
export function settingsRefusalText(error: WidgetError, label: string): string {
  switch (error.code) {
    case 'objective_conflict':
      return 'Not saved: this objective changed since the queue was read. The row now shows what the server has.';
    case 'unknown_model':
      return `Not saved: the server does not offer that model for this agent. ${error.message}`.trim();
    case 'unsupported_reasoning_effort':
      return `Not saved: that ${label.toLowerCase()} level is not available for this model. ${error.message}`.trim();
    case 'write_timeout':
      return 'Not saved: Overlord did not answer in time. The row shows what the server has now.';
    default:
      break;
  }
  if (error.kind === 'forbidden') return 'Not saved: you cannot change this objective here.';
  if (error.kind === 'expired_sign_in') return 'Not saved: sign in to Overlord again.';
  if (error.kind === 'unavailable') {
    return 'Not saved: Overlord did not answer in time. The row shows what the server has now.';
  }
  return `Not saved: ${error.message || 'the server refused the change.'}`;
}

/**
 * Why a reorder was refused. On `invalid_run_queue_order` the queue changed under the person:
 * the widget reloads and says so, naming the order the server holds (`details.currentOrder`).
 */
export function reorderRefusalText(error: WidgetError): string {
  if (error.code === 'invalid_run_queue_order') {
    const details = isRecord(error.details) ? error.details : null;
    const order = Array.isArray(details?.currentOrder)
      ? details.currentOrder.filter((id): id is string => typeof id === 'string')
      : [];
    return order.length > 0
      ? `The queue changed while you were moving it, so nothing moved. Reloaded: ${order.join(', ')}.`
      : 'The queue changed while you were moving it, so nothing moved. Reloaded.';
  }
  if (/entry not found/i.test(error.message)) {
    return 'The queue changed while you were moving it (an entry left it), so nothing moved. Reloaded.';
  }
  if (error.code === 'run_queue_entry_running') {
    return 'Nothing moved: a dispatched or running entry cannot move. Reloaded.';
  }
  if (error.kind === 'forbidden') return 'Nothing moved: you cannot reorder this queue.';
  return `Nothing moved: ${error.message || 'the server refused the change.'}`;
}

export function removeRefusalText(error: WidgetError): string {
  if (error.kind === 'forbidden') return 'Not removed: you cannot change this queue.';
  return `Not removed: ${error.message || 'the server refused the change.'}`;
}

/** A write's outcome as the row shows it after the re-read. */
export type RowNote =
  | { kind: 'saving'; text: string }
  | { kind: 'saved'; text: string }
  | { kind: 'failed'; text: string; retry: QueueSettings; retryNote: string | null }
  | { kind: 'race'; text: string };

/**
 * After a successful write and its re-read: "Saved", or, when dispatch won the race, which
 * settings the run uses and that the change is saved for later runs.
 */
export function savedNote(
  catalog: QueueCatalog | undefined,
  entry: QueueEntry | undefined,
  saved: QueueSettings,
  note: string | null
): RowNote {
  if (entry && isQueueEntryLocked(entry)) {
    const run = entry.runSettings ?? entry.settings;
    if (!sameQueueSettings(run, saved)) {
      return {
        kind: 'race',
        text: `This run had already started with ${queueSettingsText(catalog, run)}. Your change is saved for later runs.`
      };
    }
  }
  return {
    kind: 'saved',
    text: `Saved. ${note ?? 'Applies when this objective is dispatched.'}`
  };
}

/** The locked row's line: what the run in flight uses. */
export function lockedText(catalog: QueueCatalog | undefined, entry: QueueEntry): string {
  const run = entry.runSettings ?? entry.settings;
  const verb = entry.state === 'running' ? 'Running now' : 'Dispatched';
  return `${verb} with ${queueSettingsText(catalog, run)}. Settings are fixed for a run in flight.`;
}

/** Finds an entry by objective id across the view (it may have moved queue or position). */
export function findEntry(
  view: ObjectiveQueueView,
  objectiveId: string
): { queue: QueueGroup; entry: QueueEntry } | null {
  for (const queue of view.queues) {
    const entry = queue.entries.find(candidate => candidate.objective.id === objectiveId);
    if (entry) return { queue, entry };
  }
  return null;
}

/** The header line of one queue group. */
export function queueHeading(view: ObjectiveQueueView, queue: QueueGroup): string {
  const parts = [];
  if (view.scope.kind === 'all') parts.push(queue.project.name);
  parts.push(queue.name);
  parts.push(queue.paused ? 'Paused' : 'Active');
  parts.push(`${queue.entries.length} entr${queue.entries.length === 1 ? 'y' : 'ies'}`);
  return parts.join(' · ');
}
