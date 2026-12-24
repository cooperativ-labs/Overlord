import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export type EnvProfile = 'development' | 'production';

/**
 * The one `.env` parser. Follows dotenv's `parse` except that an unquoted `#`
 * starts a comment only after whitespace (or directly after `=`), so `a#b` in a
 * password or URL is never silently truncated.
 *
 * Repo scripts load this file with plain `node` before install or build: keep it
 * free of non-`node:` imports and of TypeScript that Node cannot strip.
 */
export function parseDotenv(src: string): Record<string, string> {
  const obj: Record<string, string> = {};
  const line =
    /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n](?:[^#\r\n]|(?<!\s)#)*)?\s*(?:#.*)?(?:$|$)/gm;
  const lines = src.replace(/\r\n?/g, '\n');
  let match: RegExpExecArray | null;
  while ((match = line.exec(lines)) !== null) {
    const key = match[1];
    if (!key) continue;
    let value = (match[2] ?? '').trim();
    const maybeQuote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/m, '$2');
    if (maybeQuote === '"') {
      value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    }
    obj[key] = value;
  }
  return obj;
}

export function resolveEnvFileNames(profile: EnvProfile): string[] {
  return profile === 'production' ? ['.env.prod'] : ['.env.local'];
}

/** A relative `OVLD_HOME` in an env file is resolved against that file's directory. */
export function normalizeEnvFileValue({
  key,
  value,
  baseDir
}: {
  key: string;
  value: string;
  baseDir: string;
}): string {
  if (key !== 'OVLD_HOME') return value;
  if (!value.trim() || path.isAbsolute(value)) return value;
  return path.resolve(baseDir, value);
}

/**
 * Backfills `process.env` from the env file for `profile` in `dir`, without
 * overwriting any value already present. Development workflows read `.env.local`
 * only; production/packaged workflows read `.env.prod` only. Missing files are
 * silently skipped. Keys in `skipKeys` are never loaded.
 */
export function loadEnvDefaults(
  dir: string,
  profile: EnvProfile = 'development',
  { skipKeys = [] }: { skipKeys?: string[] } = {}
): void {
  for (const file of resolveEnvFileNames(profile)) {
    const filePath = path.join(dir, file);
    if (!existsSync(filePath)) continue;
    const parsed = parseDotenv(readFileSync(filePath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (skipKeys.includes(key)) continue;
      if (!process.env[key]?.trim()) {
        process.env[key] = normalizeEnvFileValue({ key, value, baseDir: path.dirname(filePath) });
      }
    }
  }
}
