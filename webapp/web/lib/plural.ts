/** `3 files`: a count with its noun, pluralised with `s` unless `many` says otherwise. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
