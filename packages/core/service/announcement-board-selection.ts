/** Resolve the same board selection for Protocol calls and session guidance. */
export function selectAnnouncementResource(
  resourceKeys: readonly string[],
  objectiveResourceKey: string | null,
  explicitResourceKey: string | null = null
):
  | { kind: 'selected'; key: string }
  | { kind: 'unknown'; key: string }
  | { kind: 'empty' }
  | { kind: 'required' } {
  const key =
    explicitResourceKey ??
    (objectiveResourceKey?.trim() || null) ??
    (resourceKeys.length === 1 ? resourceKeys[0]! : null);
  if (key !== null) {
    return { kind: resourceKeys.includes(key) ? 'selected' : 'unknown', key };
  }
  return { kind: resourceKeys.length === 0 ? 'empty' : 'required' };
}
