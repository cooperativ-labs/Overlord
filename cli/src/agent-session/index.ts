import { parseArgs } from '../args.js';
import { CliError } from '../errors.js';
import { printJson } from '../output.js';

import {
  AGENT_SESSION_CAPABILITY_IDS,
  findHarnessDescriptor,
  HARNESS_CAPABILITY_TIER_NAMES,
  HARNESS_CATALOG_DIGEST,
  HARNESS_DESCRIPTORS,
  type HarnessDescriptor
} from './descriptor.js';

/** Local capability catalog and control-plane entry points. */

const STATUS_MARK: Record<string, string> = {
  supported: 'ok  ',
  unsupported: 'no  ',
  'not-implemented': 'todo',
  unverified: '??  '
};

function describeEvidence(entry: {
  status: string;
  reason: string | null;
  evidenceRef: string | null;
  trackedAs: string | null;
}): string {
  if (entry.status === 'unsupported') {
    const reason = (entry.reason ?? '').replace(/\s+/g, ' ').trim();
    return `${reason}${entry.evidenceRef ? ` [evidence: ${entry.evidenceRef}]` : ''}`;
  }
  if (entry.trackedAs) return `tracked as ${entry.trackedAs}`;
  return '';
}

function printDescriptor(descriptor: HarnessDescriptor): void {
  const tierName = HARNESS_CAPABILITY_TIER_NAMES[descriptor.capabilityTier] ?? 'Unknown';
  console.log(`${descriptor.harness.name} (${descriptor.adapter})`);
  console.log(
    `  shape ${descriptor.integrationShape} · tier ${descriptor.capabilityTier} (${tierName}) · ` +
      `codec ${descriptor.codec}`
  );
  console.log(
    `  harness version verified: ${descriptor.harness.verifiedVersion ?? 'none'}` +
      (descriptor.harness.versionRange ? ` · range ${descriptor.harness.versionRange}` : '')
  );
  console.log(
    `  binding: ${descriptor.binding.status} (${descriptor.binding.source}` +
      `${descriptor.binding.field ? ` ${descriptor.binding.field}` : ''})`
  );
  console.log(`  decision hold: ${descriptor.decisionHold.status}`);
  const resume = descriptor.savedChatResume;
  console.log(
    `  saved chat resume: ${resume.status}` +
      (resume.verifiedVersion ? ` (${resume.verifiedVersion})` : '')
  );
  console.log(`    ${resume.reason ?? resume.native ?? ''} [evidence: ${resume.evidenceRef}]`);
  console.log(`  descriptor digest: ${descriptor.descriptorDigest.slice(0, 16)}`);
  console.log('');
  for (const id of AGENT_SESSION_CAPABILITY_IDS) {
    const entry = descriptor.capabilities[id];
    const evidence = describeEvidence(entry);
    console.log(
      `  ${STATUS_MARK[entry.status] ?? '    '} ${id.padEnd(26)} ${entry.native ?? '—'}` +
        (evidence ? `\n       ${evidence}` : '')
    );
  }
  const openHazards = descriptor.hazards.filter(
    hazard => hazard.mitigation !== 'implemented' || hazard.verification !== 'verified'
  );
  if (openHazards.length > 0) {
    console.log('');
    console.log('  open hazards:');
    for (const hazard of openHazards) {
      console.log(
        `    ${hazard.severity.padEnd(6)} ${hazard.id} (${hazard.verification}, mitigation ` +
          `${hazard.mitigation}${hazard.trackedAs ? `, tracked as ${hazard.trackedAs}` : ''})`
      );
    }
  }
  console.log('');
  console.log(
    '  supported = proven by a passing fixture. unsupported = the harness cannot do it; do not'
  );
  console.log(
    '  attempt it. not-implemented = buildable and unbuilt; that is your work. unverified = find'
  );
  console.log('  out first, then flip the status in the same change that adds the fixture.');
  console.log(
    '  This is the static catalog maximum; a live session may be downgraded below it by harness'
  );
  console.log('  version, connector drift, project policy, or runtime probes.');
}

function printSummary(): void {
  console.log('Harness agent-session capabilities (compiled catalog)');
  console.log('');
  console.log('  adapter       shape         tier                binding          decision hold');
  for (const descriptor of HARNESS_DESCRIPTORS) {
    const tierName = HARNESS_CAPABILITY_TIER_NAMES[descriptor.capabilityTier] ?? '';
    console.log(
      `  ${descriptor.adapter.padEnd(13)} ${descriptor.integrationShape.padEnd(13)} ` +
        `${`${descriptor.capabilityTier} ${tierName}`.padEnd(19)} ` +
        `${descriptor.binding.status.padEnd(16)} ${descriptor.decisionHold.status}`
    );
  }
  console.log('');
  console.log(`  catalog digest: ${HARNESS_CATALOG_DIGEST.slice(0, 16)}`);
  console.log('  Run `ovld agent-session capabilities <agent>` for one harness in full.');
}

async function runSidecarCommand({
  args,
  primaryCommand
}: {
  args: string[];
  primaryCommand: string;
}): Promise<void> {
  const parsed = parseArgs(args);
  if (parsed.flags.get('--agent') !== 'codex-app-server' || parsed.flags.has('--port')) {
    throw new CliError({
      message:
        `Usage: ${primaryCommand} agent-session sidecar --agent codex-app-server [--socket <path>] ` +
        `[--thread-id <id>] [--prompt-file <path>] [--working-directory <dir>] [--model <m>] ` +
        `[--effort <e>] [--approval-policy <p>] [--sandbox <s>] [--codex-bin <path>]`
    });
  }

  const flag = (name: string): string | null => {
    const value = parsed.flags.get(name);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const { runCodexAppServerSidecar } = await import('./codex-app-server/index.js');
  const approval = flag('--approval-policy');
  const sandbox = flag('--sandbox');
  const result = await runCodexAppServerSidecar({
    socketPath: flag('--socket'),
    threadId: flag('--thread-id'),
    promptFile: flag('--prompt-file'),
    cwd: flag('--working-directory') ?? process.cwd(),
    codexBin: flag('--codex-bin') ?? 'codex',
    model: flag('--model'),
    effort: flag('--effort'),
    approvalPolicy:
      approval === 'untrusted' || approval === 'on-request' || approval === 'never'
        ? approval
        : null,
    sandbox:
      sandbox === 'read-only' || sandbox === 'workspace-write' || sandbox === 'danger-full-access'
        ? sandbox
        : null
  });
  printJson(result);
}

/**
 * `ovld agent-session attach` — open the Codex TUI on a running Overlord-driven app-server
 * session on this machine (`codex --remote unix://… resume <thread>`). The launch terminal runs
 * it, and a person can run it again at any time after closing the TUI.
 */
async function runAttachCommand({
  args,
  primaryCommand
}: {
  args: string[];
  primaryCommand: string;
}): Promise<void> {
  const parsed = parseArgs(args);
  const flag = (name: string): string | null => {
    const value = parsed.flags.get(name);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const waitFlag = flag('--wait-ms');
  const waitMs = waitFlag ? Number.parseInt(waitFlag, 10) : 120_000;
  const { runCodexRemoteTui, waitForAttachTarget } = await import('./codex-app-server/attach.js');
  const found = await waitForAttachTarget({
    channelId: flag('--channel-id'),
    objectiveId: flag('--objective-id') ?? parsed.positional[0] ?? null,
    waitMs: Number.isFinite(waitMs) ? waitMs : 120_000
  });
  if (!found.ok) {
    throw new CliError({
      message:
        `${found.detail}\n` +
        `Usage: ${primaryCommand} agent-session attach [--objective-id <ref>] [--channel-id <id>] ` +
        '[--wait-ms <ms>]'
    });
  }
  const status = runCodexRemoteTui({
    target: found.target,
    codexBin: flag('--codex-bin') ?? 'codex'
  });
  if (status !== 0) process.exitCode = status;
}

export async function runAgentSessionCommand({
  subcommand,
  args,
  primaryCommand
}: {
  subcommand: string | undefined;
  args: string[];
  primaryCommand: string;
}): Promise<void> {
  if (!subcommand || subcommand === 'help' || subcommand === '--help') {
    console.log(`Usage: ${primaryCommand} agent-session <command>`);
    console.log('');
    console.log(
      '  capabilities [<agent>] [--json]  Print the fixture-backed capability descriptor.'
    );
    console.log(
      '  sidecar --agent codex-app-server [--socket <path>] [--thread-id <id>] [--prompt-file <path>]'
    );
    console.log(
      '                                   Drive a private Codex app server (launch starts'
    );
    console.log('                                   it in app-server mode; by hand it requires');
    console.log('                                   OVERLORD_CODEX_APP_SERVER=1).');
    console.log('  attach [--objective-id <ref>] [--channel-id <id>] [--wait-ms <ms>]');
    console.log(
      '                                   Open the Codex TUI on a running app-server session.'
    );
    console.log('');
    console.log('  The sidecar requires a scoped session channel credential.');
    return;
  }

  if (subcommand === 'sidecar') {
    await runSidecarCommand({ args, primaryCommand });
    return;
  }

  if (subcommand === 'attach') {
    await runAttachCommand({ args, primaryCommand });
    return;
  }

  if (subcommand !== 'capabilities') {
    throw new CliError({
      message:
        `Unknown agent-session subcommand: ${subcommand}\n` +
        `Usage: ${primaryCommand} agent-session <capabilities|sidecar|attach>`
    });
  }

  const parsed = parseArgs(args);
  const json = parsed.flags.get('--json') !== undefined;
  const agent = parsed.positional[0];

  if (!agent) {
    if (json) {
      printJson({
        catalogDigest: HARNESS_CATALOG_DIGEST,
        capabilityIds: AGENT_SESSION_CAPABILITY_IDS,
        tierNames: HARNESS_CAPABILITY_TIER_NAMES,
        descriptors: HARNESS_DESCRIPTORS
      });
      return;
    }
    printSummary();
    return;
  }

  const descriptor = findHarnessDescriptor(agent.toLowerCase());
  if (!descriptor) {
    throw new CliError({
      message:
        `No harness capability descriptor for "${agent}".\n` +
        `Known adapters: ${HARNESS_DESCRIPTORS.map(entry => entry.adapter).join(', ')}`
    });
  }

  if (json) {
    printJson({ catalogDigest: HARNESS_CATALOG_DIGEST, descriptor });
    return;
  }
  printDescriptor(descriptor);
}
