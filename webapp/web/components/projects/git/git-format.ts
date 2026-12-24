import { relativeTime } from '../../../lib/format-date.ts';

/** The eight-character commit id every Git tab shows, or `missing` when there is none. */
export function shortSha(sha: string | null | undefined, missing = '—'): string {
  return sha ? sha.slice(0, 8) : missing;
}

/** `relativeTime` against the current clock (or `nowIso`); an absent time reads `never`. */
export function timeSince(
  iso: string | null | undefined,
  nowIso: string = new Date().toISOString()
): string {
  return relativeTime(iso, nowIso, { missing: 'never' });
}
