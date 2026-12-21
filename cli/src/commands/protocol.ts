import { PROTOCOL_COMMANDS } from '@overlord/contract';

import { flagValue, parseArgs, rejectOversizedInlineJson } from '../args.js';
import {
  CliError,
  isUnlinkableExecutionRequestError,
  missionSummaryConflictOutput,
  REFUSAL_PREDICATES,
  refusalOutput
} from '../errors.js';
import { resolveNativeSessionId } from '../native-session.js';
import {
  attemptKindFor,
  markAttemptAccepted,
  prepareOperationAttempt,
  settleFailedAttempt
} from '../operation-attempts.js';
import { printJson, printKeyValue } from '../output.js';
import { pruneStaleProjectTmp } from '../project-tmp.js';
import { hasProtocolSubcommandHelp, printProtocolHelp } from '../protocol-help.js';
import { type CliRuntime } from '../runtime.js';
import { coordinatorCache } from '../session-key.js';

import {
  INBOX_TIMEOUT_EXIT_CODE,
  parseWaitFor,
  waitForInbox,
  waitHostAdvice
} from './inbox-wait.js';
import { protocolHandlers } from './protocol-handlers.js';
import { resolveProtocolFileInputs } from './protocol-inputs.js';
import {
  applyCaptureBinding,
  codexLatchRootThread,
  prepareProtocolScope,
  prepareProtocolScratch,
  recordCodexReceipt,
  recordProtocolSession,
  supplyCachedSessionKey
} from './protocol-session.js';
import { asRecord } from './shared.js';

export async function runProtocolCommand({
  runtime,
  subcommand,
  args,
  stdin,
  primaryCommand = 'ovld'
}: {
  runtime: CliRuntime;
  subcommand: string;
  args: string[];
  stdin?: string;
  primaryCommand?: string;
}): Promise<void> {
  const parsed = parseArgs(args);
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    const requestedSubcommand = parsed.positional[0];
    if (requestedSubcommand && !hasProtocolSubcommandHelp(requestedSubcommand)) {
      throw new CliError({
        message: `Unknown protocol subcommand: ${requestedSubcommand}\nRun \`${primaryCommand} protocol help\` for usage.`
      });
    }
    printProtocolHelp({ primaryCommand, subcommand: requestedSubcommand });
    return;
  }
  if (parsed.flags.has('--help') || args.includes('-h')) {
    if (!hasProtocolSubcommandHelp(subcommand)) {
      throw new CliError({
        message: `Unknown protocol subcommand: ${subcommand}\nRun \`${primaryCommand} protocol help\` for usage.`
      });
    }
    printProtocolHelp({ primaryCommand, subcommand });
    return;
  }

  const command = Object.hasOwn(PROTOCOL_COMMANDS, subcommand)
    ? PROTOCOL_COMMANDS[subcommand]
    : undefined;
  const attemptKind = attemptKindFor(subcommand);
  if (command?.transport === 'protocol') {
    const unknownFlags = [...parsed.flags.keys()].filter(
      flag =>
        flag !== '--json' && !command.flags.includes(flag) && !command.cliOnlyFlags.includes(flag)
    );
    if (unknownFlags.length > 0) {
      throw new CliError({
        message: `Unknown protocol flag(s) for ${subcommand}: ${unknownFlags.join(', ')}`
      });
    }
  }
  rejectOversizedInlineJson({ flags: parsed.flags });

  const workingDirectory = process.cwd();
  const flags = Object.fromEntries(parsed.flags);
  delete flags['--json'];
  const handler = command ? protocolHandlers[subcommand] : undefined;
  handler?.normalizeFlags?.({ args, flags });
  const { missionId, objectiveRef, exactCodexAttach, codexControlPlane } = prepareProtocolScope({
    subcommand,
    parsed,
    flags,
    command,
    workingDirectory
  });
  const waitFor = subcommand === 'inbox' ? flags['--wait-for'] : undefined;
  delete flags['--wait-for'];
  if (waitFor !== undefined && '--wait-ms' in flags)
    throw new CliError({ message: 'Use either --wait-for or --wait-ms, not both.' });
  const waitSeconds = waitFor === undefined ? undefined : parseWaitFor(waitFor);
  const launch = subcommand === 'launch-objective' || subcommand === 'launch-objectives';
  // The local MCP shim cannot use the CLI's key cache, so it asks for the key.
  const mcpLaunch = launch && process.env.OVERLORD_RETURN_COORDINATOR_KEY === '1';
  const handoff =
    (subcommand === 'open-orchestration' && flags['--return-coordinator-key'] === true) ||
    mcpLaunch;
  delete flags['--return-coordinator-key'];
  const coordinator = flags['--orchestration-id'];
  if (coordinator !== undefined) {
    if (
      typeof coordinator !== 'string' ||
      !missionId ||
      '--coordinator-key' in flags ||
      '--coordinator-key-file' in flags
    )
      throw new CliError({ message: 'Select one coordinator and a mission.' });
    const key = coordinatorCache(runtime.backend.baseUrl, missionId, coordinator).read();
    if (!key) throw new CliError({ message: 'No cached key for this coordinator and login.' });
    delete flags['--orchestration-id'];
    flags['--coordinator-key'] = key;
  }
  const context = {
    runtime,
    subcommand,
    parsed,
    flags,
    stdin,
    workingDirectory,
    missionId,
    objectiveRef
  };
  if (handler?.beforeFiles && (await handler.beforeFiles(context))) return;

  const { fileInputs } = await resolveProtocolFileInputs({
    flags: parsed.flags,
    stdin
  });
  if (handler?.local) {
    await handler.local(context);
    return;
  }

  const replacing = '--mailbox-successor-json' in flags || '--mailbox-successor-file' in flags;
  if (!replacing && !('--coordinator-key' in flags) && !('--coordinator-key-file' in flags))
    supplyCachedSessionKey(context, command);
  const request = { ...context, fileInputs };
  const recordAttemptResult = handler?.beforeAttempt?.(request);

  // Retry identity is fixed and saved before anything is sent (ADR 0075), from
  // the request as the caller wrote it, before local evidence is appended.
  const attempt = attemptKind
    ? prepareOperationAttempt({
        kind: attemptKind,
        flags,
        fileInputs,
        positional: parsed.positional,
        backendUrl: runtime.backend.baseUrl
      })
    : null;

  const recordScratch = prepareProtocolScratch(context, attempt);
  pruneStaleProjectTmp({ workingDirectory });
  const prepared = handler?.prepareRequest ? await handler.prepareRequest(request) : undefined;
  if (prepared && 'handled' in prepared) return;
  const launchObjectiveEnv = applyCaptureBinding(context);

  const protocolBody = {
    ...(mcpLaunch ? { launchChannel: 'mcp' } : {}),
    args: subcommand === 'send-message' ? [] : args,
    positional: parsed.positional,
    flags,
    fileInputs,
    externalSessionId:
      exactCodexAttach?.rootThreadId ??
      flagValue(parsed.flags, '--external-session-id') ??
      (subcommand === 'attach' ? codexLatchRootThread() : undefined) ??
      (codexControlPlane && subcommand === 'attach'
        ? undefined
        : resolveNativeSessionId({
            explicit: undefined,
            agent: flagValue(parsed.flags, '--agent') ?? 'unknown',
            missionId: missionId ?? 'unknown',
            workingDirectory,
            objectiveId: objectiveRef
          }))
  };

  const protocolPath = `/api/protocol/${encodeURIComponent(subcommand)}`;
  if (waitSeconds !== undefined) {
    const advice = waitHostAdvice(waitSeconds, process.env);
    if (advice !== undefined) process.stderr.write(`${advice}\n`);
    const { result, received } = await waitForInbox({
      seconds: waitSeconds,
      flags,
      post: waitFlags =>
        runtime.backend.post<unknown>({
          path: protocolPath,
          body: { ...protocolBody, flags: waitFlags }
        })
    });
    printJson(result);
    if (!received) process.exitCode = INBOX_TIMEOUT_EXIT_CODE;
    return;
  }
  let result: unknown;
  try {
    result = await runtime.backend.post<unknown>({
      path: protocolPath,
      body: protocolBody
    });
  } catch (error) {
    if (attempt) {
      settleFailedAttempt(attempt, error);
      const refusal = refusalOutput(error, REFUSAL_PREDICATES.finalization);
      if (refusal) printJson(refusal);
    }
    // Agent-pod / `agp` recovers OVERLORD_EXECUTION_REQUEST_ID from the launch
    // script. If the runner already cleared that request, attach would otherwise
    // fail before writeActiveSession, and the objective capture hook would stay inert.
    if (
      subcommand === 'attach' &&
      !replacing &&
      typeof flags['--execution-request-id'] === 'string' &&
      isUnlinkableExecutionRequestError(error)
    ) {
      delete flags['--execution-request-id'];
      result = await runtime.backend.post<unknown>({
        path: protocolPath,
        body: { ...protocolBody, flags }
      });
    } else {
      // A stale summary base rejected the whole delivery. Print the fresh
      // baseline on stdout so the agent can rewrite and deliver again.
      const conflict = missionSummaryConflictOutput(error);
      if (conflict) printJson(conflict);
      // A draft refusal (ADR 0078) carries the fresh draft and revision; print it
      // so the agent rebases instead of guessing.
      const draftRefusal = refusalOutput(error, REFUSAL_PREDICATES.reportDraft);
      if (draftRefusal) printJson(draftRefusal);
      const boardRefusal = subcommand.startsWith('announcement-')
        ? refusalOutput(error, REFUSAL_PREDICATES.announcement)
        : null;
      if (boardRefusal) printJson(boardRefusal);
      throw error;
    }
  }

  if (attempt) markAttemptAccepted(attempt, result);
  const resultRecord = asRecord(result);
  if (
    (subcommand === 'open-orchestration' || launch) &&
    !handoff &&
    typeof resultRecord.orchestrationId === 'string' &&
    typeof resultRecord.coordinatorKey === 'string'
  ) {
    // A launch may name only an objective UUID, so cache under the mission id of
    // the response as well as the reference the caller used.
    const references = new Set(
      [missionId, resultRecord.missionId].filter(
        (reference): reference is string => typeof reference === 'string' && reference !== ''
      )
    );
    for (const reference of references)
      coordinatorCache(runtime.backend.baseUrl, reference, resultRecord.orchestrationId).write(
        resultRecord.coordinatorKey
      );
    if (references.size > 0) {
      delete resultRecord.coordinatorKey;
      if (launch)
        resultRecord.coordinatorNotice =
          'A coordinator was opened for this launch and its key is cached. Pass --orchestration-id with this orchestrationId to every later launch and message of this mission.';
    }
  }
  try {
    recordScratch?.(resultRecord);
  } catch {
    console.error(
      '[overlord] Could not record scratch session evidence. Scratch remains protected.'
    );
  }
  handler?.afterResponse?.(resultRecord);
  recordCodexReceipt(flags, resultRecord, exactCodexAttach);
  recordAttemptResult?.(resultRecord);
  recordProtocolSession(context, resultRecord, launchObjectiveEnv);
  handler?.afterSession?.(context, resultRecord);
  prepared?.finalize();

  if (typeof resultRecord.missionId === 'string') {
    printKeyValue({ MISSION_ID: resultRecord.missionId });
  }
  if (handler?.output && (await handler.output(context, result, resultRecord))) return;
  printJson(result);
}
