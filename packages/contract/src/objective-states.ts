/**
 * Named objective-state rule sets and the state-based selections built on them.
 *
 * Every component that asks "which objectives are queued, launchable, active or
 * holding the sibling-execution slot?" reads the answer from here, so the
 * Protocol, Service, Automations and Runner Layers cannot disagree. The state
 * vocabulary itself is generated from contract/api/openapi.yaml
 * ({@link ObjectiveState}).
 */
import type { ObjectiveState } from './generated/api.js';

/**
 * The mission draft queue: not yet launched and reorderable. `launching` is
 * deliberately excluded — a launch in flight holds its position.
 */
export const QUEUED_OBJECTIVE_STATES: readonly ObjectiveState[] = ['draft', 'submitted'];

/** States from which a run may still proceed (create, claim or expire a request). */
export const LAUNCHABLE_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'draft',
  'submitted',
  'launching'
];

/** Next-up states whose text and launch settings may still be edited. */
export const EDITABLE_NEXT_UP_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'draft',
  'submitted',
  'launching'
];

/** An agent is attached and working or delivering. */
export const ACTIVE_OBJECTIVE_STATES: readonly ObjectiveState[] = ['executing', 'pending_delivery'];

/** Execution has begun: the instruction text is history, and going back to draft reopens a run. */
export const EXECUTION_BEGUN_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'executing',
  'pending_delivery',
  'complete'
];

/** States that occupy the sibling-execution lock (includes pre-attach launching). */
export const PARALLEL_BLOCKING_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'launching',
  'executing',
  'pending_delivery'
];

/**
 * Rank order in which unpinned attach looks for an already-active objective.
 * Two objectives in the same rank are ambiguous.
 */
export const ATTACH_ACTIVE_STATE_RANK: readonly ObjectiveState[] = [
  'executing',
  'launching',
  'pending_delivery'
];

/**
 * Preference order in which `ovld attach` picks the objective to queue
 * (contract/architecture.md, Runner Layer).
 */
export const QUEUE_LAUNCH_STATE_PREFERENCE: readonly ObjectiveState[] = [
  'submitted',
  'launching',
  'draft'
];

export function isObjectiveStateIn(state: string, states: readonly ObjectiveState[]): boolean {
  return (states as readonly string[]).includes(state);
}

export type SelectableObjective = {
  id: string;
  position: number;
  state: string;
  instructionText?: string;
  objective?: string;
  createdAt?: string;
};

/** By `position`, then `createdAt`, then `id`. */
export function sortObjectivesByLifecycleOrder<TObjective extends SelectableObjective>(
  objectives: readonly TObjective[]
): TObjective[] {
  return [...objectives].sort((a, b) => {
    const byPosition = a.position - b.position;
    if (byPosition !== 0) return byPosition;
    const byCreatedAt = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    if (byCreatedAt !== 0) return byCreatedAt;
    return a.id.localeCompare(b.id);
  });
}

export function objectiveInstructionText(objective: {
  instructionText?: string;
  objective?: string;
}): string {
  return objective.instructionText ?? objective.objective ?? '';
}

/**
 * Next runnable draft: the first `draft` with non-empty instruction text. Skips
 * `submitted` objectives (being discussed) and saved blank drafts. Use only for
 * *automatic* draft selection. SQL mirrors: `state = 'draft' AND
 * TRIM(COALESCE(instruction_text, '')) <> '' ORDER BY position, created_at, id`.
 */
export function nextUpDraft<TObjective extends SelectableObjective>(
  objectives: readonly TObjective[]
): TObjective | null {
  return (
    sortObjectivesByLifecycleOrder(objectives).find(
      objective =>
        objective.state === 'draft' && objectiveInstructionText(objective).trim().length > 0
    ) ?? null
  );
}

/**
 * First draft: the first `draft` by position, blank allowed. SQL mirrors:
 * `state = 'draft' ORDER BY position, created_at, id LIMIT 1`.
 */
export function firstDraft<TObjective extends SelectableObjective>(
  objectives: readonly TObjective[]
): TObjective | null {
  return (
    sortObjectivesByLifecycleOrder(objectives).find(objective => objective.state === 'draft') ??
    null
  );
}

export type ActiveObjectiveResolution<TObjective> =
  | { kind: 'resolved'; objective: TObjective }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

/**
 * The objective an unpinned session-shaped command acts on.
 *
 * The single objective in the highest occupied {@link ATTACH_ACTIVE_STATE_RANK}
 * wins. With none active, attach is an explicit execution order, so an objective
 * already submitted for discussion wins (discuss → attach), then the next
 * runnable draft, then the first draft, then any unfinished objective.
 */
export function resolveActiveObjective<TObjective extends SelectableObjective>(
  objectives: readonly TObjective[]
): ActiveObjectiveResolution<TObjective> {
  for (const state of ATTACH_ACTIVE_STATE_RANK) {
    const matches = objectives.filter(objective => objective.state === state);
    if (matches.length > 1) return { kind: 'ambiguous' };
    if (matches[0]) return { kind: 'resolved', objective: matches[0] };
  }

  const ordered = sortObjectivesByLifecycleOrder(objectives);
  const objective =
    ordered.find(candidate => candidate.state === 'submitted') ??
    nextUpDraft(objectives) ??
    firstDraft(objectives) ??
    ordered.find(candidate => candidate.state !== 'complete');

  return objective ? { kind: 'resolved', objective } : { kind: 'none' };
}
