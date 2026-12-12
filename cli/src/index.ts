import { parseArgs } from './args.js';
import { CliError, formatCliError } from './errors.js';
import { assertKnownFlags } from './flag-registry.js';
import { printHelp } from './help.js';
import { runVersionCommand } from './version.js';

const MIN_NODE_MAJOR = 24;

/** Commands without their own dispatch case; each needs a CLI runtime. */
const RUNTIME_COMMANDS = new Set([
  'create-project',
  'org-setup',
  'add-cwd',
  'add-url',
  'add-et',
  'attach',
  'launch',
  'runner',
  'missions',
  'statuses',
  'requests',
  'mission',
  'changes'
]);

function assertSupportedNodeVersion(): void {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '', 10);

  if (Number.isNaN(major) || major < MIN_NODE_MAJOR) {
    throw new CliError({
      message: `Overlord CLI requires Node.js ${MIN_NODE_MAJOR} or newer. Found ${process.version}.`
    });
  }
}

function wantsJsonOutput(args: string[]): boolean {
  return args.includes('--json');
}

async function dispatchCommand({
  primaryCommand,
  command,
  args,
  stdin
}: {
  primaryCommand: string;
  command: string | undefined;
  args: string[];
  stdin?: string;
}): Promise<void> {
  // Reject `--`-flags a command does not understand instead of silently
  // ignoring them. Commands not in the registry (notably `protocol`, whose
  // flags the Protocol Layer owns) are skipped inside assertKnownFlags.
  if (command !== undefined) {
    assertKnownFlags({ command, flags: parseArgs(args).flags, primaryCommand });
  }

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      printHelp({ primaryCommand });
      return;
    case 'version':
    case '--version':
    case '-v':
      runVersionCommand({ json: wantsJsonOutput(args) });
      return;
    case 'update': {
      const { runUpdateCommand } = await import('./update.js');
      await runUpdateCommand({ rest: args });
      return;
    }
    case 'init':
    case 'doctor':
    case 'setup':
    case 'agent-setup':
    case 'config':
    case 'auth':
    case 'user-token':
    case 'prune': {
      const { runLocalCommand } = await import('./management.js');
      await runLocalCommand({ command, rest: args });
      return;
    }
    case 'serve': {
      const { runServeCommand } = await import('./serve.js');
      await runServeCommand({ rest: args });
      return;
    }
    case 'agent-session': {
      // Local, offline capability reader. It never opens the CLI runtime or the backend
      // client, so an unbound session can ask what a harness supports with no I/O.
      const [subcommand, ...rest] = args;
      const { runAgentSessionCommand } = await import('./agent-session/index.js');
      await runAgentSessionCommand({ subcommand, args: rest, primaryCommand });
      return;
    }
    case 'models': {
      const { runModelsCommand } = await import('./models-command.js');
      await runModelsCommand({ rest: args, primaryCommand });
      return;
    }
    case 'status-line': {
      // A harness status surface. Answers from local state only and exits 0 on every path; a
      // stale cache starts one detached refresh (cli/src/status-line.ts).
      const { runStatusLineCommand } = await import('./status-line.js');
      await runStatusLineCommand({ flags: parseArgs(args).flags });
      return;
    }
    case 'contract': {
      const [subcommand, ...rest] = args;
      if (!subcommand) {
        throw new CliError({ message: 'Usage: ovld contract <subcommand> [flags]' });
      }
      const { runContractCommand } = await import('./contract.js');
      await runContractCommand({ subcommand, args: rest, primaryCommand });
      return;
    }
    case 'protocol': {
      const [subcommand, ...rest] = args;
      if (!subcommand) {
        throw new CliError({ message: 'Usage: ovld protocol <subcommand> [flags]' });
      }
      const { openCliRuntime } = await import('./runtime.js');
      const { runProtocolCommand } = await import('./commands/protocol.js');
      await runProtocolCommand({
        runtime: openCliRuntime(),
        subcommand,
        args: rest,
        stdin,
        primaryCommand
      });
      return;
    }
    case 'create':
    case 'prompt': {
      const { openCliRuntime } = await import('./runtime.js');
      const { runCreationCommand } = await import('./commands/creation.js');
      await runCreationCommand({
        runtime: openCliRuntime(),
        subcommand: command,
        args,
        stdin,
        primaryCommand
      });
      return;
    }
    case 'inbox': {
      const [subcommand, ...rest] = args;
      if (subcommand !== 'create') {
        throw new CliError({
          message: 'Usage: ovld inbox create --title <title> --objective <objective>'
        });
      }
      const { openCliRuntime } = await import('./runtime.js');
      const { runProtocolCommand } = await import('./commands/protocol.js');
      await runProtocolCommand({
        runtime: openCliRuntime(),
        subcommand: 'create',
        // An inbox capture has one text and no summary; `--objective` stays
        // its flag and maps onto the protocol's instructions flag (ADR 0083).
        args: [
          '--unassigned-to-project',
          ...rest.map(arg =>
            arg === '--objective'
              ? '--objective-instructions'
              : arg.startsWith('--objective=')
                ? `--objective-instructions=${arg.slice('--objective='.length)}`
                : arg
          )
        ],
        stdin,
        primaryCommand
      });
      return;
    }
    default: {
      if (!RUNTIME_COMMANDS.has(command)) {
        throw new CliError({
          message: `Unknown command: ${command}\nRun \`${primaryCommand} help\` for usage.`
        });
      }
      const { openCliRuntime } = await import('./runtime.js');
      const { runManagementCommand } = await import('./commands.js');
      await runManagementCommand({ runtime: openCliRuntime(), command, rest: args });
    }
  }
}

export async function runCli({
  primaryCommand,
  argv = process.argv.slice(2),
  stdin
}: {
  primaryCommand: string;
  argv?: string[];
  stdin?: string;
}): Promise<void> {
  assertSupportedNodeVersion();

  const [command, ...rest] = argv;

  try {
    await dispatchCommand({ primaryCommand, command, args: rest, stdin });
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError({ message: formatCliError(error) });
  }
}

export { redactSecrets } from './redact-secrets.js';
export { getCliVersion } from './version.js';
