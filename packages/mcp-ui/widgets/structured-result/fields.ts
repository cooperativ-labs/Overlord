/** One labelled field of a structured tool result, ready to render. */
export type ResultField =
  | { key: string; label: string; kind: 'text'; text: string }
  | {
      key: string;
      label: string;
      kind: 'list';
      items: Array<{ primary: string; secondary: string | null }>;
      more: number;
    }
  | { key: string; label: string; kind: 'json'; json: string };

/** Rows shown per list before "N more not shown"; the text result always has all of them. */
export const LIST_LIMIT = 25;

const PRIMARY_KEYS = ['title', 'name', 'label', 'text', 'path', 'summary', 'id'] as const;
const SECONDARY_KEYS = ['displayId', 'key', 'state', 'status', 'type', 'kind'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `missionDisplayId` → "Mission display id". */
export function labelFor(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.length === 0 ? key : words.charAt(0).toUpperCase() + words.slice(1);
}

function scalarText(value: unknown): string | null {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'number') return String(value);
  }
  return null;
}

function listItem(value: unknown): { primary: string; secondary: string | null } {
  const scalar = scalarText(value);
  if (scalar !== null) return { primary: scalar, secondary: null };
  if (isRecord(value)) {
    const primary = firstString(value, PRIMARY_KEYS) ?? JSON.stringify(value);
    const secondary = firstString(
      value,
      SECONDARY_KEYS.filter(key => value[key] !== primary)
    );
    return { primary, secondary: secondary === primary ? null : secondary };
  }
  return { primary: JSON.stringify(value), secondary: null };
}

/**
 * Turns a tool's structured content into labelled fields: scalars as text, arrays as
 * compact lists (title or name first, display id or state beside it), and anything
 * else as formatted JSON. A non-object result is one field.
 */
export function resultFields(data: unknown): ResultField[] {
  if (data === null || data === undefined) return [];
  if (!isRecord(data)) {
    return [{ key: 'result', label: 'Result', kind: 'json', json: JSON.stringify(data, null, 2) }];
  }
  const fields: ResultField[] = [];
  for (const [key, value] of Object.entries(data)) {
    const label = labelFor(key);
    const scalar = scalarText(value);
    if (scalar !== null) {
      fields.push({ key, label, kind: 'text', text: scalar });
    } else if (Array.isArray(value)) {
      fields.push({
        key,
        label,
        kind: 'list',
        items: value.slice(0, LIST_LIMIT).map(listItem),
        more: Math.max(0, value.length - LIST_LIMIT)
      });
    } else {
      fields.push({ key, label, kind: 'json', json: JSON.stringify(value, null, 2) });
    }
  }
  return fields;
}
