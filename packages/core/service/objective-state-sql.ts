import type { ObjectiveState } from '@overlord/contract';

/**
 * A shared objective-state rule set as a SQL literal list, for `state IN (…)`.
 * Takes only closed-vocabulary constants, so nothing caller-supplied is inlined.
 */
export function sqlObjectiveStates(states: readonly ObjectiveState[]): string {
  return states.map(state => `'${state}'`).join(', ');
}
