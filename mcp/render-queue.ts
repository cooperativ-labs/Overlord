import {
  isQueueEntryLocked,
  type ObjectiveQueueView,
  type QueueEntry,
  queueEntryHoldText,
  type QueueGroup,
  queueSettingsText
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
 * `overlord_render_queue` (ADR 0132): queued objective executions, read through Protocol
 * `objective-queue` so RBAC and project resolution are exactly the Protocol's. Returns
 * standalone text for a client without widgets plus the structured content
 * `ui://overlord/objective-queue.html` draws.
 */

function stringArg(args: Record<string, unknown>, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function rendered(text: string, structuredContent: Record<string, unknown>): RenderedToolResult {
  return { renderedToolResult: true, text, structuredContent };
}

const STATE_TEXT: Record<QueueEntry['state'], string> = {
  waiting: 'waiting',
  blocked: 'blocked',
  dispatched: 'dispatched',
  running: 'running'
};

function entryLines(view: ObjectiveQueueView, queue: QueueGroup, entry: QueueEntry): string[] {
  const catalog = view.catalogs[queue.project.workspaceId];
  const lines = [
    `  ${entry.position}. ${entry.objective.label} [${STATE_TEXT[entry.state]}]`,
    `      ${entry.objective.displayId} · ${entry.mission.displayId} ${entry.mission.title}`.trimEnd(),
    `      Settings: ${queueSettingsText(catalog, entry.settings)} · revision ${entry.objective.revision}`
  ];
  if (isQueueEntryLocked(entry) && entry.runSettings) {
    lines.push(
      `      This run uses: ${queueSettingsText(catalog, entry.runSettings)} (fixed while it runs)`
    );
  }
  const hold = queueEntryHoldText(entry);
  if (hold) lines.push(`      ${hold}`);
  if (entry.mission.url) lines.push(`      Open: ${entry.mission.url}`);
  return lines;
}

function catalogLines(view: ObjectiveQueueView): string[] {
  const lines: string[] = [];
  const workspaces = Object.keys(view.catalogs);
  for (const workspaceId of workspaces) {
    const catalog = view.catalogs[workspaceId]!;
    if (workspaces.length > 1) lines.push(`Agent catalog (workspace ${workspaceId}):`);
    else lines.push('Agent catalog:');
    for (const agent of catalog.agents) {
      const models = agent.models
        .filter(model => model.enabled)
        .map(model =>
          model.reasoningOptions.length > 0
            ? `${model.id} (${agent.reasoningLabel.toLowerCase()}: ${model.reasoningOptions.join(', ')})`
            : model.id
        );
      const defaults = [
        agent.defaultModel ? `default model ${agent.defaultModel}` : null,
        agent.defaultReasoningEffort
          ? `default ${agent.reasoningLabel.toLowerCase()} ${agent.defaultReasoningEffort}`
          : null
      ].filter(Boolean);
      lines.push(
        `  ${agent.key} (${agent.label})${defaults.length > 0 ? `: ${defaults.join(', ')}` : ''}${
          models.length > 0 ? `; models ${models.join('; ')}` : ''
        }`
      );
    }
  }
  return lines;
}

/** The board 5 text fallback: every queue, readable without a widget. */
export function objectiveQueueText(view: ObjectiveQueueView): string {
  const lines = [
    `Overlord: objective queue for ${view.scope.label} (${view.total} entr${view.total === 1 ? 'y' : 'ies'})`
  ];
  if (view.queues.length === 0) {
    lines.push('', `Nothing is queued in ${view.scope.label}.`);
    return lines.join('\n');
  }
  for (const queue of view.queues) {
    const project = view.scope.kind === 'all' ? `${queue.project.name} · ` : '';
    lines.push(
      '',
      `${project}${queue.name}${queue.isDefault ? ' (default)' : ''} · ${queue.paused ? 'Paused' : 'Active'} · ${queue.entries.length} entr${queue.entries.length === 1 ? 'y' : 'ies'}`
    );
    if (!queue.canEditSettings) lines.push('  You cannot change objective settings here.');
    if (!queue.canManageQueue) lines.push('  You cannot reorder or remove entries here.');
    for (const entry of queue.entries) lines.push(...entryLines(view, queue, entry));
  }
  if (view.truncated) {
    lines.push('', 'Some entries were left out to stay under the size limit; name one project.');
  }
  lines.push('', ...catalogLines(view));
  lines.push(
    '',
    'Change settings with overlord_update_objective (agent, model and reasoningEffort together, expectedRevision from the row), reorder with overlord_reorder_run_queue (the whole order), remove with overlord_queue_objective remove: true. Only when the person asks.'
  );
  return lines.join('\n');
}

function size(value: unknown): number {
  return JSON.stringify(value).length;
}

/**
 * Keeps the view under the result-size budget by dropping trailing entries of the last
 * queues, and says so (`truncated`), so nothing is left out silently. `alongside` measures
 * what travels with the structured content in the same result, the text fallback, which
 * repeats every row: a host's result limit applies to both.
 */
export function fitObjectiveQueue(
  view: ObjectiveQueueView,
  budget = STRUCTURED_CONTENT_BUDGET,
  alongside: (fitted: ObjectiveQueueView) => number = () => 0
): ObjectiveQueueView {
  if (size(view) + alongside(view) <= budget) return view;
  const queues = view.queues.map(queue => ({ ...queue, entries: [...queue.entries] }));
  const fitted: ObjectiveQueueView = { ...view, queues, truncated: true };
  while (size(fitted) + alongside(fitted) > budget) {
    const last = queues[queues.length - 1];
    if (!last) break;
    if (last.entries.length > 1) last.entries.pop();
    else if (queues.length > 1) queues.pop();
    else break;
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

export async function renderObjectiveQueue(
  args: Record<string, unknown>,
  context: RenderContext,
  run: ProtocolRunner
): Promise<RenderedToolResult> {
  const projectId = stringArg(args, 'projectId');
  const workspaceId = stringArg(args, 'workspaceId');
  const flags: ProtocolRequestBody['flags'] = {
    ...(projectId ? { '--project-id': projectId } : {}),
    ...(workspaceId ? { '--workspace-id': workspaceId } : {})
  };
  const result = await run('objective-queue', { flags });
  const selection = selectionResult(result);
  if (selection) return selection;

  const raw = result as ObjectiveQueueView & { responseShapeVersion?: number };
  const { responseShapeVersion: _version, ...view } = raw;
  const base = context.webBaseUrl ? context.webBaseUrl.replace(/\/+$/, '') : null;
  const withUrls: ObjectiveQueueView = {
    ...view,
    queues: view.queues.map(queue => ({
      ...queue,
      entries: queue.entries.map(entry => ({
        ...entry,
        mission: { ...entry.mission, url: base ? `${base}${entry.mission.route}` : null }
      }))
    }))
  };
  const fitted = fitObjectiveQueue(
    withUrls,
    STRUCTURED_CONTENT_BUDGET,
    candidate => JSON.stringify(objectiveQueueText(candidate)).length
  );
  return rendered(objectiveQueueText(fitted), fitted as unknown as Record<string, unknown>);
}
