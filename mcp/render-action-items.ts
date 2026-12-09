import {
  ACTION_ITEMS_FILTERS,
  type ActionItem,
  actionItemKindLabel,
  actionItemProvenance,
  type ActionItemsView,
  isActionItemQuestion
} from '@overlord/contract/mcp-render';

import type { ProtocolRequestBody } from '../backend/protocol.ts';

import { isRecord } from './records.ts';
import {
  type ProtocolRunner,
  type RenderContext,
  type RenderedToolResult,
  STRUCTURED_CONTENT_BUDGET
} from './render-missions.ts';

/**
 * `overlord_render_human_action_items` (ADR 0131): what needs a person, read through
 * Protocol `action-items` so RBAC and project resolution are exactly the Protocol's.
 * Returns standalone text for a client without widgets plus the compact structured content
 * `ui://overlord/action-items.html` draws.
 */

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

function rendered(text: string, structuredContent: Record<string, unknown>): RenderedToolResult {
  return { renderedToolResult: true, text, structuredContent };
}

const FILTER_TEXT = {
  all: 'all',
  blocking: 'blocking only',
  questions: 'questions and choices only'
} as const;

function itemLines(item: ActionItem, now: Date): string[] {
  const lines = [`  [${actionItemKindLabel(item)}] ${item.text}`];
  lines.push(`      ${actionItemProvenance(item, now)}`);
  lines.push(
    `      id ${item.id}${isActionItemQuestion(item) ? ` · revision ${item.revision}` : ''}`
  );
  if (item.reason) lines.push(`      Why: ${item.reason}`);
  if (item.command) lines.push(`      Run: ${item.command}`);
  if (item.verify) lines.push(`      Verify: ${item.verify}`);
  if (item.link) lines.push(`      Link: ${item.link}`);
  if (item.options && item.options.length > 0) {
    lines.push(
      `      Options: ${item.options.map(option => `${option.label} (${option.optionId})`).join(' | ')}${
        item.allowsFreeText ? ' | or a typed answer' : ''
      }`
    );
  } else if (isActionItemQuestion(item) && item.allowsFreeText) {
    lines.push('      Answer: a typed answer');
  }
  if (item.answerable === false && item.notAnswerableReason) {
    lines.push(`      Cannot answer here: ${item.notAnswerableReason}`);
  }
  if (item.mission.url) lines.push(`      Open: ${item.mission.url}`);
  return lines;
}

/** The board 5 text fallback: the whole list, readable without a widget. */
export function actionItemsText(view: ActionItemsView, now: Date): string {
  const { counts } = view;
  const lines = [
    `Overlord: what needs you in ${view.scope.label} (${counts.all} open: ${counts.blocking} blocking, ${counts.questions} question${counts.questions === 1 ? '' : 's'})`
  ];
  if (view.filter !== 'all') lines.push(`Showing ${FILTER_TEXT[view.filter]}.`);
  if (!view.requestsIncluded) {
    lines.push(
      'Questions and choices are not included for a workspace where you cannot read agent requests.'
    );
  }
  lines.push('');
  if (view.items.length === 0) {
    lines.push(
      view.total === 0 && counts.all === 0
        ? `No open actions. Nothing needs you in ${view.scope.label} right now.`
        : 'Nothing matches this filter.'
    );
  }
  for (const item of view.items) lines.push(...itemLines(item, now));
  const end = view.offset + view.items.length;
  if (view.nextOffset !== null) {
    lines.push(
      '',
      `Showing ${view.offset + 1}-${end} of ${view.total}. ${view.total - end} more: call again with offset ${view.nextOffset}.`
    );
  }
  if (view.items.length > 0) {
    lines.push(
      '',
      'Resolve a human action with overlord_resolve_items (done or dismissed, with a reason); answer a question or choice with overlord_answer_request. Only when the person asks.'
    );
  }
  return lines.join('\n');
}

function size(value: unknown): number {
  return JSON.stringify(value).length;
}

/**
 * Pages the view down to the budget (moving nextOffset back), never dropping rows silently.
 * `alongside` measures what travels with the structured content in the same result, the text
 * fallback: it repeats every field of every row, so a host's result limit applies to both.
 */
export function fitActionItems(
  view: ActionItemsView,
  budget = STRUCTURED_CONTENT_BUDGET,
  alongside: (fitted: ActionItemsView) => number = () => 0
): ActionItemsView {
  const items = [...view.items];
  const fitted = { ...view, items };
  while (size(fitted) + alongside(fitted) > budget && items.length > 1) {
    items.pop();
    fitted.nextOffset = view.offset + items.length;
  }
  return fitted;
}

/** A `project_selection_required` answer from Protocol, passed through as text. */
function selectionResult(value: unknown): RenderedToolResult | null {
  if (!isRecord(value) || value.status !== 'project_selection_required') return null;
  const projects = Array.isArray(value.projects) ? value.projects.filter(isRecord) : [];
  const message =
    typeof value.message === 'string'
      ? value.message
      : 'More than one project matches. Ask which one, then retry with workspaceId.';
  const lines = projects.map(
    project =>
      `  - ${String(project.name ?? project.id)} (workspace ${String(
        project.workspaceName ?? project.workspaceSlug ?? project.workspaceId ?? '?'
      )})`
  );
  return rendered([message, ...lines].join('\n'), value);
}

export async function renderHumanActionItems(
  args: Record<string, unknown>,
  context: RenderContext,
  run: ProtocolRunner
): Promise<RenderedToolResult> {
  const projectId = stringArg(args, 'projectId');
  const missionId = stringArg(args, 'missionId');
  const workspaceId = stringArg(args, 'workspaceId');
  const filter = stringArg(args, 'filter');
  if (filter !== null && !(ACTION_ITEMS_FILTERS as readonly string[]).includes(filter)) {
    throw new Error(`filter must be one of: ${ACTION_ITEMS_FILTERS.join(', ')}`);
  }
  const limit = integerArg(args, 'limit', 1, 100);
  const offset = integerArg(args, 'offset', 0, Number.MAX_SAFE_INTEGER);

  const flags: ProtocolRequestBody['flags'] = {
    ...(projectId ? { '--project-id': projectId } : {}),
    ...(missionId ? { '--mission-id': missionId } : {}),
    ...(workspaceId ? { '--workspace-id': workspaceId } : {}),
    ...(filter ? { '--filter': filter } : {}),
    ...(limit !== null ? { '--limit': String(limit) } : {}),
    ...(offset !== null ? { '--offset': String(offset) } : {})
  };
  const result = await run('action-items', { flags });
  const selection = selectionResult(result);
  if (selection) return selection;

  const raw = result as ActionItemsView & { responseShapeVersion?: number; capped?: boolean };
  const { responseShapeVersion: _version, capped: _capped, ...view } = raw;
  const base = context.webBaseUrl;
  const withUrls: ActionItemsView = {
    ...view,
    items: view.items.map(item => ({
      ...item,
      mission: { ...item.mission, url: absoluteUrl(base, item.mission.route) }
    }))
  };
  const now = context.now?.() ?? new Date();
  const fitted = fitActionItems(
    withUrls,
    STRUCTURED_CONTENT_BUDGET,
    candidate => JSON.stringify(actionItemsText(candidate, now)).length
  );
  return rendered(actionItemsText(fitted, now), fitted as unknown as Record<string, unknown>);
}
