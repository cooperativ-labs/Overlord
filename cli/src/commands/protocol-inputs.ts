import { PROTOCOL_COMMANDS } from '@overlord/contract';
import { readFileSync } from 'node:fs';

import { flagValue, repeatedFlagValues } from '../args.js';
import { CliError } from '../errors.js';

const PROTOCOL_FILE_FLAGS = [
  ...new Set(Object.values(PROTOCOL_COMMANDS).flatMap(command => command.fileFlags))
];

/** Repeatable one-claim flags and the array inputs the Protocol Layer accepts. */
const ANNOUNCEMENT_CLAIM_FLAGS = [
  { flag: '--version-claim', jsonFlag: '--version-claims-json', fileFlag: '--version-claims-file' },
  { flag: '--adr-claim', jsonFlag: '--adr-claims-json', fileFlag: '--adr-claims-file' }
] as const;

/**
 * Collect each `--version-claim` / `--adr-claim` object into the matching
 * `--*-claims-json` array, so claims need no hand-written array. Field
 * validation stays with the backend.
 */
export function collectAnnouncementClaimFlags({
  args,
  flags
}: {
  args: string[];
  flags: Record<string, string | true>;
}): void {
  for (const { flag, jsonFlag, fileFlag } of ANNOUNCEMENT_CLAIM_FLAGS) {
    const values = repeatedFlagValues(args, flag);
    if (values.length === 0) continue;
    if (jsonFlag in flags || fileFlag in flags) {
      throw new CliError({ message: `Use either ${flag} or ${jsonFlag}/${fileFlag}, not both.` });
    }
    const claims = values.map(value => {
      let claim: unknown = null;
      try {
        if (typeof value === 'string') claim = JSON.parse(value);
      } catch {
        // Reported below with the expected shape.
      }
      if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
        throw new CliError({ message: `${flag} takes one JSON object per occurrence.` });
      }
      return claim;
    });
    delete flags[flag];
    flags[jsonFlag] = JSON.stringify(claims);
  }
}

/**
 * Resolve each `--*-file` flag independently into its canonical `fileInputs`
 * entry.
 * At most one flag may use literal `-` (true stdin); real file paths are unlimited.
 */
export async function resolveProtocolFileInputs({
  flags,
  stdin
}: {
  flags: Map<string, string | true>;
  stdin?: string;
}): Promise<{ fileInputs: Record<string, string> }> {
  const stdinFlags = PROTOCOL_FILE_FLAGS.filter(name => flagValue(flags, name) === '-');
  if (stdinFlags.length > 1) {
    throw new CliError({
      message:
        `Only one --*-file flag may read from stdin ('-') at a time, but received: ` +
        `${stdinFlags.join(', ')}. Pipe a single payload on stdin and pass the others ` +
        `as inline values or real file paths.`
    });
  }

  let stdinContent: string | undefined;
  const readStdinOnce = (): string => {
    if (stdinContent !== undefined) return stdinContent;
    if (stdin !== undefined) {
      stdinContent = stdin;
    } else if (process.stdin.isTTY) {
      stdinContent = '';
    } else {
      stdinContent = readFileSync(0, 'utf8');
    }
    return stdinContent;
  };

  const fileInputs: Record<string, string> = {};

  for (const flagName of PROTOCOL_FILE_FLAGS) {
    const filePath = flagValue(flags, flagName);
    if (!filePath) continue;
    if (filePath === '-') {
      const content = readStdinOnce();
      fileInputs[flagName] = content;
    } else {
      fileInputs[flagName] = readFileSync(filePath, 'utf8');
    }
  }

  return { fileInputs };
}
