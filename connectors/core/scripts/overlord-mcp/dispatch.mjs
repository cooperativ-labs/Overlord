import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { bindMcpProtocol } from '../../../../packages/contract/src/mcp-protocol.ts';
import { DEFAULT_AGENT, OVLD_BIN } from './config.mjs';
import { protocolBindings } from './tools.mjs';

const execFileAsync = promisify(execFile);

function jsonToolResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data
  };
}

async function runProtocol(subcommand, args = {}, stdin) {
  const flags = Object.entries(args).flatMap(([key, value]) => {
    if (value === undefined || value === null) return [];
    if (typeof value === 'boolean') return value ? [`--${key}`] : [];
    if (Array.isArray(value)) return [`--${key}`, JSON.stringify(value)];
    if (typeof value === 'object') return [`--${key}-json`, JSON.stringify(value)];
    const text = String(value);
    // The CLI reads a separate argument that starts with a dash as the next flag,
    // so text such as a Markdown list is attached to its flag. `-` means stdin.
    if (text.startsWith('-') && text !== '-') return [`--${key}=${text}`];
    return [`--${key}`, text];
  });

  try {
    const pending = execFileAsync(OVLD_BIN, ['protocol', subcommand, ...flags], {
      env: {
        ...process.env,
        AGENT_IDENTIFIER: process.env.AGENT_IDENTIFIER ?? DEFAULT_AGENT,
        // The CLI hides a launch's coordinator key unless its caller is this
        // authenticated handoff. An environment value, not a flag, so an older
        // CLI still launches.
        OVERLORD_RETURN_COORDINATOR_KEY: '1'
      },
      maxBuffer: 20 * 1024 * 1024
    });
    if (stdin !== undefined) {
      // The CLI can reject flags or fail to start before it reads the pipe.
      pending.child.stdin.on('error', () => {});
      pending.child.stdin.end(stdin);
    }
    const { stdout } = await pending;
    const data = stdout.trim() ? JSON.parse(stdout) : {};
    return jsonToolResult(data);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A self-servicing failure (for example mission_summary_conflict) prints its
    // JSON body, such as the fresh mission summary baseline, on stdout.
    const stdout =
      error && typeof error === 'object' && typeof error.stdout === 'string'
        ? error.stdout.trim()
        : '';
    const text = stdout ? `${message}\n${stdout}` : message;
    return { content: [{ type: 'text', text }], isError: true };
  }
}

function compactSearchResponse(response) {
  const value = response?.structuredContent;
  if (!value || value.version !== 3 || !Array.isArray(value.results)) return response;
  const compact = {
    ...value,
    results: value.results.map(result => ({
      ...result,
      matches: Array.isArray(result.matches)
        ? result.matches.slice(0, 2).map(match => {
            const compactMatch = { ...match };
            delete compactMatch.snippet;
            delete compactMatch.matchedTerms;
            delete compactMatch.createdAt;
            delete compactMatch.updatedAt;
            return compactMatch;
          })
        : result.matches
    }))
  };
  return {
    ...response,
    content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
    structuredContent: compact
  };
}

function compactRunQueueResponse(response) {
  const value = response?.structuredContent;
  if (!value || !Array.isArray(value.queues)) return response;
  const compact = {
    projectId: value.projectId,
    queues: value.queues.map(queue => ({
      id: queue.id,
      name: queue.name,
      isDefault: queue.isDefault,
      paused: queue.paused,
      entries: Array.isArray(queue.entries)
        ? queue.entries.map(entry => ({
            position: entry.position,
            state: entry.state,
            objectiveDisplayId: entry.objectiveDisplayId,
            objectiveTitle: entry.objectiveTitle,
            missionTitle: entry.missionTitle,
            blockedReason: entry.blockedReason
          }))
        : []
    }))
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }],
    structuredContent: compact
  };
}

function optionalString(args, name) {
  const value = args?.[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function requiredString(args, name) {
  const value = optionalString(args, name);
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

// The CLI can read one flag from stdin. Give each additional input a private
// file, so even a multi-file tool call never has to put its payload on argv.
async function runBoundProtocol({ subcommand, body, cliFlags }) {
  const flags = Object.fromEntries(
    Object.entries({ ...body.flags, ...cliFlags }).map(([flag, value]) => [flag.slice(2), value])
  );
  const [first, ...rest] = Object.entries(body.fileInputs ?? {}).sort(
    (a, b) => b[1].length - a[1].length
  );
  let directory;
  try {
    if (subcommand === 'open-orchestration') flags['return-coordinator-key'] = true;
    if (first) flags[first[0].slice(2)] = '-';
    if (rest.length) {
      const scratch = process.env.OVERLORD_TMPDIR;
      const root = scratch && existsSync(scratch) ? scratch : os.tmpdir();
      directory = await mkdtemp(path.join(root, 'ovld-mcp-'));
      for (const [flag, contents] of rest) {
        const file = path.join(directory, flag.slice(2));
        await writeFile(file, contents, { mode: 0o600 });
        flags[flag.slice(2)] = file;
      }
    }
    return await runProtocol(subcommand, flags, first?.[1]);
  } finally {
    if (directory) {
      // A cleanup failure cannot change the outcome of an already accepted write.
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function callOverlordTool(name, args) {
  const binding = protocolBindings.get(name);
  if (binding) {
    const call = bindMcpProtocol(binding, args);
    const response = await runBoundProtocol(call);
    if (call.compact === 'search') return compactSearchResponse(response);
    if (call.compact === 'run-queue') return compactRunQueueResponse(response);
    return response;
  }
  if (name === 'overlord_render_mission_cards') {
    const query = optionalString(args, 'query');
    let refs;
    let totalMatched = null;
    if (args.missionIds !== undefined) {
      if (query) throw new Error('Pass missionIds or query, not both');
      if (
        !Array.isArray(args.missionIds) ||
        args.missionIds.length < 1 ||
        args.missionIds.length > 25 ||
        !args.missionIds.every(id => typeof id === 'string' && id.trim())
      ) {
        throw new Error('missionIds must be 1 to 25 mission ids');
      }
      refs = [...new Set(args.missionIds.map(id => id.trim()))];
    } else {
      if (!query) throw new Error('Pass missionIds, or query to show what a search finds');
      const limit = args.limit ?? 10;
      if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
        throw new Error('limit must be an integer from 1 to 25');
      }
      const search = await runProtocol('search', {
        query,
        limit,
        'project-id': optionalString(args, 'projectId'),
        'workspace-id': optionalString(args, 'workspaceId'),
        status: optionalString(args, 'status')
      });
      if (search.isError || search.structuredContent?.status === 'project_selection_required') {
        return search;
      }
      const found = search.structuredContent;
      refs = (found?.results ?? [])
        .map(result => result.id)
        .filter(id => typeof id === 'string')
        .slice(0, limit);
      totalMatched = found?.totalMatchedBeforeLimit ?? null;
    }

    // One Protocol read resolves every card and names the references it could not.
    let batch = { cards: [], missing: [] };
    if (refs.length > 0) {
      const response = await runProtocol('mission-cards', { 'mission-ids-json': refs });
      if (response.isError) return response;
      batch = response.structuredContent;
    }
    return jsonToolResult({
      kind: 'mission_cards',
      cards: batch.cards,
      source: query ? 'search' : 'ids',
      query,
      missing: batch.missing,
      totalMatched,
      generatedAt: new Date().toISOString()
    });
  }
  if (name === 'overlord_render_project_missions') {
    return runProtocol('project-missions', {
      'project-id': requiredString(args, 'projectId'),
      'workspace-id': optionalString(args, 'workspaceId'),
      section: optionalString(args, 'section'),
      offset: args.offset,
      limit: args.limit
    });
  }
  if (name === 'overlord_render_human_action_items') {
    // No widgets in the local shim: the Protocol view's JSON is the complete answer.
    return runProtocol('action-items', {
      ...(optionalString(args, 'projectId')
        ? { 'project-id': requiredString(args, 'projectId') }
        : {}),
      ...(optionalString(args, 'missionId')
        ? { 'mission-id': requiredString(args, 'missionId') }
        : {}),
      ...(optionalString(args, 'workspaceId')
        ? { 'workspace-id': requiredString(args, 'workspaceId') }
        : {}),
      ...(optionalString(args, 'filter') ? { filter: requiredString(args, 'filter') } : {}),
      ...(args.limit !== undefined ? { limit: String(args.limit) } : {}),
      ...(args.offset !== undefined ? { offset: String(args.offset) } : {})
    });
  }
  if (name === 'overlord_render_queue') {
    // No widgets in the local shim: the Protocol view's JSON is the complete answer.
    return runProtocol('objective-queue', {
      ...(optionalString(args, 'projectId')
        ? { 'project-id': requiredString(args, 'projectId') }
        : {}),
      ...(optionalString(args, 'workspaceId')
        ? { 'workspace-id': requiredString(args, 'workspaceId') }
        : {})
    });
  }
  if (name === 'overlord_manage_run_queue') {
    const action = optionalString(args, 'action');
    if (action === null) throw new Error('action is required');
    const projectRef = optionalString(args, 'projectId');
    const queue = optionalString(args, 'queue');
    const queueName = optionalString(args, 'name');

    if (action === 'create') {
      if (!projectRef) throw new Error("action 'create' requires projectId");
      if (!queueName) throw new Error("action 'create' requires name");
      return runProtocol('create-run-queue', { 'project-id': projectRef, name: queueName });
    }

    if (action === 'update') {
      if (!queue) throw new Error("action 'update' requires queue");
      const paused = args.paused;
      if (paused !== undefined && typeof paused !== 'boolean') {
        throw new Error('paused must be a boolean');
      }
      if (!queueName && paused === undefined) {
        throw new Error("action 'update' requires name or paused");
      }
      return runProtocol('update-run-queue', {
        queue,
        ...(projectRef ? { 'project-id': projectRef } : {}),
        ...(queueName ? { name: queueName } : {}),
        ...(paused === true ? { pause: true } : {}),
        ...(paused === false ? { resume: true } : {})
      });
    }

    if (action === 'delete') {
      if (!queue) throw new Error("action 'delete' requires queue");
      const moveEntriesTo = optionalString(args, 'moveEntriesTo');
      return runProtocol('delete-run-queue', {
        queue,
        ...(projectRef ? { 'project-id': projectRef } : {}),
        ...(moveEntriesTo ? { 'move-entries-to': moveEntriesTo } : {})
      });
    }

    if (action === 'retry_entry') {
      const entry = optionalString(args, 'entry');
      const objectiveRef = optionalString(args, 'objectiveId');
      if (!entry && !objectiveRef) {
        throw new Error("action 'retry_entry' requires entry or objectiveId");
      }
      return runProtocol('retry-queue-entry', {
        ...(entry ? { entry } : {}),
        ...(objectiveRef ? { 'objective-id': objectiveRef } : {}),
        ...(projectRef ? { 'project-id': projectRef } : {})
      });
    }

    if (action === 'reorder_queues') {
      if (!projectRef) throw new Error("action 'reorder_queues' requires projectId");
      if (
        !Array.isArray(args.orderedQueues) ||
        args.orderedQueues.length === 0 ||
        !args.orderedQueues.every(item => typeof item === 'string')
      ) {
        throw new Error("action 'reorder_queues' requires orderedQueues as an array of strings");
      }
      return runProtocol('reorder-project-run-queues', {
        'project-id': projectRef,
        'ordered-queues-json': args.orderedQueues
      });
    }

    throw new Error(`Unsupported Run Queue action: ${action}`);
  }
  throw new Error(`Unknown tool: ${name}`);
}
