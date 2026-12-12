import { launchLocally, queueLaunch } from './commands/launch.js';
import { listMissions, readMission, showMissionChanges } from './commands/missions.js';
import {
  createProject,
  linkDirectory,
  linkUrl,
  listStatuses,
  registerExecutionTarget
} from './commands/projects.js';
import { runRequestsCommand } from './commands/requests.js';
import { runRunnerCommand } from './commands/runner.js';
import { flagBoolean, parseArgs } from './args.js';
import { CliError } from './errors.js';
import { runOrgSetupCommand } from './org-setup.js';
import { type CliRuntime } from './runtime.js';

export async function runManagementCommand({
  runtime,
  command,
  rest
}: {
  runtime?: CliRuntime;
  command: string;
  rest: string[];
}): Promise<void> {
  if (!runtime) throw new CliError({ message: `Command requires a backend: ${command}` });

  const parsed = parseArgs(rest);
  const json = flagBoolean(parsed.flags, '--json');
  const input = { runtime, parsed, json, rest };
  switch (command) {
    case 'create-project':
      return createProject(input);
    case 'org-setup':
      return runOrgSetupCommand({ runtime, parsed });
    case 'add-cwd':
      return linkDirectory(input);
    case 'add-url':
      return linkUrl(input);
    case 'add-et':
      return registerExecutionTarget(input);
    case 'statuses':
      return listStatuses(input);
    case 'attach':
      return queueLaunch(input);
    case 'launch':
      return launchLocally(input);
    case 'runner':
      return runRunnerCommand(input);
    case 'missions':
      return listMissions(input);
    case 'requests':
      return runRequestsCommand(input);
    case 'mission':
      return readMission(input);
    case 'changes':
      return showMissionChanges(input);
    default:
      throw new CliError({ message: `Unknown command: ${command}` });
  }
}
