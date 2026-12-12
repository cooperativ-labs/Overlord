/** Up-to-two-letter initials from a display name, or `fallback` when none. */
export function initialsFor(source: string | null | undefined, fallback = 'OL'): string {
  const initials = (source ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part.charAt(0).toUpperCase())
    .join('');
  return initials || fallback;
}
