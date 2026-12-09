import type {
  MissionCard,
  MissionCardObjective,
  ProjectMissionExclusion,
  ProjectMissionSection,
  ProjectMissionsView
} from '@overlord/contract/mcp-render';

/**
 * Pure presentation logic for the mission card and project mission widgets (boards 1 and
 * 2). Kept free of React so it is tested without a DOM.
 */

export type ProgressSegment = 'done' | 'run' | 'wait' | 'todo';

const RUNNING_STATES = new Set(['executing', 'pending_delivery', 'launching']);

/** One segment per objective, in mission order, from the objective's real state. */
export function progressSegments(objectives: readonly MissionCardObjective[]): ProgressSegment[] {
  return objectives.map(objective => {
    if (objective.state === 'complete') return 'done';
    if ((objective.openQuestions ?? 0) > 0) return 'wait';
    if (RUNNING_STATES.has(objective.state)) return 'run';
    return 'todo';
  });
}

/** Accessible name of the progress bar, for example "3 of 5 objectives complete, 1 executing". */
export function progressLabel(card: Pick<MissionCard, 'progress' | 'objectives'>): string {
  const { completed, total } = card.progress;
  const running = card.objectives.filter(objective => RUNNING_STATES.has(objective.state)).length;
  const base = `${completed} of ${total} objective${total === 1 ? '' : 's'} complete`;
  return running > 0 ? `${base}, ${running} in progress` : base;
}

/** "Claude Code · Opus 5.5 · high", or "Unassigned". */
export function assignmentText(
  objective: Pick<MissionCardObjective, 'agent' | 'model' | 'reasoningEffort'>,
  agentName: (agent: string) => string
): string {
  if (!objective.agent) return 'Unassigned';
  return [agentName(objective.agent), objective.model, objective.reasoningEffort]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(' · ');
}

export type CardAction =
  | { kind: 'review'; label: string }
  | { kind: 'answer'; label: string }
  | { kind: 'launch'; label: string; objective: MissionCardObjective & { agent: string } };

const MANUAL_AGENTS = new Set(['manual', 'human']);

/**
 * Actions that apply to the card's status and state, never more: review a mission in a
 * review-type status, answer a waiting question, or launch the next objective when nothing
 * runs and the next unstarted objective has an agent.
 */
export function cardActions(card: MissionCard): CardAction[] {
  const actions: CardAction[] = [];
  if (card.context.kind === 'waiting_on_you') {
    actions.push({ kind: 'answer', label: 'Answer in Overlord' });
  }
  if (card.status.type === 'review') {
    actions.push({ kind: 'review', label: 'Review in Overlord' });
    return actions;
  }
  if (card.status.type === 'complete' || card.status.type === 'cancelled') return actions;
  const busy = card.objectives.some(
    objective => RUNNING_STATES.has(objective.state) || objective.queue !== null
  );
  if (busy) return actions;
  const next = card.objectives.find(
    objective => objective.state === 'draft' || objective.state === 'submitted'
  );
  if (next?.agent && !MANUAL_AGENTS.has(next.agent.toLowerCase())) {
    const first = card.progress.completed === 0;
    actions.push({
      kind: 'launch',
      label: first ? 'Launch first objective' : 'Launch next objective',
      objective: { ...next, agent: next.agent }
    });
  }
  return actions;
}

/** The section's heading: the project's own status names, else the type. */
export function sectionTitle(section: Pick<ProjectMissionSection, 'key' | 'statusNames'>): string {
  if (section.statusNames.length > 0) return section.statusNames.join(' / ');
  return section.key === 'review' ? 'Review' : section.key === 'execute' ? 'Executing' : 'Next';
}

/** "5 of 8" when part of the section is shown, else the total. */
export function sectionCount(section: ProjectMissionSection): string {
  const shown = section.missions.length;
  return shown < section.total ? `${shown} of ${section.total}` : `${section.total}`;
}

/** Empty-section copy; the header and count stay so an empty section never reads as unloaded. */
export function emptySectionText(section: Pick<ProjectMissionSection, 'key'>): string {
  if (section.key === 'review') return 'Nothing is waiting for review.';
  if (section.key === 'execute') return 'Nothing is executing.';
  return 'Nothing is queued up next.';
}

/** Footer copy naming what the view leaves out, or null when nothing is. */
export function excludedText(excluded: readonly ProjectMissionExclusion[]): string | null {
  const present = excluded.filter(entry => entry.total > 0);
  if (present.length === 0) return null;
  const names = present.map(
    entry => `${entry.statusNames.join(' / ') || entry.type} (${entry.total})`
  );
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${list} ${present.length === 1 ? 'is' : 'are'} left out here by default. Ask for them, or open the board.`;
}

/** Missions in the view, the sum of the section totals. */
export function missionsInView(view: Pick<ProjectMissionsView, 'sections'>): number {
  return view.sections.reduce((sum, section) => sum + section.total, 0);
}

/**
 * Appends one section page (from `section` + `offset`) to the view. Cards already shown are
 * not repeated, and the section takes the page's total and nextOffset, so a mission that
 * moved meanwhile is neither lost nor shown twice.
 */
export function mergeSectionPage(
  view: ProjectMissionsView,
  page: ProjectMissionsView
): ProjectMissionsView {
  const incoming = page.sections[0];
  if (!incoming) return view;
  return {
    ...view,
    sections: view.sections.map(section => {
      if (section.key !== incoming.key) return section;
      const seen = new Set(section.missions.map(card => card.id));
      return {
        ...section,
        total: incoming.total,
        missions: [...section.missions, ...incoming.missions.filter(card => !seen.has(card.id))],
        nextOffset: incoming.nextOffset
      };
    })
  };
}

/** Replaces one card wherever it appears, after a refresh. */
export function replaceCard<T extends { missions: MissionCard[] }>(
  sections: readonly T[],
  card: MissionCard
): T[] {
  return sections.map(section => ({
    ...section,
    missions: section.missions.map(existing => (existing.id === card.id ? card : existing))
  }));
}

/** The review section collapses back to its first five after Show more. */
export const REVIEW_COLLAPSED_COUNT = 5;
