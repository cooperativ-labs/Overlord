import {
  type MissionCard,
  missionCardContextText,
  type MissionCardsView,
  type ProjectMissionSection,
  type ProjectMissionsView
} from '@overlord/contract/mcp-render';

import type { ProtocolRequestBody } from '../backend/protocol.ts';

import { isRecord } from './records.ts';

/**
 * The two mission render tools (ADR 0130): `overlord_render_mission_cards` and
 * `overlord_render_project_missions`. Both read through Protocol (`mission-card`,
 * `project-missions`, `search`), so RBAC and project resolution are exactly the
 * Protocol's. Each returns a {@link RenderedToolResult}: standalone text for a client
 * without widgets plus the compact structured content the widget draws.
 */

export type ProtocolRunner = (subcommand: string, body: ProtocolRequestBody) => Promise<unknown>;

export type RenderContext = {
  /** The web app's public origin, for `Open in Overlord` links; null when unknown. */
  webBaseUrl: string | null;
  /** Clock for relative times in the text; tests pin it. */
  now?: () => Date;
};

/** A render tool's answer: text for every client, structured content for the widget. */
export type RenderedToolResult = {
  readonly renderedToolResult: true;
  text: string;
  structuredContent: Record<string, unknown>;
};

export function isRenderedToolResult(value: unknown): value is RenderedToolResult {
  return isRecord(value) && value.renderedToolResult === true;
}

/**
 * Upper bound for the structured content, in characters of JSON. Claude drops tool results
 * over roughly 150,000 characters before they reach the view; the text is far smaller, so
 * the whole result stays under that with room to spare.
 */
export const STRUCTURED_CONTENT_BUDGET = 110_000;
export const MAX_RENDERED_CARDS = 25;
const DEFAULT_QUERY_LIMIT = 10;

function rendered(text: string, structuredContent: Record<string, unknown>): RenderedToolResult {
  return { renderedToolResult: true, text, structuredContent };
}

function body(flags: Record<string, string>): ProtocolRequestBody {
  return { flags };
}

function stringArg(args: Record<string, unknown>, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function integerArg(
  args: Record<string, unknown>,
  name: string,
  min: number,
  max: number
): number | null {
  const value = args[name];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function absoluteUrl(base: string | null, route: string): string | null {
  return base ? `${base.replace(/\/+$/, '')}${route}` : null;
}

function withUrl(card: MissionCard, base: string | null): MissionCard {
  return { ...card, url: absoluteUrl(base, card.route) };
}

function size(value: unknown): number {
  return JSON.stringify(value).length;
}

/** A `project_selection_required` (or similar) answer from Protocol, passed through. */
function selectionResult(value: unknown): RenderedToolResult | null {
  if (!isRecord(value) || value.status !== 'project_selection_required') return null;
  const projects = Array.isArray(value.projects) ? value.projects : [];
  const lines = projects
    .filter(isRecord)
    .map(
      project =>
        `  - ${String(project.name ?? project.projectName ?? project.id)} (workspace ${String(
          project.workspaceName ?? project.workspaceSlug ?? project.workspaceId ?? '?'
        )})`
    );
  const message =
    typeof value.message === 'string'
      ? value.message
      : 'More than one project matches. Ask which one, then retry with workspaceId.';
  return rendered([message, ...lines].join('\n'), value);
}

// ---- Text fallback -----------------------------------------------------------

/** The compact row's context, in words (shared with the widget). */
export function missionContextText(card: MissionCard, now: Date): string {
  return missionCardContextText(card, now);
}

function cardLine(card: MissionCard, now: Date): string {
  const parts = [
    card.displayId,
    card.title,
    `[${card.status.name}]`,
    `${card.progress.completed}/${card.progress.total}`,
    missionContextText(card, now)
  ];
  if ((card.forYou ?? 0) > 0) parts.push(`${card.forYou} for you`);
  return `  ${parts.join('  ')}`;
}

function objectiveLines(card: MissionCard): string[] {
  return card.objectives.map(objective => {
    const assignment = [objective.agent, objective.model, objective.reasoningEffort]
      .filter(Boolean)
      .join(' · ');
    const waiting = (objective.openQuestions ?? 0) > 0 ? '  waiting on you' : '';
    return `      ${objective.key}  ${objective.state}  ${objective.label}${
      assignment ? `  (${assignment})` : ''
    }${waiting}`;
  });
}

function sectionTitle(section: ProjectMissionSection): string {
  if (section.statusNames.length > 0) return section.statusNames.join(' / ');
  return section.key === 'review' ? 'Review' : section.key === 'execute' ? 'Executing' : 'Next';
}

export function projectMissionsText(view: ProjectMissionsView, now: Date): string {
  const shown = view.sections.reduce((sum, section) => sum + section.total, 0);
  const lines = [`Overlord: ${view.project.name} missions (${shown} in view)`, ''];
  for (const section of view.sections) {
    const end = section.offset + section.missions.length;
    const range =
      section.offset === 0 && section.nextOffset === null
        ? `${section.total}`
        : `${section.offset + 1}-${end} of ${section.total}`;
    lines.push(`${sectionTitle(section)} (${range}, ${section.order.toLowerCase()})`);
    if (section.missions.length === 0) lines.push('  None.');
    for (const card of section.missions) lines.push(cardLine(card, now));
    if (section.nextOffset !== null) {
      lines.push(
        `  ${section.total - end} more not shown: call again with section "${section.key}" and offset ${section.nextOffset}.`
      );
    }
  }
  if (view.excluded.length > 0) {
    lines.push(
      '',
      `Left out by default: ${view.excluded
        .map(entry => `${entry.statusNames.join(' / ') || entry.type} (${entry.total})`)
        .join(', ')}.`
    );
  }
  if (view.project.url) lines.push('', `Open: ${view.project.url}`);
  return lines.join('\n');
}

export function missionCardsText(view: MissionCardsView, now: Date): string {
  const heading =
    view.source === 'search'
      ? `Overlord: ${view.cards.length} mission${view.cards.length === 1 ? '' : 's'} for "${
          view.query ?? ''
        }"${view.totalMatched !== null ? ` (${view.totalMatched} matched)` : ''}`
      : `Overlord: ${view.cards.length} mission${view.cards.length === 1 ? '' : 's'}`;
  const lines = [heading, ''];
  if (view.cards.length === 0) lines.push('No missions to show.');
  for (const card of view.cards) {
    lines.push(cardLine(card, now));
    lines.push(...objectiveLines(card));
    if (card.url) lines.push(`      Open: ${card.url}`);
  }
  if (view.missing.length > 0) {
    lines.push('', 'Not shown:');
    for (const entry of view.missing) lines.push(`  ${entry.ref}: ${entry.reason}`);
  }
  return lines.join('\n');
}

// ---- Size budget ------------------------------------------------------------

/**
 * Pages the project view down to the budget instead of dropping missions: the largest
 * section gives up its last card and its nextOffset moves back, so the text and widget
 * both offer the rest.
 */
export function fitProjectMissions(
  view: ProjectMissionsView,
  budget = STRUCTURED_CONTENT_BUDGET
): ProjectMissionsView {
  const sections = view.sections.map(section => ({ ...section, missions: [...section.missions] }));
  const fitted = { ...view, sections };
  while (size(fitted) > budget) {
    const largest = [...sections]
      .filter(section => section.missions.length > 1)
      .sort((a, b) => b.missions.length - a.missions.length)[0];
    if (!largest) break;
    largest.missions.pop();
    largest.nextOffset = largest.offset + largest.missions.length;
  }
  return fitted;
}

/** Drops cards from the end past the budget, naming each in `missing`. */
export function fitMissionCards(
  view: MissionCardsView,
  budget = STRUCTURED_CONTENT_BUDGET
): MissionCardsView {
  const cards = [...view.cards];
  const missing = [...view.missing];
  const fitted = { ...view, cards, missing };
  while (size(fitted) > budget && cards.length > 1) {
    const dropped = cards.pop()!;
    missing.push({
      ref: dropped.displayId,
      reason: 'Not shown to keep the result small; show it on its own.'
    });
  }
  return fitted;
}

// ---- Tools ------------------------------------------------------------------

export async function renderProjectMissions(
  args: Record<string, unknown>,
  context: RenderContext,
  run: ProtocolRunner
): Promise<RenderedToolResult> {
  const projectId = stringArg(args, 'projectId');
  if (!projectId) throw new Error('projectId is required');
  const section = stringArg(args, 'section');
  if (section !== null && !['review', 'execute', 'next'].includes(section)) {
    throw new Error("section must be 'review', 'execute' or 'next'");
  }
  const offset = integerArg(args, 'offset', 0, Number.MAX_SAFE_INTEGER);
  if (offset !== null && section === null) throw new Error('offset requires section');
  const limit = integerArg(args, 'limit', 1, 100);
  const workspaceId = stringArg(args, 'workspaceId');

  const result = await run(
    'project-missions',
    body({
      '--project-id': projectId,
      ...(workspaceId ? { '--workspace-id': workspaceId } : {}),
      ...(section ? { '--section': section } : {}),
      ...(offset !== null ? { '--offset': String(offset) } : {}),
      ...(limit !== null ? { '--limit': String(limit) } : {})
    })
  );
  const selection = selectionResult(result);
  if (selection) return selection;
  const view = result as ProjectMissionsView;
  const base = context.webBaseUrl;
  const withUrls: ProjectMissionsView = {
    ...view,
    project: { ...view.project, url: absoluteUrl(base, view.project.route) },
    sections: view.sections.map(entry => ({
      ...entry,
      missions: entry.missions.map(card => withUrl(card, base))
    }))
  };
  const fitted = fitProjectMissions(withUrls);
  const now = context.now?.() ?? new Date();
  return rendered(projectMissionsText(fitted, now), fitted as unknown as Record<string, unknown>);
}

function errorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message || 'Could not be read.';
}

export async function renderMissionCards(
  args: Record<string, unknown>,
  context: RenderContext,
  run: ProtocolRunner
): Promise<RenderedToolResult> {
  const rawIds = args.missionIds;
  const query = stringArg(args, 'query');
  if (rawIds !== undefined && query !== null) {
    throw new Error('Pass missionIds or query, not both');
  }

  let refs: string[];
  let source: MissionCardsView['source'];
  let totalMatched: number | null = null;
  if (rawIds !== undefined) {
    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > MAX_RENDERED_CARDS ||
      !rawIds.every(id => typeof id === 'string' && id.trim() !== '')
    ) {
      throw new Error(`missionIds must be 1 to ${MAX_RENDERED_CARDS} mission ids`);
    }
    refs = [...new Set(rawIds.map(id => (id as string).trim()))];
    source = 'ids';
  } else if (query !== null) {
    const limit = integerArg(args, 'limit', 1, MAX_RENDERED_CARDS) ?? DEFAULT_QUERY_LIMIT;
    const projectId = stringArg(args, 'projectId');
    const workspaceId = stringArg(args, 'workspaceId');
    const status = stringArg(args, 'status');
    const found = await run(
      'search',
      body({
        '--response-version': '3',
        '--query': query,
        '--limit': String(limit),
        ...(projectId ? { '--project-id': projectId } : {}),
        ...(workspaceId ? { '--workspace-id': workspaceId } : {}),
        ...(status ? { '--status': status } : {})
      })
    );
    const selection = selectionResult(found);
    if (selection) return selection;
    const results = isRecord(found) && Array.isArray(found.results) ? found.results : [];
    refs = results
      .filter(isRecord)
      .map(result => result.id)
      .filter((id): id is string => typeof id === 'string')
      .slice(0, limit);
    totalMatched =
      isRecord(found) && typeof found.totalMatchedBeforeLimit === 'number'
        ? found.totalMatchedBeforeLimit
        : null;
    source = 'search';
  } else {
    throw new Error('Pass missionIds, or query to show what a search finds');
  }

  const settled = await Promise.allSettled(
    refs.map(ref => run('mission-card', body({ '--mission-id': ref })))
  );
  const cards: MissionCard[] = [];
  const missing: MissionCardsView['missing'] = [];
  settled.forEach((outcome, index) => {
    const ref = refs[index]!;
    if (outcome.status === 'rejected') {
      missing.push({ ref, reason: errorReason(outcome.reason) });
      return;
    }
    const value = outcome.value;
    if (isRecord(value) && isRecord(value.card)) {
      cards.push(withUrl(value.card as unknown as MissionCard, context.webBaseUrl));
    } else {
      missing.push({ ref, reason: 'Not found.' });
    }
  });

  const view = fitMissionCards({
    kind: 'mission_cards',
    cards,
    source,
    query,
    missing,
    totalMatched,
    generatedAt: new Date().toISOString()
  });
  const now = context.now?.() ?? new Date();
  return rendered(missionCardsText(view, now), view as unknown as Record<string, unknown>);
}
