import { flagValue, parseArgs } from '../args.js';
import { listAccessibleProjects } from '../discover-project-local.js';
import { CliError } from '../errors.js';
import { type CliRuntime } from '../runtime.js';

import { runProtocolCommand } from './protocol.js';
import { asRecord } from './shared.js';

async function discoverProjectId(runtime: CliRuntime): Promise<string> {
  const projects = await listAccessibleProjects({ backend: runtime.backend });
  const first = projects[0];
  const id = asRecord(first).id;
  if (typeof id !== 'string') {
    throw new CliError({ message: 'No project found. Create one with `ovld create-project`.' });
  }
  return id;
}

export async function runCreationCommand({
  runtime,
  subcommand,
  args,
  stdin,
  primaryCommand
}: {
  runtime: CliRuntime;
  subcommand: 'create' | 'prompt';
  args: string[];
  stdin?: string;
  primaryCommand: string;
}): Promise<void> {
  const { flags, positional } = parseArgs(args);
  const endOfFlags = args.indexOf('--');
  const helpRequested =
    flags.has('--help') || (endOfFlags === -1 ? args : args.slice(0, endOfFlags)).includes('-h');
  if (!helpRequested) {
    if (!flagValue(flags, '--project-id')) {
      flags.set('--project-id', await discoverProjectId(runtime));
    }
    const instructions = positional.join(' ');
    if (instructions && !flagValue(flags, '--objective-instructions')?.trim()) {
      flags.set('--objective-instructions', instructions);
    }
    args = [...flags].map(([flag, value]) => (value === true ? flag : `${flag}=${value}`));
  }
  await runProtocolCommand({ runtime, subcommand, args, stdin, primaryCommand });
}
