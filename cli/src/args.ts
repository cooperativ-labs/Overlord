import { CliError } from './errors.js';

export type ParsedArgs = {
  positional: string[];
  flags: Map<string, string | true>;
};

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) continue;

    if (token === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }

    if (token.startsWith('--')) {
      const eqIndex = token.indexOf('=');
      if (eqIndex >= 0) {
        flags.set(token.slice(0, eqIndex), token.slice(eqIndex + 1));
        continue;
      }

      const next = argv[index + 1];
      if (next !== undefined && (!next.startsWith('-') || next === '-')) {
        flags.set(token, next);
        index += 1;
      } else {
        flags.set(token, true);
      }
      continue;
    }

    positional.push(token);
  }

  return { positional, flags };
}

/**
 * Every value of a repeatable flag, in order; `parseArgs` keeps only the last.
 * A bare occurrence is returned as `true`.
 */
export function repeatedFlagValues(argv: string[], name: string): Array<string | true> {
  const end = argv.indexOf('--');
  const tokens = end >= 0 ? argv.slice(0, end) : argv;
  return tokens.flatMap((token, index) => {
    if (token.startsWith(`${name}=`)) return [token.slice(name.length + 1)];
    // Parse this occurrence with its possible value, as `parseArgs` would.
    if (token === name) return [parseArgs(tokens.slice(index, index + 2)).flags.get(name)!];
    return [];
  });
}

export function flagValue(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === true || value === undefined) return undefined;
  return value;
}

export function flagBoolean(flags: Map<string, string | true>, name: string): boolean {
  return flags.has(name);
}

/** Optional tri-state boolean from `--flag` / `--no-flag` / `--flag true|false`. */
export function flagOptionalBoolean({
  flags,
  name,
  negatedName
}: {
  flags: Map<string, string | true>;
  name: string;
  negatedName?: string;
}): boolean | undefined {
  if (negatedName && flags.has(negatedName)) return false;
  if (!flags.has(name)) return undefined;
  const value = flags.get(name);
  if (value === true || value === 'true') return true;
  if (value === 'false') return false;
  return true;
}

export function requireFlag(flags: Map<string, string | true>, name: string): string {
  const value = flagValue(flags, name);
  if (!value) {
    throw new Error(`Missing required flag: ${name}`);
  }
  return value;
}

/** Inline `--*-json` values larger than this are rejected; use the paired `--*-file -` flag. */
export const MAX_INLINE_JSON_CHARS = 8_192;

const INLINE_JSON_FLAG_PAIRS = [
  { jsonFlag: '--payload-json', fileFlag: '--payload-file' },
  { jsonFlag: '--artifacts-json', fileFlag: '--artifacts-file' },
  { jsonFlag: '--reviews-json', fileFlag: '--reviews-file' },
  { jsonFlag: '--objectives-json', fileFlag: '--objectives-file' },
  { jsonFlag: '--changes-json', fileFlag: '--changes-file' },
  { jsonFlag: '--declared-paths-json', fileFlag: '--declared-paths-file' },
  { jsonFlag: '--value-json', fileFlag: '--value-file' }
] as const;

export function rejectOversizedInlineJson({ flags }: { flags: Map<string, string | true> }): void {
  for (const { jsonFlag, fileFlag } of INLINE_JSON_FLAG_PAIRS) {
    const value = flagValue(flags, jsonFlag);
    if (value === undefined || value.length <= MAX_INLINE_JSON_CHARS) continue;

    throw new CliError({
      message:
        `${jsonFlag} is too large (${value.length} chars; limit ${MAX_INLINE_JSON_CHARS}). ` +
        `Pass the JSON via ${fileFlag} - and stream it on stdin instead. ` +
        'Keep short values like --summary inline.'
    });
  }
}
