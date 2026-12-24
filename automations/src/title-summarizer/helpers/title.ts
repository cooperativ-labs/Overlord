export function normalizeInstructionText(value: string | null | undefined): string {
  return (value ?? '').trim();
}
