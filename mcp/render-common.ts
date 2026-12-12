import { isRecord } from './records.ts';

/** A render tool's answer: text for every client, structured content for the widget. */
export type RenderedToolResult = {
  readonly renderedToolResult: true;
  text: string;
  structuredContent: Record<string, unknown>;
};

export function isRenderedToolResult(value: unknown): value is RenderedToolResult {
  return isRecord(value) && value.renderedToolResult === true;
}

export function rendered(
  text: string,
  structuredContent: Record<string, unknown>
): RenderedToolResult {
  return { renderedToolResult: true, text, structuredContent };
}

/** A non-blank string argument, trimmed; null when absent or blank. */
export function stringArg(args: Record<string, unknown>, name: string): string | null {
  const value = args[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** An optional integer argument within [min, max]; throws when present but out of range. */
export function integerArg(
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

/** `base` (trailing slashes dropped) plus `route`; null when there is no base. */
export function absoluteUrl(base: string | null, route: string): string | null {
  return base ? `${base.replace(/\/+$/, '')}${route}` : null;
}

/** Length of a value's JSON, for fitting structured content to its budget. */
export function size(value: unknown): number {
  return JSON.stringify(value).length;
}

/** A `project_selection_required` answer from Protocol, passed through as text. */
export function selectionResult(value: unknown): RenderedToolResult | null {
  if (!isRecord(value) || value.status !== 'project_selection_required') return null;
  const projects = Array.isArray(value.projects) ? value.projects.filter(isRecord) : [];
  const message =
    typeof value.message === 'string'
      ? value.message
      : 'More than one project matches. Ask which one, then retry with workspaceId.';
  const lines = projects.map(
    project =>
      `  - ${String(project.name ?? project.projectName ?? project.id)} (workspace ${String(
        project.workspaceName ?? project.workspaceSlug ?? project.workspaceId ?? '?'
      )})`
  );
  return rendered([message, ...lines].join('\n'), value);
}
