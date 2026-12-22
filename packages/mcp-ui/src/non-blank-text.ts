/** The string itself when it holds more than whitespace, else null. */
export function nonBlankText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
